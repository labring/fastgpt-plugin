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
tags: [远程调试, ConnectionGateway, WSS, 密钥轮换, 通道吊销, 非工具调试插件过滤, 日志分级, 覆盖基础场景, 覆盖异常场景, 覆盖边界场景]
evidence: [response, cli, cache, log, metrics]
sources:
  - apps/server/src/routes/debug-session.route.ts
  - apps/server/src/routes/tool.route.ts
  - apps/connection-gateway/src/routes.ts
  - apps/cli/src/commands/dev.ts
  - packages/interface-adapter/src/contracts/route/plugin-debug-session.contract.ts
  - packages/interface-adapter/src/contracts/dto/plugin-debug-session.dto.ts
  - packages/domain/src/value-objects/error.vo.ts
  - packages/domain/src/value-objects/plugin-debug-session.vo.ts
  - packages/usecase/src/log-error.ts
  - packages/infrastructure/src/plugin/debug-plugin.repo.ts
  - packages/infrastructure/src/plugin/debug-session.repo.ts
  - packages/infrastructure/src/plugin/utils/plugin-lookup-error.ts
  - packages/infrastructure/src/hono/middleware/logger.ts
  - packages/infrastructure/src/connection-gateway/session-registry.ts
  - packages/infrastructure/src/connection-gateway/mailbox.ts
  - packages/infrastructure/src/errors/error.registry.ts
routes:
  - POST /api/plugin/debug-sessions
  - POST /api/plugin/debug-sessions/connection-key:exchange
  - GET /api/plugin/debug-sessions/:tmbId
  - POST /api/plugin/debug-sessions/key:refresh
  - POST /api/plugin/debug-sessions/:tmbId/revoke
  - GET /api/tools
  - GET /api/tool
  - GET /api/plugins
  - GET /api/moderation
  - POST /api/tool/runStream
  - GET /internal/sessions/by-source/:source/status
  - DELETE /internal/sessions/:sessionId
  - GET /metrics
related:
  - FGP-EXECUTION-TOOL-001
automation: []
baseline: "3250726c91c968cba1f0c447c58984d575506a6c"
---

# 远程调试通道创建、密钥交换、WSS 绑定调用与刷新吊销

## 用例简介

开发者为指定 `tmbId` 启用远程调试通道，通过 CLI 使用 `connectionKey` 换取短时效网关令牌并建立 WebSocket 长连接，使服务端能发现本地调试插件并将 `runStream` 请求路由到本地执行。本例验证通道创建幂等性、WSS 绑定与离线插件隐藏、CLI 异常断线收敛、密钥轮换与吊销后的结构化 404 错误码及日志分级、非工具类型调试插件在工具列表中的过滤隔离，以及关闭远程调试或网关鉴权配置错误时的异常分级行为。

## 前置准备

- 环境与版本：本地同时启动 `apps/server`（配置指向网关的 `CONNECTION_GATEWAY_BASE_URL`、`CONNECTION_GATEWAY_PUBLIC_URL`、`CONNECTION_GATEWAY_AUTH_TOKEN`、`JWT_SECRET`，服务端据此派生 `REMOTE_DEBUG_ENABLED=true`）与 `apps/connection-gateway`（连接真实 Redis，配置匹配的 `AUTH_TOKEN` 与 `JWT_SECRET`）；已构建或可直接运行 `@fastgpt-plugin/cli`；确认可读取 `apps/server` 实时日志输出。记录各进程实际地址与源码提交。
- 身份与权限：调用 `apps/server` 的 `/api/*`（除 `POST /api/plugin/debug-sessions/connection-key:exchange` 使用请求体内的 `connectionKey` 鉴权外）携带 `Authorization: Bearer <AUTH_TOKEN>`；调用 `apps/connection-gateway` 的 `/internal/*` 与 `/metrics` 携带 `Authorization: Bearer <CONNECTION_GATEWAY_AUTH_TOKEN>`。凭证与 `connectionKey` / `connectToken` 均不得明文写入仓库或未脱敏证据。
- 测试数据：生成唯一隔离的 `tmbId`（如 `fgp-debug-<run>`），对应调试源 `source = "debug:tmbId:fgp-debug-<run>"`；本地工具插件目录复用 `test/fixtures/tools/getTime`（或其只读副本），另准备一个 `moderation` 调试插件目录（复用 `apps/cli/templates/moderation` 只读副本，用于 `C7` 非工具过滤验证）。
- 复位约定：`C1 -> C2 -> C3 -> C4 -> C5 -> C7` 围绕同一隔离 `tmbId` 连续验证完整状态机与非工具调试插件隔离；`C6` 需要对照服务实例（变体 ① 为未配置 `CONNECTION_GATEWAY_BASE_URL` 的 `REMOTE_DEBUG_ENABLED=false` 实例；变体 ② 为 `CONNECTION_GATEWAY_AUTH_TOKEN` 与网关不匹配的实例；若当前仅启动正常启用态实例，在报告中将对应变体标为阻塞并说明缺少对照实例）。
- 验证能力：Server 与 Gateway 的 HTTP/SSE 响应、`apps/server` 实时日志、CLI 进程 stdout/stderr 与退出状态、Redis 只读检查（受服务端 `keyPrefix: "fastgpt-plugin:"` 影响，实际键为 `fastgpt-plugin:plugin-debug:sessions:by-tmb:<tmbId>`、`fastgpt-plugin:plugin-debug:sessions:by-connection-key:<hash>` 及网关侧 `connection-gateway:sessions:*`、`connection-gateway:mailbox:*`）以及 Gateway `GET /metrics`。
- 关联标识：记录本轮 `run`、`tmbId`、`source`、`keyId`（初始与刷新后）及 Gateway `sessionId`。
- 清理方式：停止本轮启动的全部 CLI 调试进程，调用 `POST /api/plugin/debug-sessions/<tmbId>/revoke` 关闭会话，确认 Gateway `/internal/sessions/by-source/<encodedSource>/status` 不再有存活连接。
- 阻塞项：无（`C6` 的 `REMOTE_DEBUG_ENABLED=false` 对照实例按需准备）。

## 测试步骤

| 子场景 | 类型与起始状态 | 输入与操作 |
| --- | --- | --- |
| C1 | 基础场景；Redis 中无本轮 `tmbId` 调试通道 | 调用 `POST /api/plugin/debug-sessions`（`{ tmbId }`）创建通道；紧接着以相同 `tmbId` 再次调用 `POST /api/plugin/debug-sessions`；再在未启动 CLI 前调用 `GET /api/plugin/debug-sessions/<tmbId>`。 |
| C2 | 基础场景；承接 C1（通道为 `enabled`，已持有 `key_1`） | 调用 `POST /api/plugin/debug-sessions/connection-key:exchange`（`{ connectionKey: key_1 }`）核验令牌下发；启动 CLI：`dev test/fixtures/tools/getTime --connect <key_1> --no-reconnect --no-interactive`（或在对应服务器地址环境下执行）；每 500ms 轮询 `GET /api/plugin/debug-sessions/<tmbId>`（最长 15s）直至 `status === "connected"`；随后调用 `POST /api/tool/runStream`（`pluginId: "getTime"`、`source: "debug:tmbId:<tmbId>"`、`input: {}` 及有效 `systemVar`）触发远程执行，并查询 Gateway `GET /metrics`。 |
| C3 | 异常场景；承接 C2（CLI 在线且 `ownerAlive === true`） | 向 CLI 进程发送 `SIGKILL` 模拟异常崩溃（或在中途强制断连）；每 500ms 轮询 `GET /api/plugin/debug-sessions/<tmbId>` 与 Gateway `GET /internal/sessions/by-source/<encodedSource>/status`（最长 15s）；再向该 `source` 发起一次 `POST /api/tool/runStream` 验证离线失败行为。 |
| C4 | 边界场景；重新启动 CLI 连接 `key_1` 直至 `status === "connected"` | 调用 `POST /api/plugin/debug-sessions/key:refresh`（`{ tmbId }`）轮换密钥得到 `key_2` 与新 `keyId`；观察旧 CLI 进程连接状态；使用旧密钥 `key_1` 调用 `POST /api/plugin/debug-sessions/connection-key:exchange`；再使用新密钥 `key_2` 重新启动 CLI 并轮询至 `connected`。 |
| C5 | 边界场景；承接 C4（CLI 已用 `key_2` 连接在线） | ① 调用 `POST /api/plugin/debug-sessions/<tmbId>/revoke` 故意传入不匹配的 body `{ tmbId: "other-tmb" }`；② 传入匹配的 `{ tmbId }` 正式吊销；观察 CLI 连接断开并查询 `GET /api/plugin/debug-sessions/<tmbId>`；③ 使用 `key_2` 尝试调 `connection-key:exchange`；④ 再次调用 `POST /api/plugin/debug-sessions`（`{ tmbId }`）重新启用通道。 |
| C6 | 异常场景；面向对照 `apps/server` 实例 | ① 面向 `REMOTE_DEBUG_ENABLED=false` 对照实例调用 `POST /api/plugin/debug-sessions`（`{ tmbId }`）与 `GET /api/plugin/debug-sessions/<tmbId>`；② 面向 `CONNECTION_GATEWAY_AUTH_TOKEN` 配置错误但指向存活网关的对照实例，调用 `POST /api/tool/runStream`（`pluginId: "getTime"`、`source: "debug:tmbId:<tmbId>"`）并观察响应错误码与服务端日志级别。 |
| C7 | 边界场景；承接 C5（通道已重新启用并持有有效 `key_2`） | 使用 `apps/cli/templates/moderation`（或其只读副本，类型为 `moderation`）启动 CLI 调试并轮询至 `status === "connected"`；依次调用 `GET /api/tools?sources=<source>`、`GET /api/plugins?sources=<source>`、`GET /api/moderation?pluginId=<modPluginId>&source=<source>`，以及 `GET /api/tool?pluginId=fgp-non-existent-<run>&source=<source>`；观察响应与服务端日志。 |

## 预期结果

公共断言：所有证据对 `connectionKey`、`connectToken` 和 `Bearer` token 进行脱敏；整个过程不影响其他 `tmbId` 的调试会话与系统插件；结束后 CLI 进程已退出且无残留存活网关连接。

| 子场景 | 验证方式 | 特有预期 | 证据获取方式 |
| --- | --- | --- | --- |
| C1 | API 响应 + 缓存 | 首次 `create` 返回 HTTP 200，`data.source === "debug:tmbId:<tmbId>"`、`status === "enabled"`、`enabled === true`，包含非空 `keyId` 与 `connectionKey`；二次重复 `create` 幂等返回同一 `keyId` 且不再返回 `connectionKey`；未连接时 `status` 接口返回 `status === "enabled"` 且 `plugins` 为空数组 `[]`。Redis 存在 `plugin-debug:sessions:by-tmb:<tmbId>` 与对应哈希索引键。 | 保存 3 次响应的脱敏 JSON 及 Redis 只读键检查记录。 |
| C2 | API + CLI + 监控指标 | `exchange` 返回 HTTP 200，`data.transport === "websocket"`、`data.source === "debug:tmbId:<tmbId>"`，包含 `gatewayUrl`、`connectToken`、`expiresAt`；CLI 成功绑定后，`GET /api/plugin/debug-sessions/<tmbId>` 在超时前变为 `status === "connected"`、`gateway.ownerAlive === true`，且 `plugins` 列出 `getTime`（`source` 匹配）；`POST /api/tool/runStream` 返回 HTTP 200 且流内收到本地 `getTime` 产出的 `type === "response"` 时间数据；Gateway `/metrics` 显示活跃连接与会话指标正常更新。 | 保存脱敏后的 `exchange`、`status`、`runStream` 流帧、CLI 日志和 Gateway `/metrics` 快照。 |
| C3 | API + CLI + 缓存 + 日志 | CLI 异常退出后，Gateway 标记连接离线（`ownerAlive === false` 或会话移除），Server `GET /api/plugin/debug-sessions/<tmbId>` 不再暴露调试插件（`plugins` 变为 `[]` 且 `status !== "connected"`）；对离线 `source` 发起的 `runStream` 及时返回失败错误（HTTP 400 且 `error.code === "plugin.runtime.plugin_not_found"` 或流内错误帧），不会无限挂起；若在查元数据阶段命中离线会话（`connection_gateway.session_not_found`），服务端 `Tool Run Error` 记在 `warn` 级别而非 `error`。 | 保存断线前后 `status` 接口、Gateway 内部状态查询、失败 `runStream` 响应与耗时及服务端日志片段。 |
| C4 | API + CLI + 缓存 + 日志 | `key:refresh` 返回 HTTP 200，生成新的 `keyId` 与 `key_2`（均不同于旧值）且 `updatedAt` 更新，状态查询 `GET /api/plugin/debug-sessions/<tmbId>` 返回非空 `refreshedAt`；旧 CLI 在线连接被 Gateway 主动断开；使用旧密钥 `key_1` 调 `connection-key:exchange` 返回 HTTP 404 且 `error.code === "plugin.debug.connection_key_not_found"`，服务端 `Exchange debug channel connection key failed` 记在 `warn` 级别（非 `error`），且 `http/res` 不输出重复 `failed - 404` `warn` 日志；Redis 旧 `by-connection-key` 映射已删除；使用 `key_2` 启动 CLI 可成功绑定并恢复 `connected`。 | 保存刷新响应、旧 CLI 断连输出、旧 key 404 响应、对应时间窗服务端日志、Redis 键对比及新 CLI 重连后的 `status` 响应。 |
| C5 | API + CLI + 缓存 + 日志 | ① `tmbId` 不匹配时返回 HTTP 400（`Debug channel tmbId mismatch`），不影响在线连接；② 匹配 `tmbId` 吊销返回 HTTP 200 `{ data: { revoked: true } }`，在线 CLI 被断开，`GET /api/plugin/debug-sessions/<tmbId>` 返回 `status === "disconnected"`、`revokedAt` 非空、`plugins: []`；③ 此时用 `key_2` 调 `exchange` 返回 HTTP 404 且 `error.code === "plugin.debug.connection_key_disabled"`，服务端 `Exchange debug channel connection key failed` 记在 `warn` 级别（非 `error`），且 `http/res` 不输出重复 `failed - 404` `warn` 日志；④ 再次 `POST /api/plugin/debug-sessions` 返回 HTTP 200，通道恢复 `status === "enabled"` 且可继续使用。 | 保存 4 步脱敏响应 JSON、对应时间窗服务端日志与 CLI 断连输出。 |
| C6 | API 响应 + 日志 | ① 关闭态对照实例两个接口均返回 HTTP 400，且 `error.code === "plugin.remote_debug_disabled"`；② 网关鉴权 token 错误对照实例在 Gateway 返回 401 时，不会将其误包装为 404 `plugin.runtime.plugin_not_found` 或 `connection_gateway.session_not_found`，而是返回 `error.code === "common.operation_failed"`，且服务端 `Tool Run Error` 保留 `error` 级别日志。 | 保存对照实例的 HTTP 状态码、错误响应 JSON 及服务端日志片段。 |
| C7 | API + CLI + 日志 | `GET /api/tools?sources=<source>` 返回 HTTP 200 且 `data` 中不包含该 `moderation` 调试插件（不再因非工具类型抛出 HTTP 500）；`GET /api/plugins?sources=<source>` 返回 HTTP 200 且列出该 `moderation` 调试插件；`GET /api/moderation?pluginId=<modPluginId>&source=<source>` 返回 HTTP 200；查询不存在的调试插件 `GET /api/tool?pluginId=fgp-non-existent-<run>&source=<source>` 返回 HTTP 404 且 `error.code === "plugin.runtime.plugin_not_found"`，服务端 `Tool Detail Error` 记在 `warn` 级别（非 `error`）。 | 保存 4 次接口响应 JSON、CLI 连接状态及对应时间窗服务端日志。 |
