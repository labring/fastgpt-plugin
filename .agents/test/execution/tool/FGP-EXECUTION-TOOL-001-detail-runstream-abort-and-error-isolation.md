---
case_version: 1
id: "FGP-EXECUTION-TOOL-001"
title: "工具插件详情查询、版本回退、流式执行与取消中断"
business: "execution/tool"
types: [api, integration]
category: basic
scenario: success
priority: P0
status: ready
tags: [工具执行, 流式输出, 版本回退, 客户端取消, 错误隔离, 覆盖基础场景, 覆盖异常场景, 覆盖边界场景]
evidence: [response, log, metrics]
sources:
  - apps/server/src/routes/tool.route.ts
  - packages/interface-adapter/src/contracts/route/tool.contract.ts
  - packages/interface-adapter/src/contracts/dto/tool.dto.ts
  - packages/domain/src/value-objects/plugin-stream.vo.ts
  - packages/domain/src/value-objects/system-var.vo.ts
  - packages/usecase/src/tool/tool-detail.uc.ts
  - packages/usecase/src/tool/tool-list.uc.ts
  - packages/usecase/src/tool/tool-run.uc.ts
  - packages/infrastructure/src/plugin/tool.impl.ts
  - packages/infrastructure/src/hono/utils/response.ts
  - packages/infrastructure/src/hono/middleware/auth.ts
  - test/fixtures/tools/getTime/index.ts
  - test/fixtures/tools/delay/index.ts
  - test/fixtures/tool-suites/dbops/index.ts
routes:
  - GET /api/tools
  - GET /api/tool
  - POST /api/tool/runStream
  - GET /api/runtime/metrics
related:
  - FGP-PLUGIN-LIFECYCLE-001
automation: []
baseline: "9b54e614247e7d7a0d99330a7ac3779dd975dfa1"
---

# 工具插件详情查询、版本回退、流式执行与取消中断

## 用例简介

调用方通过服务端工具接口查询工具列表与详情（含最新版本判定、工具集子工具结构及缺失版本回退），并通过流式接口触发本地进程池中的真实工具执行。本例验证流式帧协议、工具业务错误与系统错误的日志分级隔离、客户端主动取消中断后运行时恢复能力，以及非工具插件的类型隔离。

## 前置准备

- 环境与版本：本地已启动 `apps/server`（`BASE_URL`，默认 `http://127.0.0.1:3000`）及其依赖的 MongoDB、文件存储与 `local-pool` 运行时；确认可读取服务端实时日志输出（用于核对 `Tool Returned Error` 与 `Tool Stream Consume Error` 分级，若日志不可读取则相关日志断言记录阻塞）。
- 身份与权限：请求携带 `Authorization: Bearer <AUTH_TOKEN>`；另在 `C4` 中构造无头/错误 token 对照验证鉴权拦截。
- 测试数据：在隔离的 `source`（`test-tool-<run>`）下按 `FGP-PLUGIN-LIFECYCLE-001` 流程预装并确认以下测试插件（使用本轮唯一 `pluginId` 前缀避免冲突）：
  - `getTime` 单工具两个版本：`0.1.1` 与 `0.2.0`（源自 `test/fixtures/tools/getTime`）；
  - `delay` 延迟工具：`1.0.0`（源自 `test/fixtures/tools/delay`，入参 `{ delay: number }`）；
  - `dbops` 工具集：`1.0.0`（源自 `test/fixtures/tool-suites/dbops`，用于校验 `isToolset` 与 `children`）；
  - 可选对照：一个已安装的 `moderation` 类型插件（用于 `C6` 类型隔离验证；如未安装可基于 `apps/cli/templates/moderation` 打包上传到本轮 `source`）。
- 复位约定：公共测试插件在测试前统一准备一次，各子场景均为无持久化破坏的只读查询或独立调用，相互独立。
- 验证能力：HTTP 状态码、JSON 响应、SSE 流帧（`POST /api/tool/runStream` 返回 `Content-Type: text/event-stream; charset=utf-8`，单帧格式为 `<JSON>\n\n`，其中 JSON 满足 `{ type: "response" | "stream" | "error", data: ... }`）、服务端日志输出及 `GET /api/runtime/metrics`。
- 关联标识：记录本轮 `run`、`source`、各测试插件 `pluginId` 及每次请求响应头 `x-request-id`（若存在）与调用时间窗。
- 清理方式：测试结束后通过 `POST /api/plugin/delete`（`scope: "allVersions"`）卸载本轮 `source` 下安装的全部测试插件并清理临时目录。
- 阻塞项：无。

## 测试步骤

| 子场景 | 类型与起始状态 | 输入与操作 |
| --- | --- | --- |
| C1 | 基础场景；公共基线（`getTime@0.1.1`、`getTime@0.2.0`、`delay@1.0.0`、`dbops` 均已 `active`） | 调用 `GET /api/tools?sources=<source>`；再依次调用 `GET /api/tool?pluginId=<getTimeId>&source=<source>&version=0.1.1`、`GET /api/tool?pluginId=<getTimeId>&source=<source>&version=0.2.0` 与 `GET /api/tool?pluginId=<dbopsId>&source=<source>`。 |
| C2 | 边界场景；公共基线 | 调用 `GET /api/tool?pluginId=<getTimeId>&source=<source>&version=9.9.9`（不传 `fallbackLatestVersion`）；再调用 `GET /api/tool?pluginId=<getTimeId>&source=<source>&version=9.9.9&fallbackLatestVersion=true`。 |
| C3 | 基础场景；公共基线 | 调用 `POST /api/tool/runStream`，请求体包含 `{ pluginId: "<getTimeId>", source: "<source>", version: "0.2.0", input: {}, systemVar: { app: { id: "app-test", name: "Test App" }, chat: { chatId: "chat-test", uid: "u-test" }, invokeToken: "test-token", time: "<ISO 时间>" } }`；完整读取响应流直至关闭，并对比调用前后 `GET /api/runtime/metrics`。 |
| C4 | 异常场景；公共基线 | 执行 3 个错误隔离变体：① 调用 `POST /api/tool/runStream` 执行 `delay` 并传入不存在的 `childId: "non-existent"`（触发插件侧返回 `type: "error"` 流帧），同时观察服务端日志；② 调用 `POST /api/tool/runStream` 请求不存在的 `pluginId: "fgp-missing-<run>"`；③ 不携带 `Authorization` 头调用 `GET /api/tools`。 |
| C5 | 边界场景；公共基线 | 调用 `POST /api/tool/runStream` 执行 `delay` 并传入 `{ delay: 5000 }`，建立流后约 300ms 由客户端主动 abort/关闭连接；记录客户端终止耗时并检查服务端日志；随后立即再次调用 `POST /api/tool/runStream` 执行 `delay`（`{ delay: 50 }`）验证后续调用不受影响。 |
| C6 | 边界场景；公共基线（另含已安装的 `moderation` 插件） | 使用 `moderation` 类型插件的 `pluginId` 与 `source` 调用 `GET /api/tool?pluginId=<moderationId>&source=<source>`。 |

## 预期结果

公共断言：所有带有效 `Bearer` token 的正常查询返回 HTTP 200 及 `{ data: ... }`；流式执行响应头包含 `Content-Type: text/event-stream` 与 `Cache-Control: no-cache, no-transform`；结束后本轮测试插件已清理。

| 子场景 | 验证方式 | 特有预期 | 证据获取方式 |
| --- | --- | --- | --- |
| C1 | API 响应 | `GET /api/tools?sources=<source>` 包含本轮所有已激活工具；`getTime@0.1.1` 详情返回 `isLatestVersion: false`、`isToolset: false`，`getTime@0.2.0` 返回 `isLatestVersion: true`；`delay` 详情的 `inputSchema.properties.delay.isToolParam === true`；`dbops` 详情返回 `isToolset: true` 且 `children` 非空。 | 保存 `/api/tools` 与三次 `/api/tool` 响应 JSON。 |
| C2 | API 响应 | 未开启回退时返回 HTTP 404 且响应体含 `{ error: { code, message, reason } }`；开启 `fallbackLatestVersion=true` 时返回 HTTP 200，`data.version === "0.2.0"` 且 `data.isLatestVersion === true`。 | 对比两次请求的 HTTP 状态码与响应 JSON。 |
| C3 | API 流响应 + 监控指标 | 返回 HTTP 200，流内解析出 `type === "response"` 帧，其 `data.time` 为非空有效时间字符串，无 `type === "error"` 帧，流正常 EOF；`GET /api/runtime/metrics` 中该插件的 `totalRequests` 较调用前递增。 | 保存原始 SSE 文本、解析后的帧数组以及调用前后 `/api/runtime/metrics` 快照。 |
| C4 | API 响应 + 日志 | ① 传入不存在的 `childId` 时返回 HTTP 200，流内收到 `type === "error"` 帧且 `data` 为插件错误文本（`No tool registered`）；服务端仅在 debug 级别记录 `Tool Returned Error`，不产生 `Tool Stream Error` 或 `Tool Stream Consume Error` 级别 error 日志；② 不存在插件返回 HTTP 400 且 `error.code === "plugin.runtime.plugin_not_found"`；③ 无鉴权头返回 HTTP 401。 | 保存 3 个变体的 HTTP 状态码、响应/流内容及同时间窗服务端日志片段。 |
| C5 | API 流响应 + 日志 + 监控指标 | 客户端主动中断后连接在远小于 5000ms（如 < 1500ms）内结束；服务端无 `Tool Stream Consume Error` 错误日志或未捕获异常；紧接着的 `{ delay: 50 }` 调用在预期时间内正常返回 HTTP 200 与 `type === "response"` 帧（运行时 pod 池健康未卡死）。 | 记录中断前后的客户端耗时、服务端对应时间窗日志以及二次调用的完整响应帧。 |
| C6 | API 响应 | 返回 HTTP 404，错误负载指示插件不是工具类型（底层对应 `plugin.runtime.plugin_not_found` / `Requested plugin is not a tool`），不会将审核插件按工具结构返回。 | 保存 HTTP 状态码与错误响应 JSON。 |
