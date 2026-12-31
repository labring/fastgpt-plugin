# Connection Gateway v2 升级指南

语言：[简体中文](./connection-gateway-v2.zh.md) | [English](./connection-gateway-v2.md)

## 适用范围

本文仅适用于部署了可选组件 **Connection Gateway**（系统插件远程调试套件）的环境。

未部署 `connection-gateway` 的环境无需执行任何操作。

## v1 → v2 架构变化摘要

- **通用双角色长连接池**：`apps/connection-gateway` 重构为业务无关的 `inbound` / `outbound` 双角色长连接池（默认 `CONNECTION_GATEWAY_ROLES=inbound,outbound`）。
- **移除 MongoDB 与 per-session Redis Mailbox**：彻底移除 `connection-gateway` 的 MongoDB 依赖以及每连接 `XREAD BLOCK` 阻塞读循环，Gateway 对 Redis 的客户端连接数降为 `O(Pod 数)` 常量级；不再强依赖 Redis Stream。
- **轻路由 + Pod 间内网直连转发**：跨 Pod 定向操作（查询状态、`send`、`stream`、`DELETE`）通过轻路由 `gw:conn:{connId}` 找到 owner Pod 的 `podAddr` 后直连转发，零 Redis 载荷。
- **远程调试控制面上移至 `plugin-server`**：`source ↔ activeConnId` 映射、pending 鉴权绑定、单活顶替以及本地调试插件 `metadata` 缓存迁移至 `plugin-server`（由 `POST /api/internal/connection-gateway/events` 接收 Gateway 上报）。
- **入向 WebSocket 协议升级为 `gw.ws.v2`**：传输层切换为 `ws`，原生支持 RFC 6455 分片帧、二进制帧、帧字节上限与 `slowConsumerBufferBytes` 慢消费者背压保护。

## 破坏性变更与升级前提

1. **必须同步升级三端（不支持混用）**：
   - `apps/connection-gateway`
   - `fastgpt-plugin`（`apps/server`）
   - `@fastgpt-plugin/cli`
   - 旧版 CLI（`connection-gateway.ws.v1`）连接新网关时会被显式拒绝并返回 `gateway.unsupported_protocol` 升级提示。
   - **FastGPT 主服务无需代码改动**（`GET /plugin/debug-sessions/:tmbId` 保持原有字段兼容）。
2. **新增必填上行回调配置**：
   - `connection-gateway` 必须配置 `CONNECTION_GATEWAY_UPSTREAM_SINKS`，将 `plugin-debug` 指向 `plugin-server` 的 `POST /api/internal/connection-gateway/events` 接口。
   - 建议使用内网地址（同 Compose 网络或同 K8s Namespace Service）；省略 sink 内的 `authToken` 时默认复用 Gateway 自身的 `AUTH_TOKEN`。
   - 示例：
     ```dotenv
     CONNECTION_GATEWAY_UPSTREAM_SINKS={"plugin-debug":{"type":"http","url":"http://fastgpt-plugin:3000/api/internal/connection-gateway/events"}}
     ```
3. **网络连通性要求**：
   - 保留：`plugin-server → connection-gateway`（HTTP `/internal/*` 与 `/metrics`）以及 `CLI → connection-gateway`（公网 WSS）。
   - 新增：`connection-gateway → plugin-server`（内网 HTTP 回调 `/api/internal/connection-gateway/events`）。
   - 多副本 Gateway：Gateway 各 Pod 之间需能通过 `CONNECTION_GATEWAY_PORT` 内网 HTTP 互通，用于跨 Pod 定向转发（切勿将该端口或 `/internal/*` 暴露到公网）。
4. **生产密钥强校验**：
   - Gateway 的 `AUTH_TOKEN` 与 `plugin-server` 的 `CONNECTION_GATEWAY_AUTH_TOKEN` 必须一致，且生产环境至少 32 位强随机值。
   - 生产环境中，`connection-gateway` 与启用了远程调试（配置了 `CONNECTION_GATEWAY_BASE_URL`）的 `plugin-server` **强制校验 `JWT_SECRET`**（至少 16 位且禁止使用默认值，建议至少 32 位强随机值），且两侧必须完全一致。

## 环境变量迁移对照

### `connection-gateway`

#### 新增 / 变更变量

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `CONNECTION_GATEWAY_UPSTREAM_SINKS` | `{}` | **远程调试必填**。按 `namespace`（或 `*`）配置上行回调目标 JSON；`plugin-debug` 须指向 `plugin-server` 的 `/api/internal/connection-gateway/events`。省略 `authToken` 时默认复用 Gateway `AUTH_TOKEN`。 |
| `CONNECTION_GATEWAY_STATE_DRIVER` | `redis` | 集群状态驱动：`redis`（多副本生产默认）或 `memory`（单副本本地开发，无需 Redis）。 |
| `CONNECTION_GATEWAY_REDIS_PREFIX` | `gw:` | Gateway 独立 Redis 键前缀，与业务前缀解耦。 |
| `CONNECTION_GATEWAY_ROLES` | `inbound,outbound` | 启用角色：`inbound`、`outbound` 或 `inbound,outbound`。 |
| `CONNECTION_GATEWAY_INTERNAL_URL` | 空 | 可选。显式指定当前 Pod 内网可达 HTTP 地址（多副本直连转发用）。未配置时按 `POD_IP` → 容器非回环 IPv4（优先 `eth0`）自动探测。 |
| `POD_IP` | 空 | 可选。K8s Downward API 注入 `status.podIP`，用于解析 `podAddr`。 |
| `CONNECTION_GATEWAY_HEARTBEAT_INTERVAL_MS` | `5000` | 客户端心跳建议间隔与节点心跳上报间隔（ms）。 |
| `CONNECTION_GATEWAY_NODE_HEARTBEAT_TTL_MS` | `15000` | 节点存活心跳 TTL（ms）。 |
| `CONNECTION_GATEWAY_LEASE_TTL_MS` | `15000` | 连接轻路由与出向分布式租约 TTL（ms）。 |
| `CONNECTION_GATEWAY_OUTBOUND_RECONCILE_INTERVAL_MS` | `10000` | Outbound 分片定时对账兜底周期（ms）。 |
| `CONNECTION_GATEWAY_MAX_IN_FLIGHT_PER_CONNECTION` | `50` | 单连接最大并发在途流/请求数。 |
| `CONNECTION_GATEWAY_MAX_FRAME_BYTES` | `1048576` | 单个 WebSocket 帧/消息最大字节数。 |
| `JWT_SECRET` | 开发默认值 | 入向 WS Connect Token HMAC 密钥。**生产环境强制校验**（>= 16 位且非默认值，建议 >= 32 位），须与 `plugin-server` 一致。 |

#### 已废弃变量（可安全移除）

- `CONNECTION_GATEWAY_AUTH_TOKEN`（Gateway 自身仅读取 `AUTH_TOKEN`）
- `CONNECTION_GATEWAY_SESSION_TTL_MS`
- `CONNECTION_GATEWAY_OWNER_LEASE_TTL_MS`
- `CONNECTION_GATEWAY_MAILBOX_*`
- `CONNECTION_GATEWAY_MAX_SESSIONS_PER_SUBJECT`
- `CONNECTION_GATEWAY_MAX_IN_FLIGHT_PER_SESSION`
- `CONNECTION_GATEWAY_MAX_ENVELOPE_BYTES`
- `CONNECTION_GATEWAY_TCP_PORT`

完整模板见 [apps/connection-gateway/.env.template](../../apps/connection-gateway/.env.template) 与 [docker-compose.connection-gateway.yml](../../docker-compose.connection-gateway.yml)。

### `plugin-server`（`apps/server`）

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `CONNECTION_GATEWAY_BASE_URL` | 未设置 | Gateway internal HTTP API 地址；未设置时关闭远程调试。 |
| `CONNECTION_GATEWAY_PUBLIC_URL` | `ws://localhost:3011/connection-gateway/v1` | 返回给本地 CLI 的 WSS 公网地址。 |
| `CONNECTION_GATEWAY_AUTH_TOKEN` | 开发回退 | 生产开启远程调试时必填（>= 32 位），须与 Gateway `AUTH_TOKEN` 一致；同时用于调用 Gateway API 与校验 `POST /api/internal/connection-gateway/events` 上行回调。 |
| `JWT_SECRET` | 开发默认值 | 生产开启远程调试时强制校验（>= 16 位且非默认值，建议 >= 32 位），须与 Gateway 一致。 |
| `CONNECTION_GATEWAY_DEBUG_SESSION_TTL_MS` | `86400000` | 可选。活跃调试连接缓存滑动有效期（ms），存活探测/调用时自动续期。 |
| `CONNECTION_GATEWAY_DEBUG_TICKET_TTL_MS` | `300000` | 可选。短期 CLI `connectToken` 有效期（ms）。 |
| `CONNECTION_GATEWAY_DEBUG_REQUEST_TIMEOUT_MS` | `120000` | 可选。等待本地调试插件流式响应的超时时间（ms）。 |

完整模板见 [apps/server/.env.template](../../apps/server/.env.template)。

## 升级步骤

1. **准备配置与密钥**：
   - 确认 `AUTH_TOKEN`（Gateway）与 `CONNECTION_GATEWAY_AUTH_TOKEN`（`plugin-server`）一致且满足生产长度要求（>= 32 位）。
   - 确认两侧 `JWT_SECRET` 一致且为强随机值（生产至少 16 位，建议 >= 32 位）。
   - 在 `connection-gateway` 中补充 `CONNECTION_GATEWAY_UPSTREAM_SINKS`、`CONNECTION_GATEWAY_STATE_DRIVER`、`CONNECTION_GATEWAY_REDIS_PREFIX`、`CONNECTION_GATEWAY_ROLES`（多副本按需补充 `CONNECTION_GATEWAY_INTERNAL_URL` 或 `POD_IP`），并清理已废弃的旧变量。
2. **先升级并重启 `fastgpt-plugin`（`apps/server`）**：
   - 确保新的上行回调接口 `POST /api/internal/connection-gateway/events` 就绪。
3. **再升级并重启 `connection-gateway`**：
   - **无需执行 Redis 数据迁移**：旧版 `connection-gateway:sessions:*` / `connection-gateway:mailbox:*` 等键会自然过期，原有调试通道 `connectionKey` 继续有效；Redis 也不再需要支持 Stream。
4. **开发者升级 CLI 并重连**：
   - 升级 `@fastgpt-plugin/cli` 至配套版本，重新执行 `fastgpt-plugin dev --connect '<connectionUrl>'` 建立 `gw.ws.v2` 连接。

## 升级后验证

1. **健康检查**：访问 Gateway `GET /health`，确认返回正常及预期 `nodeId`。
2. **指标检查**：携带 `Authorization: Bearer <AUTH_TOKEN>` 访问 `GET /metrics`，确认 `activeConnections`、`inFlightStreams`、`outbound.*` 等指标可读。
3. **调试通道与回调验证**：
   - 在 FastGPT 开启或复用调试通道，本地运行新版 `fastgpt-plugin dev`。
   - 确认调试通道状态由 `enabled` 变为 `connected`（证明 Gateway → `plugin-server` 上行回调与 metadata 上报均通畅）。
4. **插件列表与调用验证**：确认本地插件出现在对应 `debug:tmbId:{tmbId}` source 下，并触发一次调用验证结果由本地插件正常返回。

## 回滚说明

由于 Redis 无破坏性结构变更且原有 `connectionKey` 保持兼容，如需回滚：

1. 将 `connection-gateway`、`fastgpt-plugin` 与 `@fastgpt-plugin/cli` 一并回退至 v1 版本镜像/包。
2. 恢复 v1 环境变量（如 `CONNECTION_GATEWAY_SESSION_TTL_MS` 等），重启服务即可。
3. 开发者使用旧版 CLI 重新连接调试通道。
