---
case_version: 1
id: "FGP-DEBUG-SESSION-001"
title: "远程调试通道创建、密钥交换、WSS 绑定调用与刷新吊销"
business: "debug/session"
types: [api, cli, e2e, integration]
category: basic
scenario: success
priority: P0
status: ready
tags: [远程调试, ConnectionGateway, WSS, gw.ws.v2, 上行回调鉴权, 密钥轮换, 通道吊销, 单活CAS, 非工具调试插件过滤, 日志分级, 覆盖基础场景, 覆盖异常场景, 覆盖边界场景]
evidence: [response, cli, cache, log, metrics]
sources:
  - apps/server/src/routes/debug-session.route.ts
  - apps/server/src/routes/gateway-events.route.ts
  - apps/server/src/routes/tool.route.ts
  - apps/connection-gateway/src/routes.ts
  - apps/cli/src/commands/dev.ts
  - apps/cli/src/debug/gateway.ts
  - packages/connection-gateway-protocol/src/protocol.ts
  - packages/interface-adapter/src/contracts/route/plugin-debug-session.contract.ts
  - packages/interface-adapter/src/contracts/route/gateway-events.contract.ts
  - packages/interface-adapter/src/contracts/dto/plugin-debug-session.dto.ts
  - packages/domain/src/value-objects/error.vo.ts
  - packages/domain/src/value-objects/plugin-debug-session.vo.ts
  - packages/usecase/src/plugin/debug-session-manage.uc.ts
  - packages/usecase/src/plugin/debug-session-exchange.uc.ts
  - packages/usecase/src/plugin/debug-session-status.uc.ts
  - packages/usecase/src/plugin/handle-gateway-uplink-event.uc.ts
  - packages/usecase/src/log-error.ts
  - packages/infrastructure/src/plugin/debug-connection.store.ts
  - packages/infrastructure/src/plugin/debug-plugin.repo.ts
  - packages/infrastructure/src/plugin/debug-session.repo.ts
  - packages/infrastructure/src/plugin/plugin-runtime/drivers/connection-gateway/debug-runtime.driver.ts
  - packages/infrastructure/src/plugin/utils/plugin-lookup-error.ts
  - packages/infrastructure/src/hono/app.ts
  - packages/infrastructure/src/hono/middleware/logger.ts
  - packages/infrastructure/src/errors/error.registry.ts
routes:
  - POST /api/plugin/debug-sessions
  - POST /api/plugin/debug-sessions/connection-key:exchange
  - GET /api/plugin/debug-sessions/:tmbId
  - POST /api/plugin/debug-sessions/key:refresh
  - POST /api/plugin/debug-sessions/:tmbId/revoke
  - POST /api/internal/connection-gateway/events
  - GET /api/tools
  - GET /api/tool
  - GET /api/plugins
  - GET /api/moderation
  - POST /api/tool/runStream
  - GET /internal/connections/:connId
  - DELETE /internal/connections/:connId
  - GET /metrics
related:
  - FGP-DEBUG-GATEWAY-001
  - FGP-EXECUTION-TOOL-001
automation: []
baseline: "1a15e2b71ad2ca521db41b23502b0b20667d302e"
---

# 远程调试通道创建、密钥交换、WSS 绑定调用与刷新吊销

## 用例简介

开发者为指定 `tmbId` 启用远程调试通道，通过 CLI 使用 `connectionKey` 向 `plugin-server` 换取短时效网关连接令牌，经 `gw.ws.v2` 协议与 `connection-gateway` 建立 WebSocket 长连接并由网关回调上行事件完成激活与插件元数据上报，使服务端能发现本地调试插件并将 `runStream` 请求透明流式转发到本地执行。本例验证通道创建幂等性、两层控制面激活与离线插件隐藏、CLI 异常断线收敛、密钥轮换与吊销后的结构化 404 错误码及未消费令牌失效、单活重连顶替与断连 CAS 保护、网关上行回调独立鉴权、非工具类型调试插件过滤隔离，以及关闭远程调试或网关鉴权配置错误时的异常分级行为。

## 前置准备

- 环境与版本：本地同时启动 `apps/server`（配置指向网关的 `CONNECTION_GATEWAY_BASE_URL`、`CONNECTION_GATEWAY_PUBLIC_URL`、`CONNECTION_GATEWAY_AUTH_TOKEN`、`JWT_SECRET`，服务端据此派生 `REMOTE_DEBUG_ENABLED=true`，并可按需设置 `CONNECTION_GATEWAY_DEBUG_TICKET_TTL_MS` 与 `CONNECTION_GATEWAY_DEBUG_SESSION_TTL_MS`）与 `apps/connection-gateway`（连接真实 Redis，配置与服务端匹配的 `AUTH_TOKEN`、`JWT_SECRET`，并将 `CONNECTION_GATEWAY_UPSTREAM_SINKS` 配置为 `{"plugin-debug":{"type":"http","url":"<SERVER_BASE_URL>/api/internal/connection-gateway/events"}}`）；已构建或可直接运行 `@fastgpt-plugin/cli`；确认可读取 `apps/server` 实时日志输出。记录各进程实际地址与源码提交。
- 身份与权限：调用 `apps/server` 的常规 `/api/*`（除 `POST /api/plugin/debug-sessions/connection-key:exchange` 使用请求体内 `connectionKey` 鉴权外）携带 `Authorization: Bearer <AUTH_TOKEN>`；调用 `apps/server` 的 `POST /api/internal/connection-gateway/events` 以及 `apps/connection-gateway` 的 `/internal/*`、`/metrics` 携带 `Authorization: Bearer <CONNECTION_GATEWAY_AUTH_TOKEN>`（建议使 `AUTH_TOKEN` 与 `CONNECTION_GATEWAY_AUTH_TOKEN` 取不同值以验证鉴权隔离）。凭证与 `connectionKey` / `connectToken` 均不得明文写入仓库或未脱敏证据。
- 测试数据：生成唯一隔离的 `tmbId`（如 `fgp-debug-<run>`），对应调试源 `source = "debug:tmbId:fgp-debug-<run>"`；本地工具插件目录复用 `test/fixtures/tools/getTime`（或其只读副本），另准备一个 `moderation` 调试插件目录（复用 `apps/cli/templates/moderation` 只读副本，用于 `C7` 非工具过滤验证）。
- 复位约定：`C1 -> C2 -> C3 -> C4 -> C5 -> C7 -> C8` 围绕同一隔离 `tmbId` 连续验证完整状态机、非工具调试插件隔离与单活 CAS；`C6` 中变体 ①/②/④ 需要对照服务实例（变体 ① 为未配置 `CONNECTION_GATEWAY_BASE_URL` 的 `REMOTE_DEBUG_ENABLED=false` 实例；变体 ② 为 `CONNECTION_GATEWAY_AUTH_TOKEN` 与网关不匹配的实例；变体 ④ 为 `CONNECTION_GATEWAY_AUTH_TOKEN` 为空的实例；若当前仅启动正常启用态实例，先执行变体 ③ 并在报告中将缺失的对照变体标为阻塞）。
- 验证能力：Server 与 Gateway 的 HTTP/SSE 响应、`apps/server` 实时日志、CLI 进程 stdout/stderr 与退出状态、Redis 只读检查（服务端使用 `keyPrefix: "fastgpt-plugin:"`，实际键为 `fastgpt-plugin:plugin-debug:sessions:by-tmb:<tmbId>`、`fastgpt-plugin:plugin-debug:sessions:by-connection-key:<hash>`、`fastgpt-plugin:plugin-debug:conn:pending:<connId>`、`fastgpt-plugin:plugin-debug:conn:pending-by-source:<source>`、`fastgpt-plugin:plugin-debug:conn:active-by-source:<source>`、`fastgpt-plugin:plugin-debug:conn:source-by-conn:<connId>`；网关侧默认前缀 `gw:`，键为 `gw:nodes`、`gw:node:<nodeId>`、`gw:conn:<connId>`）以及 Gateway `GET /metrics`。
- 关联标识：记录本轮 `run`、`tmbId`、`source`、`keyId`（初始与刷新后）以及各阶段激活的 Gateway `connId`（在 `status` 兼容视图中映射为 `gateway.sessionId`）。
- 清理方式：停止本轮启动的全部 CLI 调试进程，调用 `POST /api/plugin/debug-sessions/<tmbId>/revoke` 关闭会话，确认 `GET /internal/connections/<connId>` 返回 404 且 Redis 中无残留 `active-by-source:<source>` 或 `gw:conn:<connId>`。
- 阻塞项：无（`C6` 中需要独立环境变量的对照实例按需准备）。

## 测试步骤

| 子场景 | 类型与起始状态 | 输入与操作 |
| --- | --- | --- |
| C1 | 基础场景；Redis 中无本轮 `tmbId` 调试通道 | 调用 `POST /api/plugin/debug-sessions`（`{ tmbId }`）创建通道；紧接着以相同 `tmbId` 再次调用 `POST /api/plugin/debug-sessions`；再在未启动 CLI 前调用 `GET /api/plugin/debug-sessions/<tmbId>`。 |
| C2 | 基础场景；承接 C1（通道为 `enabled`，已持有 `key_1`） | 调用 `POST /api/plugin/debug-sessions/connection-key:exchange`（`{ connectionKey: key_1 }`）核验短效令牌下发与 `expiresAt`（受 `CONNECTION_GATEWAY_DEBUG_TICKET_TTL_MS` 约束）；启动 CLI：`dev test/fixtures/tools/getTime --connect <key_1> --no-reconnect --no-interactive`（或在对应服务器地址环境下执行）；每 500ms 轮询 `GET /api/plugin/debug-sessions/<tmbId>`（最长 15s）直至 `status === "connected"`，记录返回的 `connId = data.gateway.sessionId`；随后调用 `POST /api/tool/runStream`（`pluginId: "getTime"`、`source: "debug:tmbId:<tmbId>"`、`input: {}` 及有效 `systemVar`）触发远程执行，并查询 Gateway `GET /internal/connections/<connId>` 与 `GET /metrics`。 |
| C3 | 异常场景；承接 C2（CLI 在线且 `ownerAlive === true`，记录 `connId`） | 向 CLI 进程发送 `SIGKILL` 模拟异常崩溃（或在中途强制断连）；每 500ms 轮询 `GET /api/plugin/debug-sessions/<tmbId>` 与 Gateway `GET /internal/connections/<connId>`（最长 15s）；再向该 `source` 发起一次 `POST /api/tool/runStream` 验证离线失败行为。 |
| C4 | 边界场景；重新启动 CLI 连接 `key_1` 直至 `status === "connected"` | ① 额外调用一次 `POST /api/plugin/debug-sessions/connection-key:exchange`（使用 `key_1`）获取一个暂未建立 WS 的短效令牌 `staleToken`（不连接）；② 再次用 `key_1` 保持一个在线 CLI 后，调用 `POST /api/plugin/debug-sessions/key:refresh`（`{ tmbId }`）轮换密钥得到 `key_2` 与新 `keyId`；③ 观察旧 CLI 进程连接状态；④ 尝试使用 `staleToken` 向网关发送 `gw.ws.v2` `auth` 握手（或直接重放其 `connId` 的 `inbound.connected` 回调），并用旧密钥 `key_1` 调用 `POST /api/plugin/debug-sessions/connection-key:exchange`；⑤ 再使用新密钥 `key_2` 重新启动 CLI 并轮询至 `connected`。 |
| C5 | 边界场景；承接 C4（CLI 已用 `key_2` 连接在线） | ① 调用 `POST /api/plugin/debug-sessions/<tmbId>/revoke` 故意传入不匹配的 body `{ tmbId: "other-tmb" }`；② 传入匹配的 `{ tmbId }` 正式吊销；观察 CLI 连接断开并查询 `GET /api/plugin/debug-sessions/<tmbId>` 与 Gateway `GET /internal/connections/<connId>`；③ 使用 `key_2` 尝试调 `connection-key:exchange`；④ 再次调用 `POST /api/plugin/debug-sessions`（`{ tmbId }`）重新启用通道。 |
| C6 | 异常场景；面向对照/当前 `apps/server` 实例 | ① 面向 `REMOTE_DEBUG_ENABLED=false` 对照实例调用 `POST /api/plugin/debug-sessions`（`{ tmbId }`）与 `GET /api/plugin/debug-sessions/<tmbId>`；② 面向 `CONNECTION_GATEWAY_AUTH_TOKEN` 与网关不匹配的对照实例，在存在活跃会话记录时调用 `POST /api/tool/runStream`（`pluginId: "getTime"`、`source: "debug:tmbId:<tmbId>"`）；③ 面向当前正常实例调用 `POST /api/internal/connection-gateway/events`（合法 `GatewayUplinkEvent` 载荷）：分别不带 Authorization、携带全局 `AUTH_TOKEN`（与网关 Token 不同）、以及携带正确的 `CONNECTION_GATEWAY_AUTH_TOKEN`；④ 面向 `CONNECTION_GATEWAY_AUTH_TOKEN` 为空的对照实例调用 `POST /api/internal/connection-gateway/events`。 |
| C7 | 边界场景；承接 C5（通道已重新启用并持有有效 `key_2`） | 使用 `apps/cli/templates/moderation`（或其只读副本，类型为 `moderation`）启动 CLI 调试并轮询至 `status === "connected"`；依次调用 `GET /api/tools?sources=<source>`、`GET /api/plugins?sources=<source>`、`GET /api/moderation?pluginId=<modPluginId>&source=<source>`，以及 `GET /api/tool?pluginId=fgp-non-existent-<run>&source=<source>`；观察响应与服务端日志。 |
| C8 | 边界场景；恢复为使用 `key_2` 连接 `test/fixtures/tools/getTime` 在线（记录 `conn_1`） | ① 在不手动停止第一个 CLI 的情况下，使用同一 `key_2` 启动第二个 CLI 实例连接 `test/fixtures/tools/getTime`（`--no-reconnect --no-interactive`）；② 轮询 `GET /api/plugin/debug-sessions/<tmbId>`（最长 15s）直至 `gateway.sessionId` 切换为新 `conn_2` 且 `ownerAlive === true`，同时观察第一个 CLI 收到顶替断连；③ 向 `POST /api/internal/connection-gateway/events` 补发一条属于旧 `conn_1` 的 `inbound.disconnected` 回调（模拟晚到断连事件）；④ 查询 `GET /api/plugin/debug-sessions/<tmbId>` 并调用 `POST /api/tool/runStream`（`pluginId: "getTime"`、`source`）。 |

## 预期结果

公共断言：所有证据对 `connectionKey`、`connectToken`、`AUTH_TOKEN` 和 `CONNECTION_GATEWAY_AUTH_TOKEN` 进行脱敏；整个过程不影响其他 `tmbId` 的调试会话与系统插件；结束后 CLI 进程已退出且无残留存活网关连接。

| 子场景 | 验证方式 | 特有预期 | 证据获取方式 |
| --- | --- | --- | --- |
| C1 | API 响应 + 缓存 | 首次 `create` 返回 HTTP 200，`data.source === "debug:tmbId:<tmbId>"`、`status === "enabled"`、`enabled === true`，包含非空 `keyId` 与 `connectionKey`；二次重复 `create` 幂等返回同一 `keyId` 且不再返回 `connectionKey`；未连接时 `status` 接口返回 `status === "enabled"`、`gateway` 为空且 `plugins` 为空数组 `[]`。Redis 存在 `fastgpt-plugin:plugin-debug:sessions:by-tmb:<tmbId>` 与对应 `by-connection-key` 哈希索引键。 | 保存 3 次响应的脱敏 JSON 及 Redis 只读键检查记录。 |
| C2 | API + CLI + 缓存 + 监控指标 | `exchange` 返回 HTTP 200，`data.transport === "websocket"`、`data.source === "debug:tmbId:<tmbId>"`，包含 `gatewayUrl`、`connectToken`、`expiresAt`（`expiresAt` 约等于当前时间 + `CONNECTION_GATEWAY_DEBUG_TICKET_TTL_MS`）；CLI 经 `gw.ws.v2` 握手及 `inbound.connected` / `inbound.frame(plugin-debug.metadata)` 回调后，`GET /api/plugin/debug-sessions/<tmbId>` 在超时前变为 `status === "connected"`、`gateway: { sessionId: "<connId>", ownerAlive: true, mailboxLag: 0 }`，且 `plugins` 列出 `getTime`（`source` 匹配）；`POST /api/tool/runStream` 返回 HTTP 200 且流内收到本地 `getTime` 产出的 `type === "response"` 时间数据；Gateway `GET /internal/connections/<connId>` 返回 `connected: true` 且 `GET /metrics` 中 `activeConnections >= 1`；Redis 存在 `fastgpt-plugin:plugin-debug:conn:active-by-source:<source>` 与 `gw:conn:<connId>`。 | 保存脱敏后的 `exchange`、`status`、`runStream` 流帧、CLI 日志、Gateway `/internal/connections/<connId>` 与 `/metrics` 快照及 Redis 键快照。 |
| C3 | API + CLI + 缓存 + 日志 | CLI 异常退出后，Gateway 关闭连接并投递 `inbound.disconnected`、删除 `gw:conn:<connId>`，`GET /internal/connections/<connId>` 返回 404；Server 控制面清理 `active-by-source:<source>`，`GET /api/plugin/debug-sessions/<tmbId>` 不再暴露调试插件（`plugins` 为 `[]` 且 `status !== "connected"`）；对离线 `source` 发起的 `runStream` 及时返回失败错误（HTTP 400 且 `error.code === "plugin.runtime.plugin_not_found"` 或流内错误帧），不会无限挂起；若在查元数据阶段命中离线会话（`connection_gateway.session_not_found`），服务端 `Tool Run Error` 记在 `warn` 级别而非 `error`。 | 保存断线前后 `status` 接口、Gateway 404 响应、失败 `runStream` 响应与耗时、Redis 键快照及服务端日志片段。 |
| C4 | API + CLI + 缓存 + 日志 | `key:refresh` 返回 HTTP 200，生成新的 `keyId` 与 `key_2`（均不同于旧值）且 `updatedAt` 更新，状态查询 `GET /api/plugin/debug-sessions/<tmbId>` 返回非空 `refreshedAt`；旧 CLI 在线连接被 Gateway 主动断开；轮换前换出的 `staleToken` 无法激活上线（WS 鉴权失败关闭码 `4004` / 回调返回 HTTP 403，且 Redis 中旧 `pending` 键已失效）；使用旧密钥 `key_1` 调 `connection-key:exchange` 返回 HTTP 404 且 `error.code === "plugin.debug.connection_key_not_found"`，服务端 `Exchange debug channel connection key failed` 记在 `warn` 级别（非 `error`），且 `http/res` 不输出重复 `failed - 404` `warn` 日志；Redis 旧 `by-connection-key` 映射已删除；使用 `key_2` 启动 CLI 可成功绑定并恢复 `connected`。 | 保存刷新响应、旧 CLI 断连输出、`staleToken` 被拒证据、旧 key 404 响应、对应时间窗服务端日志、Redis 键对比及新 CLI 重连后的 `status` 响应。 |
| C5 | API + CLI + 缓存 + 日志 | ① `tmbId` 不匹配时返回 HTTP 400（`Debug channel tmbId mismatch`），不影响在线连接；② 匹配 `tmbId` 吊销返回 HTTP 200 `{ data: { revoked: true } }`，在线 CLI 被断开，`GET /internal/connections/<connId>` 返回 404，`GET /api/plugin/debug-sessions/<tmbId>` 返回 `status === "disconnected"`、`revokedAt` 非空、`plugins: []`，且 `active-by-source` 与未消费 `pending` 均已清理；③ 此时用 `key_2` 调 `exchange` 返回 HTTP 404 且 `error.code === "plugin.debug.connection_key_disabled"`，服务端 `Exchange debug channel connection key failed` 记在 `warn` 级别（非 `error`），且 `http/res` 不输出重复 `failed - 404` `warn` 日志；④ 再次 `POST /api/plugin/debug-sessions` 返回 HTTP 200，通道恢复 `status === "enabled"` 且可继续使用。 | 保存 4 步脱敏响应 JSON、Gateway 404 响应、对应时间窗服务端日志与 CLI 断连输出。 |
| C6 | API 响应 + 日志 | ① 关闭态对照实例两个接口均返回 HTTP 400，且 `error.code === "plugin.remote_debug_disabled"`；② 网关鉴权 token 错误对照实例在 Gateway 返回 401 时，不将其误包装为 404 `plugin.runtime.plugin_not_found` 或 `connection_gateway.session_not_found`，而是返回 `error.code === "common.operation_failed"`，且服务端 `Tool Run Error` 保留 `error` 级别日志；③ `POST /api/internal/connection-gateway/events` 不带 Token 或仅带全局 `AUTH_TOKEN` 均返回 HTTP 401，携带正确 `CONNECTION_GATEWAY_AUTH_TOKEN` 可通过鉴权进入业务校验（不会因与全局 `AUTH_TOKEN` 不同而被拦截）；④ `CONNECTION_GATEWAY_AUTH_TOKEN` 为空的对照实例返回 HTTP 401（fail-closed，绝不匿名放行）。 | 保存各对照变体的 HTTP 状态码、错误响应 JSON 及服务端日志片段。 |
| C7 | API + CLI + 日志 | `GET /api/tools?sources=<source>` 返回 HTTP 200 且 `data` 中不包含该 `moderation` 调试插件（不再因非工具类型抛出 HTTP 500）；`GET /api/plugins?sources=<source>` 返回 HTTP 200 且列出该 `moderation` 调试插件；`GET /api/moderation?pluginId=<modPluginId>&source=<source>` 返回 HTTP 200；查询不存在的调试插件 `GET /api/tool?pluginId=fgp-non-existent-<run>&source=<source>` 返回 HTTP 404 且 `error.code === "plugin.runtime.plugin_not_found"`，服务端 `Tool Detail Error` 记在 `warn` 级别（非 `error`）。 | 保存 4 次接口响应 JSON、CLI 连接状态及对应时间窗服务端日志。 |
| C8 | API + CLI + 缓存 | 第二个 CLI 上线后，第一个 CLI 收到被顶替断连（`replaced_by_new_connection`），`GET /api/plugin/debug-sessions/<tmbId>` 的 `gateway.sessionId` 更新为 `conn_2` 且 `ownerAlive === true`；补发旧 `conn_1` 的 `inbound.disconnected` 回调返回 HTTP 200 `{ data: { accepted: true } }`，但因控制面严格执行 `activeConnId === connId` 原子 CAS 校验，Redis `active-by-source:<source>` 仍保持指向 `conn_2` 且保留其 `metadata`；随后 `POST /api/tool/runStream` 仍返回 HTTP 200 并成功命中 `conn_2` 的本地 `getTime`。 | 保存切换前后 `status` 响应、旧 CLI 断连日志、补发 `inbound.disconnected` 响应、Redis `active-by-source` 快照及最终 `runStream` 流帧。 |
