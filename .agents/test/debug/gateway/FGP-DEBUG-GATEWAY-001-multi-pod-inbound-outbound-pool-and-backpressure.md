---
case_version: 1
id: "FGP-DEBUG-GATEWAY-001"
title: "Connection Gateway 多 Pod 入向跨节点转发、资源背压与出向分片漂移"
business: "debug/gateway"
types: [api, integration, e2e]
category: basic
scenario: success
priority: P0
status: ready
tags: [ConnectionGateway, 多Pod转发, O(Pod)连接数, gw.ws.v2, 协议降级拒绝, maxFrameBytes, 慢消费者背压, 优雅停机, Outbound分片漂移, 覆盖基础场景, 覆盖异常场景, 覆盖边界场景]
evidence: [response, cache, metrics, log]
sources:
  - apps/connection-gateway/main.ts
  - apps/connection-gateway/src/deps.ts
  - apps/connection-gateway/src/routes.ts
  - apps/connection-gateway/src/outbound.routes.ts
  - apps/connection-gateway/src/pod-address.ts
  - apps/connection-gateway/src/multi-node.integration.test.ts
  - packages/connection-gateway-protocol/src/protocol.ts
  - packages/connection-gateway-protocol/src/outbound.ts
  - packages/connection-gateway-protocol/src/token.ts
  - packages/connection-gateway-protocol/src/client.ts
  - packages/infrastructure/src/connection-gateway/redis-cluster-state.ts
  - packages/infrastructure/src/connection-gateway/inbound-pool.ts
  - packages/infrastructure/src/connection-gateway/peer-transport.ts
  - packages/infrastructure/src/connection-gateway/resource-limiter.ts
  - packages/infrastructure/src/connection-gateway/transports/websocket-transport.ts
  - packages/infrastructure/src/connection-gateway/http-uplink-sink.ts
  - packages/infrastructure/src/connection-gateway/outbound-endpoint.store.ts
  - packages/infrastructure/src/connection-gateway/outbound-scheduler.ts
  - packages/infrastructure/src/connection-gateway/outbound-pool.ts
routes:
  - GET /health
  - GET /metrics
  - GET /internal/connections/:connId
  - POST /internal/connections/:connId/send
  - POST /internal/connections/:connId/stream
  - DELETE /internal/connections/:connId
  - PUT /internal/outbound/endpoints/:endpointId
  - DELETE /internal/outbound/endpoints/:endpointId
  - GET /internal/outbound/endpoints/:endpointId/status
related:
  - FGP-DEBUG-SESSION-001
automation: []
baseline: "1a15e2b71ad2ca521db41b23502b0b20667d302e"
---

# Connection Gateway 多 Pod 入向跨节点转发、资源背压与出向分片漂移

## 用例简介

多副本 `apps/connection-gateway` 共享同一 Redis 实例组成无业务语义的双角色长连接池（`inbound` 与 `outbound`），通过轻路由与 Pod 间内网直连转发替代每连接阻塞读循环。本例验证双 Pod 跨节点转发与 Redis `O(Pod)` 常量连接数、旧协议拒绝与单连接 `maxFrameBytes` 限制、流中途超时/断连/取消的 NDJSON 错误与失效路由清理、慢消费者背压淘汰与角色拆分、优雅停机排空顺序，以及 Outbound 声明式管理、脱敏、跨 Pod 状态查询与硬宕机后无广播租约过期自动漂移。

## 前置准备

- 环境与版本：本地准备真实 Redis（可使用现有 dev Redis，通过独立键前缀 `CONNECTION_GATEWAY_REDIS_PREFIX=gw:it-<run>:` 隔离测试数据）及一个本地临时 HTTP 回调接收服务（用于承接 `CONNECTION_GATEWAY_UPSTREAM_SINKS` 上行事件并记录接收顺序）；同时启动 2 个 `apps/connection-gateway` 进程（Pod A 与 Pod B），配置不同 HTTP/WS 端口、`CONNECTION_GATEWAY_NODE_ID`（如 `gw-it-<run>-a` / `gw-it-<run>-b`）、指向各自 HTTP 端口的 `CONNECTION_GATEWAY_INTERNAL_URL`（如 `http://127.0.0.1:<portA>` / `<portB>`）、相同的 `AUTH_TOKEN` 与 `JWT_SECRET`、`CONNECTION_GATEWAY_STATE_DRIVER=redis` 与 `CONNECTION_GATEWAY_ROLES=inbound,outbound`。为加速 `C5` 故障漂移验收，可将 `CONNECTION_GATEWAY_HEARTBEAT_INTERVAL_MS=1000`、`CONNECTION_GATEWAY_NODE_HEARTBEAT_TTL_MS=3000`、`CONNECTION_GATEWAY_LEASE_TTL_MS=2000`、`CONNECTION_GATEWAY_OUTBOUND_RECONCILE_INTERVAL_MS=500`。
- 身份与权限：调用两个 Pod 的 `/internal/*` 与 `/metrics` 携带 `Authorization: Bearer <AUTH_TOKEN>`；入向 WS 握手使用与 Gateway 同源 `JWT_SECRET` 签发的 `HmacGatewayConnectToken`（不依赖 `plugin-server`）；所有凭证与签发令牌在证据中脱敏。
- 测试数据：按本轮 `run` 生成唯一 `connId`（如 `it-<run>-*`）、`endpointId`（如 `it-ep-<run>-*`）与独立命名空间（如 `it-ns-<run>`，映射到本地回调接收服务）；Outbound 使用内置 `mock` driver 与含占位敏感字段（如 `{ appSecret: "placeholder-secret-<run>" }`）的 `config`。
- 复位约定：`C1 -> C2` 共用双 Pod 集群基线 D0；`C3` 另启一组带小 `CONNECTION_GATEWAY_SLOW_CONSUMER_BUFFER_BYTES`（如 `4096`）的测试 Pod 与纯 `CONNECTION_GATEWAY_ROLES=outbound` 对照 Pod（独立端口与 `gw:it-<run>-c3:` 前缀）；`C4` 验证 Pod A `SIGTERM` 优雅停机；`C5` 启动一对干净双 Pod 验证 Outbound 生命周期及 Owner `SIGKILL` 硬宕机自动漂移。
- 验证能力：双 Pod 的 HTTP/NDJSON 响应、`GET /health` 与 `GET /metrics`、WS 客户端收发帧与关闭码、本地回调服务收到的 `GatewayUplinkEvent` 记录、Redis 只读检查（`CLIENT LIST`、`ZRANGE gw:it-<run>:nodes 0 -1`、`GET gw:it-<run>:node:<nodeId>`、`GET gw:it-<run>:conn:<connId>`、`HGET gw:it-<run>:outbound:endpoints <epId>`、`GET gw:it-<run>:lease:outbound:<epId>`）以及进程退出码与日志。
- 关联标识：记录本轮 `run`、独立 Redis 前缀 `gw:it-<run>:`、各 Pod `nodeId` / `podAddr`、测试 `connId` 与 `endpointId`。
- 清理方式：关闭所有测试 WS 客户端，对残留 `endpointId` 调用 `DELETE /internal/outbound/endpoints/<epId>`，停止本轮启动的临时 Gateway Pod 与本地回调服务，并确认 Redis 中不再存在本轮前缀下的活跃连接或租约键。
- 阻塞项：无。

## 测试步骤

| 子场景 | 类型与起始状态 | 输入与操作 |
| --- | --- | --- |
| C1 | 基础场景；双 Pod（Pod A、Pod B）已启动并共享真实 Redis（前缀 `gw:it-<run>:`） | ① 调用两节点 `GET /health` 并在 Redis 执行 `CLIENT LIST` 记录空闲基线连接数，检查 `gw:it-<run>:nodes` ZSET；② 使用签发的 `gw.ws.v2` 令牌将客户端 `conn_cross` 连到 Pod A 并完成 `auth`，回复后续 `stream.open`；③ 面向 Pod B 依次调用 `GET /internal/connections/conn_cross`、`POST /internal/connections/conn_cross/send`（`{ frameId: "f-1", payload: { ping: 1 } }`）与 `POST /internal/connections/conn_cross/stream`（`{ streamId: "s-1", payload: { echo: "hi" } }`），并查询 Pod B `GET /metrics`；④ 向 Pod A 与 Pod B 并发挂入 50~200 条通过 `auth` 的空闲 WS 连接，复查 Redis `CLIENT LIST` 客户连接总数。 |
| C2 | 异常场景；承接 D0（双 Pod 在线，使用独立 `connId`） | ① 新建 WS 连入 Pod A，直接发送旧协议帧 `{ protocol: "connection-gateway.ws.v1", type: "auth", requestId: "legacy-1", token: "x" }`；② 签发带 `maxFrameBytes: 128` 的令牌连入 Pod A，分别发送超过 128 字节的文本帧与二进制帧；③ 在 Pod A 上建立正常连接 `conn_stream`，通过 Pod B 打开 3 个流变体：变体 a 客户端在首帧后主动 `abort`；变体 b 客户端不发 `stream.end` 且设置短 `timeoutMs: 100`；变体 c 收到首帧后直接中断底层 WS；④ 对在线连接 `conn_kick`（连在 Pod A）从 Pod B 调用 `DELETE /internal/connections/conn_kick`；⑤ 在 Redis 中写入一条指向 Pod A 上不存在连接 `conn_ghost` 的陈旧路由后，向 Pod B 调用 `POST /internal/connections/conn_ghost/send` 与 `/stream`。 |
| C3 | 边界场景；启动独立小缓冲 Pod C（`CONNECTION_GATEWAY_SLOW_CONSUMER_BUFFER_BYTES=4096`）与纯出向对照 Pod D（`CONNECTION_GATEWAY_ROLES=outbound`） | ① 连接慢消费者 WS 到 Pod C 后暂停底层 socket 读取（`socket.pause()`），持续向 `POST /internal/connections/<slowConnId>/send` 发送较大载荷帧直至触发保护，记录 HTTP 状态、WS 关闭码与 Pod C `GET /metrics`；② 尝试连接 Pod D 的 `CONNECTION_GATEWAY_WS_PORT` 并查询 Pod D `GET /metrics`。 |
| C4 | 边界场景；Pod A 持有至少 1 条已认证 WS 连接 `conn_drain`（回调指向本地接收服务） | 向 Pod A 进程发送 `SIGTERM`；在停机过程中尝试建立新 WS 连接到 Pod A，同时记录 `conn_drain` 断开事件、本地回调服务收到 `inbound.disconnected` 的时间点、Redis 中 `gw:it-<run>:conn:conn_drain` 与 `gw:it-<run>:node:<podA>` 的清理状态及 Pod A 进程退出码（最长等待 10s）。 |
| C5 | 基础与异常恢复；启动干净双 Pod（Pod A、Pod B，`outbound` 角色启用，短租约与对账周期） | ① 向 Pod A 调用 `PUT /internal/outbound/endpoints/<epId>`（`driver: "mock"`、`enabled: true`、`config: { appSecret: "placeholder-secret-<run>", tags: [] }`），紧接着再次 `PUT` 更新 `config`；② 轮询 `GET /internal/outbound/endpoints/<epId>/status`（最长 10s）确认已分配 `ownerNodeId` 且 `state === "connected"`，再向**非 Owner Pod** 调用 `GET /internal/outbound/endpoints/<epId>/status`；③ 向 Owner Pod 发送 `SIGKILL` 模拟硬宕机（不触发优雅释租与广播），每 200ms 轮询存活 Pod 的 `GET /internal/outbound/endpoints/<epId>/status` 与 Redis `gw:it-<run>:lease:outbound:<epId>`（最长等待 `LEASE_TTL_MS + RECONCILE_INTERVAL_MS + 5s`）；④ 调用 `DELETE /internal/outbound/endpoints/<epId>`，再查 `GET .../status` 与 Redis 键。 |

## 预期结果

公共断言：Gateway 所有 `/internal/*` 与 `/metrics` 在缺少或错误 `AUTH_TOKEN` 时返回 HTTP 401；跨节点转发仅走 Pod 内网直连 HTTP，不写入任何旧版 `mailbox` 键；测试结束后本轮前缀 `gw:it-<run>:*` 无残留活跃连接或租约。

| 子场景 | 验证方式 | 特有预期 | 证据获取方式 |
| --- | --- | --- | --- |
| C1 | API + WS + 缓存 + 监控指标 | ① 两节点 `/health` 返回 200 及各自 `nodeId`，Redis `gw:it-<run>:nodes` 含两节点且 `gw:it-<run>:conn:conn_cross` 指向 Pod A；② 面向 Pod B 的 `GET` 返回 200（`connected: true`、`nodeId: "<podA>"`），`POST /send` 返回 202 且 Pod A 侧 WS 收到帧，`POST /stream` 返回 200 `application/x-ndjson` 并完整收到 `data` + `end` 分片；③ Pod B `GET /metrics` 中 `forwardedRequests >= 3`；④ 并发挂入 50~200 条 WS 连接后，Redis `CLIENT LIST` 客户端连接数相对基线增量 `=== 0`（保持 `O(Pod)` 常量）。 | 保存 `/health`、跨 Pod `GET`/`send`/`stream` 响应、Pod B `/metrics` 及挂载前后的 Redis `CLIENT LIST` 计数快照。 |
| C2 | API + WS + 缓存 | ① 旧协议 `connection-gateway.ws.v1` 收到 `type === "error"`、`code === "gateway.unsupported_protocol"` 后以关闭码 `1002` 断连；② 超限入向文本与二进制帧均收到 `type === "error"`、`code === "gateway.frame_too_large"`，且本地回调服务未收到 `inbound.frame`；③ 变体 a 客户端 `abort` 后 Pod A 侧 WS 收到 `stream.cancel`；变体 b 与变体 c 在 NDJSON 流中均收到结构化 `{ type: "error", streamId, code }` 分片（分别为 `gateway.stream_timeout` 与 `gateway.connection_closed`），而非静默断流；④ `DELETE` 跨 Pod 返回 `{ data: { closed: true } }`，WS 断开且 `gw:it-<run>:conn:conn_kick` 已删除；⑤ `conn_ghost` 跨 Pod `send` / `stream` 返回 HTTP 404，且陈旧 Redis 路由键已被自动清理。 | 保存各变体 WS 帧、NDJSON 响应流、HTTP 状态码、回调日志及清理前后的 Redis `GET gw:it-<run>:conn:*` 快照。 |
| C3 | API + WS + 监控指标 | ① 慢消费者在待发缓冲超过 `4096` 字节时，WS 被主动以关闭码 `4003` 断开，触发帧的 `POST /send` 返回 HTTP 429（`gateway.slow_consumer`），且 Pod C `GET /metrics` 中 `slowConsumers >= 1`；② 纯出向 Pod D 不接受 WS 端口连接（`ECONNREFUSED`），其 `GET /metrics` 中 `roles` 等于 `["outbound"]`。 | 保存 HTTP 429 响应、WS 关闭码 `4003`、Pod C/D 的 `/metrics` 快照与 WS 端口拒绝连接记录。 |
| C4 | WS + 回调 + 缓存 + 进程日志 | 收到 `SIGTERM` 后 Pod A 立即拒绝新 WS 连接；`conn_drain` 被主动断开，本地回调服务在进程退出前收到 `inbound.disconnected` 事件；Redis 中 `gw:it-<run>:conn:conn_drain`、`gw:it-<run>:node:<podA>` 与 `gw:it-<run>:nodes` 对应成员均被清理；Pod A 在超时前以退出码 `0` 正常退出。 | 保存本地回调事件记录、新连接被拒记录、停机后 Redis 只读快照及 Pod A 退出码与停机日志。 |
| C5 | API + 缓存 + 监控指标 | ① 首次与二次 `PUT` 返回 HTTP 200，`version` 严格递增为 `1` 与 `2`，且 `PUT` 与 `GET .../status` 响应体均不包含 `config` 或 `placeholder-secret-<run>`（凭据脱敏）；② 向非 Owner Pod 查询 `GET .../status` 自动转发至 Owner Pod 并返回真实 `ownerNodeId`、`state === "connected"` 与非空 `lastConnectedAt`；③ Owner Pod `SIGKILL` 硬宕机后，在旧租约过期前存活 Pod 不抢占，过期后无需广播与手动干预即由定时对账自动接管，`GET .../status` 的 `ownerNodeId` 切换为存活 Pod、`state === "connected"`，Redis `gw:it-<run>:lease:outbound:<epId>` 值更新为存活 Pod `nodeId`；④ `DELETE` 返回 `{ data: { deleted: true } }`，后续 `GET .../status` 返回 HTTP 404，Redis Hash 字段与租约键均已移除。 | 保存两次 `PUT`、跨 Pod `GET .../status`、硬宕机前后状态与 Redis 租约轮询记录以及 `DELETE` 后验证快照。 |
