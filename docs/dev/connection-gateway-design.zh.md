# Connection Gateway 设计文档

语言：[简体中文](./connection-gateway-design.zh.md) | [English](./connection-gateway-design.md)

## 目标与架构边界

Connection Gateway 是 FastGPT 生态通用的**有状态长连接池基础设施层**，采用严格的**两层分离**架构：

- **上层：无状态业务控制面**（`plugin-server`、未来的 `FastGPT channel-service` / 内网 Connector 控制面）
  - 独占全部业务语义：用户/团队鉴权、长期 `connectionKey`、`tmbId / source ↔ connId` 映射、单活顶替决策、本地调试插件 `metadata` 缓存、业务去重与任务重试。
- **底层：纯长连接池（`apps/connection-gateway`）**
  - **严格业务无关（Opaque Payload）**：只认 `connId` / `endpointId` / `nodeId` / `namespace` 与透明帧，不依赖 MongoDB，不强绑任何 MQ（如 BullMQ），不解析业务载荷。
  - **支持角色拆分部署（`CONNECTION_GATEWAY_ROLES`）**：
    - `inbound`：公网 WSS 接入池（承接 `fastgpt-plugin dev`、未来内网 Connector 等）；
    - `outbound`：仅出网的长连接托管池（承接飞书 WSClient、企微长连接、钉钉 Stream 等，基于 Rendezvous Hashing 分片 + Redis 分布式租约防脑裂）；
    - 默认 `inbound,outbound` 合设，SaaS 大规模场景可拆分为独立 Deployment。
  - **明确非目标**：不吸收数据库线协议连接池（Hyperdrive 职责）。

## 核心架构与三大扩展点

```mermaid
flowchart TB
    ControlPlane["业务控制面\n(plugin-server / FastGPT)"]
    GatewayA["Connection Gateway Pod A\nInbound Map<connId, WS> / Outbound Pool"]
    GatewayB["Connection Gateway Pod B\nInbound Map<connId, WS> / Outbound Pool"]
    ClusterState["ClusterStatePort (Redis / Memory)\ngw:nodes · gw:conn:{connId} · gw:lease:*"]

    ControlPlane -->|"HTTP /internal/connections/:connId/{send,stream,DELETE}"| GatewayB
    GatewayB -->|"1. 查轻路由 podAddr"| ClusterState
    GatewayB -->|"2. Pod 内网 HTTP 直连转发 (零 Redis 载荷)"| GatewayA
    GatewayA -->|"3. GatewayUplinkSink (默认 HTTP Webhook)"| ControlPlane
```

1. **`ClusterStatePort`**：负责节点存活心跳（ZSET `gw:nodes`，零 `KEYS` 扫描）、连接轻路由（`gw:conn:{connId} -> { nodeId, podAddr }`）与出向分布式租约（`SET NX PX` + Lua 续租/释放）。内置 `redis`（多副本生产，独立前缀 `gw:`）与 `memory`（单副本/单测）。
2. **`GatewayUplinkSink`**：统一承接 Inbound 与 Outbound 上行事件（`connected` / `disconnected` / `frame`）。核心内置通用 `HttpUplinkSink`（Bearer Auth、`x-gw-event-id` 幂等头、5xx 退避重试、4xx 快返），零队列硬绑定；后续可按需插拔 `redis-stream` / `bullmq` / `nats` / `kafka` Sink。
3. **`OutboundDriver`**：屏蔽各 IM 平台私有长连接协议与 ACK。`OutboundPoolManager` 保证**先 `await uplinkSink.deliver(event)` 成功后再回平台 `ack()`**，满足 at-least-once 语义。

## Pod 间内网通信（零 per-session Redis Mailbox）

- 彻底移除旧版每连接 `redis.duplicate() + XREAD BLOCK` 阻塞读循环，无论挂载多少外部长连接，Gateway 对 Redis 均为 `O(Pod数)` 常量级连接。
- 跨 Pod 定向操作（`GET /send /stream /DELETE`）通过 `NodePeerTransport`（默认 `HttpNodePeerTransport`）直连目标 Pod 的 `podAddr`：
  - 携带 `x-gw-forwarded: 1` 防止二次转发成环；
  - 携带 `x-gw-target-node: <nodeId>` 防止旧 Pod IP 被 K8s 迅速复用时误命中新 Pod。
- `podAddr` 解析优先级：`CONNECTION_GATEWAY_INTERNAL_URL` → `POD_IP`（K8s Downward API）→ 自动探测容器非回环 IPv4（优先 `eth0`），适配 Sealos（Cilium CNI 同 Namespace 内网默认互通）App Launchpad 零配置多副本部署。

## 入向 WebSocket 协议（`gw.ws.v2`）

基于 `ws` 实现，原生支持 RFC 6455 分片帧、文本/二进制帧与 `slowConsumerBufferBytes` 慢消费者背压淘汰（超限时主动以 `4003` 关闭）。

- `Client → Server`：`auth(token)`、`heartbeat`、`frame(frameId?, payload)`、`stream.data`、`stream.end`、`stream.error`。
- `Server → Client`：`authed(connId, namespace, nodeId, heartbeatIntervalMs)`、`heartbeat`、`frame`、`frame.ack(frameId, ok)`、`stream.open(streamId, payload)`、`stream.cancel(streamId, reason?)`、`error`。
- 收到旧版 `connection-gateway.ws.v1` 消息时直接返回 `gateway.unsupported_protocol` 升级提示并关闭连接。

## Internal HTTP API

全部 `/internal/*` 与 `/metrics` 使用 `AUTH_TOKEN` Bearer 鉴权（由 `@fastgpt-plugin/connection-gateway-protocol` 提供类型化 `ConnectionGatewayClient`）：

| API | 用途 |
| --- | --- |
| `GET /health` | 健康检查（含 `nodeId`）。 |
| `GET /metrics` | 节点级指标（`activeConnections`、`inFlightStreams`、`streamBufferBytes`、`slowConsumers`、`forwardedRequests`、`redisRoundTripMs`、`outbound.*`）。 |
| `GET /internal/connections/:connId` | 查询连接在线态（自动跨 Pod 转发）。 |
| `POST /internal/connections/:connId/send` | 发送单向透明帧（自动跨 Pod 转发）。 |
| `POST /internal/connections/:connId/stream` | 打开透明请求-响应 NDJSON 流，支持客户端 abort 级联触发 `stream.cancel`。 |
| `DELETE /internal/connections/:connId` | 强制关闭连接（自动转发到 owner Pod 实时断连）。 |
| `PUT /internal/outbound/endpoints/:endpointId` | 声明式注册/更新出向 Endpoint 并广播分片同步（响应不回传 `config` 凭据）。 |
| `DELETE /internal/outbound/endpoints/:endpointId` | 下线出向 Endpoint 并释放连接。 |
| `GET /internal/outbound/endpoints/:endpointId/status` | 查询出向 Endpoint 归属节点与运行态（脱敏）。 |

## 插件远程调试控制面（归属 `plugin-server`）

- `plugin-server` 持有 `PluginDebugConnectionStore`（Redis 维护 `source ↔ activeConnId` 与 `pluginDebug.targets` 元数据缓存），并暴露 `POST /api/internal/connection-gateway/events` 接收 Gateway 上报：
  1. `exchange` 生成新 `connId` 并写短效 pending 记录，签发仅含 `{ connId, namespace: 'plugin-debug', expiresAt }` 的 `connectToken`。
  2. CLI 连接 Gateway 完成 `auth` 时，Gateway 先回调 `inbound.connected` 由 `plugin-server` 校验 pending 并顶替同 `tmbId` 旧连接。
  3. CLI 收到 `authed` 后发送普通业务帧 `plugin-debug.metadata` 上报插件清单（热更新同理），`plugin-server` 本地落盘；`DebugPluginRepoOverlay` 直接读取本地存储并校验在线态。
  4. `inbound.disconnected` 按 `activeConnId === connId` 做 CAS 清理，避免重连竞态。
  5. `GET /plugin/debug-sessions/:tmbId` 在过渡期继续返回 `gateway: { sessionId: connId, ownerAlive, mailboxLag: 0 }`，保持与 `FastGPT` 主仓零改动兼容。

## 环境变量

完整列表与默认值见 [apps/connection-gateway/.env.template](../../apps/connection-gateway/.env.template)。

从旧版 v1 升级到 v2 的步骤与环境变量迁移对照见 [Connection Gateway v2 升级指南](../upgrade/connection-gateway-v2.zh.md)。

