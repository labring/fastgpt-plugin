---
case_version: 1
id: "FGP-RUNTIME-LOCAL-POOL-002"
title: "本地进程池生命周期钩子、systemVar 脱敏与多租户分池隔离"
business: "runtime/local-pool"
types: [api, cli, integration]
category: basic
scenario: success
priority: P0
status: ready
tags: [生命周期钩子, startup, shutdown, 多租户隔离, systemVar脱敏, 内容审核, 构建守卫, 覆盖基础场景, 覆盖异常场景, 覆盖边界场景]
evidence: [response, cli, log, metrics]
sources:
  - sdk/factory/src/plugin-factory.ts
  - sdk/factory/src/tool-factory.ts
  - sdk/factory/src/moderation-factory.ts
  - sdk/factory/src/index.ts
  - apps/cli/src/build/index.ts
  - apps/cli/src/commands/debug.ts
  - apps/cli/src/debug/runtime.ts
  - apps/cli/src/debug/session.ts
  - packages/domain/src/value-objects/system-var.vo.ts
  - packages/domain/src/value-objects/moderation.vo.ts
  - packages/infrastructure/src/plugin/utils/plugin-invoke.ts
  - packages/infrastructure/src/plugin/tool.impl.ts
  - packages/infrastructure/src/plugin/moderation.impl.ts
  - packages/infrastructure/src/plugin/plugin-runtime/drivers/local-pool/local-pool-runtime.driver.ts
  - packages/infrastructure/src/plugin/plugin-runtime/drivers/local-pool/pod/index.ts
  - packages/infrastructure/src/plugin/plugin-runtime/drivers/local-pool/service/index.ts
  - packages/infrastructure/src/plugin/plugin-runtime/drivers/local-pool/service/pod-fleet.ts
  - packages/infrastructure/src/env/index.ts
  - apps/server/src/routes/tool.route.ts
  - apps/server/src/routes/moderation.route.ts
  - apps/server/src/routes/plugin.route.ts
  - apps/server/src/routes/runtime.route.ts
routes:
  - POST /api/plugin/upload
  - POST /api/plugin/confirm
  - POST /api/plugin/delete
  - POST /api/plugin/runtime-config/set
  - POST /api/tool/runStream
  - POST /api/moderation/check
  - GET /api/runtime/metrics
related:
  - FGP-PLUGIN-LIFECYCLE-001
  - FGP-EXECUTION-TOOL-001
  - FGP-RUNTIME-LOCAL-POOL-001
automation: []
baseline: "af89f33543bc06a19ff11f8b35659ec4df9b0be3"
---

# 本地进程池生命周期钩子、systemVar 脱敏与多租户分池隔离

## 用例简介

在 `local-pool` 本地进程池运行时下，所有类型插件（`defineTool` / `defineToolSet` / `defineModeration`）均可声明 Pod 进程级的 `startup()` 与 `shutdown(appState)` 生命周期钩子。本例端到端验证 CLI 构建守卫（`RUNTIME_MODE=dev` 下不误触发 `startup()`）、Pod 启动前 `startup()` 单次执行与只读 `ctx.appState` 跨请求/子工具复用、进入子进程前 `systemVar` 控制面敏感字段（`invokeToken`、`teamId`）脱敏、按来源（`source`）分级的 `teamId` 物理分池与缺省 fail-closed 拒绝、内容审核插件生命周期兼容、`startup()` 失败快速上报与 3 次连续失败熔断、CLI `debug --run` 本地生命周期行为，以及租户空池自动回收与卸载时 `host.shutdown` 优雅清理。

## 前置准备

- 环境与版本：本地已启动 `apps/server`（`BASE_URL`，默认 `http://127.0.0.1:3000`）及其依赖的 MongoDB、Redis、文件存储与 `local-pool` 运行时；本地可执行 `@fastgpt-plugin/cli`（如 `pnpm --filter @fastgpt-plugin/cli ...`）；记录当前 `POOL_SERVICE_POD_STARTUP_TIMEOUT`（默认 `10000` ms）与 `POOL_SERVICE_IDLE_TIMEOUT`（默认 `60000` ms）环境变量配置；确认可读取服务端实时日志（Pod `stdout`/`stderr` 均由 `onPodLog` 按 `debug` 级别记录并带 `[plugin:<runtimeId>][pod:<podIdPrefix>]` 前缀，观测服务端 `shutdown` 标记需开启 `LOG_CONSOLE_LEVEL=debug`）。
- 身份与权限：所有 HTTP 接口请求均携带 `Authorization: Bearer <AUTH_TOKEN>`。
- 测试数据：在隔离临时目录 `$TMPDIR/fgp-lifecycle-<run>` 下准备 4 个带本轮唯一 `pluginId` 前缀（`fgp-lc-<run>-*`）的轻量插件源码，并经 CLI 打包为 `.pkg`：
  - `lifecycle-toolset`（`defineToolSet`，包含子工具 `inspect` 与 `echo`）：`startup()` 递增进程内计数 `startupCount`、向 `stderr` 输出 `[fgp-lc-startup]` 标记并返回 `{ pid: process.pid, token: "boot-<run>", startupCount }`；`shutdown(appState)` 通过 `console.error("[fgp-lc-shutdown] pid=" + appState.pid + " token=" + appState.token)` 输出清理标记；`inspect` 返回 `{ pid: ctx.appState.pid, token: ctx.appState.token, startupCount: ctx.appState.startupCount, hasInvokeToken: "invokeToken" in ctx.systemVar, hasTeamId: "teamId" in ctx.systemVar, systemVar: ctx.systemVar }`，`echo` 返回 `{ pid: ctx.appState.pid, token: ctx.appState.token }`。
  - `lifecycle-tool`（`defineTool` 单工具，逻辑与 `inspect` 一致并带相同 `startup` / `shutdown` 标记）：用于验证 `source: "system"`、非 `system` 自定义来源 `source: "custom-lc-<run>"` 与 `source: "team:fallback-<run>"` 下的分级分池。
  - `lifecycle-moderation`（`defineModeration`，`meta.provider: "lc-test"`）：`startup()` 返回 `{ blockedWords: ["forbidden-<run>"], pid: process.pid }`；`shutdown(appState)` 通过 `console.error("[fgp-lc-mod-shutdown] pid=" + appState.pid)` 输出清理标记；`handler` 基于 `ctx.appState.blockedWords` 判定命中时返回 `{ verdict: "block", hits: [{ label: "other", providerLabel: "custom", keywords: ["forbidden-<run>"] }] }`，否则返回 `{ verdict: "pass", hits: [] }`，且不读取 `ctx.systemVar.invokeToken`。
  - `failing-startup-tool`（`defineTool`）：`startup()` 立即抛出 `new Error("boom-startup-<run>")`，用于验证 `client.fail(reason: 'startup')` 快速失败与 3 次连续失败熔断。
- 复位约定：各测试插件使用本轮唯一 `pluginId` 与隔离 `source`；C6 涉及空闲等待与卸载删除，固定安排在最后执行，避免影响前置场景。
- 验证能力：HTTP 状态码、JSON 响应、SSE 流帧（`POST /api/tool/runStream` 单帧格式 `<JSON>\n\n`）、`GET /api/runtime/metrics`、CLI 退出码与标准输出/错误输出、服务端日志。
- 关联标识：记录本轮 `run`、4 个测试插件的 `pluginId`/`version`/`etag`、各 `source` 名称与每次调用的时间窗。
- 清理方式：测试结束后对本轮所有已安装 `(pluginId, source)` 调用 `POST /api/plugin/delete`（`scope: "allVersions"`），对调整过配置的插件调用 `POST /api/plugin/runtime-config/reset`，并删除 `$TMPDIR/fgp-lifecycle-<run>`。
- 阻塞项：若服务端日志不可读取，C6 中“卸载触发 `host.shutdown`”的服务端日志断言记录为阻塞，但 C5 变体 ② 的 CLI `debug --run` 仍可独立完成 `shutdown(appState)` 验收。

## 测试步骤

| 子场景 | 类型与起始状态 | 输入与操作 |
| --- | --- | --- |
| C1 | 基础场景；已备妥 `lifecycle-toolset` 源码，尚未打包与上传 | ① 在 `RUNTIME_MODE=dev` 环境变量下对 `lifecycle-toolset` 执行 CLI `build` / `pack`，检查打包输出是否包含 `[fgp-lc-startup]`；② 将生成的 `.pkg` 通过 `POST /api/plugin/upload` 与 `POST /api/plugin/confirm` 安装到 `source: "system"`；③ 依次调用两次 `POST /api/tool/runStream`（先 `childId: "inspect"`，后 `childId: "echo"`），请求体 `systemVar` 携带 `{ app: { id: "app-lc", name: "LC App" }, chat: { chatId: "chat-lc", uid: "u-lc", usageId: "chat-usage-1" }, invokeToken: "secret-invoke-token", teamId: "team-sys", time: "<ISO 时间>", usageId: "top-usage-1" }`；④ 查询 `GET /api/runtime/metrics`。 |
| C2 | 边界场景；已备妥 `lifecycle-tool` 打包产物 | ① 将 `lifecycle-tool` 分别上传并 `confirm` 至 `source: "system"`、`source: "custom-lc-<run>"` 与 `source: "team:fallback-<run>"`；② 以 `source: "custom-lc-<run>"`、`systemVar.teamId: "team-a"` 连续调用 `POST /api/tool/runStream` 两次；③ 以 `source: "custom-lc-<run>"`、`systemVar.teamId: "team-b"` 调用一次；④ 以 `source: "team:fallback-<run>"` 且 `systemVar` 不传 `teamId` 调用一次；⑤ 查询 `GET /api/runtime/metrics`；⑥ 调用 `POST /api/plugin/runtime-config/set` 为 `lifecycle-tool` 设置 `{ minPods: 1, maxPods: 3, podTimeout: 60000, maxConcurrentRequestsPerPod: 4 }`，再次查询 `GET /api/runtime/metrics`。 |
| C3 | 异常场景；`lifecycle-tool` 与 `lifecycle-moderation` 已激活于 `source: "custom-lc-<run>"`（非 `system` 且非 `team:*`） | ① 记录当前 `GET /api/runtime/metrics` 快照；② 调用 `POST /api/tool/runStream` 执行 `lifecycle-tool`（`source: "custom-lc-<run>"`），请求体 `systemVar` 不传 `teamId`（或传空字符串 `""`）；③ 调用 `POST /api/moderation/check` 执行 `lifecycle-moderation`（`source: "custom-lc-<run>"`），请求体 `systemVar` 不传 `teamId`、`input: { content: "hello" }`；④ 再次查询 `GET /api/runtime/metrics`。 |
| C4 | 基础场景；已备妥 `lifecycle-moderation` 打包产物 | ① 将 `lifecycle-moderation` 上传并 `confirm` 至 `source: "system"`；② 调用两次 `POST /api/moderation/check`：第一次 `input: { content: "contains forbidden-<run>" }`，第二次 `input: { content: "safe text" }`；两次请求体 `systemVar` 均携带 `invokeToken: "secret-mod-token"` 与 `teamId: "team-mod"`。 |
| C5 | 异常场景；已备妥 `failing-startup-tool` 与 `lifecycle-tool` 源码与打包产物 | ① 服务端熔断变体：将 `failing-startup-tool` 上传并 `confirm` 至 `source: "system"`，连续 3~4 次调用 `POST /api/tool/runStream`，记录每次耗时、HTTP 状态码与错误体；② CLI 本地调试变体：对 `failing-startup-tool` 目录运行 `fastgpt-plugin debug <dir> --run --input "{}"`；再对 `lifecycle-tool` 目录运行 `fastgpt-plugin debug <dir> --run --input "{}"`，记录退出码与标准输出/错误输出。 |
| C6 | 边界场景；C1~C5 已完成，`team-a` / `team-b` 租户池均已创建且无活跃请求 | ① 停止对 `custom-lc-<run>`（`team-a` / `team-b`）的所有请求，每 5s 轮询一次 `GET /api/runtime/metrics`（最长等待 `POOL_SERVICE_IDLE_TIMEOUT + 15s`），确认租户池被回收后再以 `team-a` 发起一次 `POST /api/tool/runStream`；② 对本轮安装的 4 个插件在各 `source` 下依次调用 `POST /api/plugin/delete`（`scope: "allVersions"`），随后检查 `GET /api/runtime/metrics` 与对应时间窗内的服务端日志。 |

## 预期结果

公共断言：所有合法 HTTP 请求返回契约约定的状态码与 JSON/SSE 结构；经 `local-pool` 派发给插件的 `ctx.systemVar` 绝不包含 `invokeToken` 与 `teamId`；测试结束所有临时插件已卸载、运行时配置已复位且临时目录已清理。

| 子场景 | 验证方式 | 特有预期 | 证据获取方式 |
| --- | --- | --- | --- |
| C1 | CLI 输出 + API 流响应 + 监控指标 | ① `RUNTIME_MODE=dev` 下 CLI `build` / `pack` 正常完成且输出中无 `[fgp-lc-startup]`（构建守卫阻断运行时初始化）；② `inspect` 与 `echo` 两次流响应均返回 HTTP 200 与 `type === "response"` 帧，返回相同 `pid`、`token === "boot-<run>"` 且 `startupCount === 1`；③ `inspect` 返回 `hasInvokeToken === false`、`hasTeamId === false`，同时保留 `systemVar.app.id === "app-lc"`、`systemVar.usageId === "top-usage-1"` 与 `systemVar.chat.usageId === "chat-usage-1"`；④ `/api/runtime/metrics` 的 `services` 中存在基础共享池 `localPool@<toolsetId>@<version>@<etag>`（无 `@team` 后缀）。 | 保存 CLI 打包输出、两次 SSE 响应帧 JSON 及 `/api/runtime/metrics` 快照。 |
| C2 | API 流响应 + 监控指标 | ① `team-a` 两次调用返回相同 `pid_A` 且 `startupCount === 1`；② `team-b` 返回 `pid_B !== pid_A`（物理进程隔离）；③ `source: "team:fallback-<run>"` 未传 `systemVar.teamId` 仍执行成功，按 `source` 前缀自动归入 `fallback-<run>` 租户池；④ `/api/runtime/metrics` 中存在三个独立租户池 `localPool@<toolId>@<version>@<etag>@team-a`、`...@team-b`、`...@fallback-<run>`，且 `minPods === 0`；⑤ `runtime-config/set` 后基础池更新为 `minPods === 1, maxPods === 3`，各租户池保持 `minPods === 0` 并同步继承 `maxPods === 3`。 | 保存各次调用响应（含 `pid`）及配置更新前后的 `/api/runtime/metrics` 快照。 |
| C3 | API 响应 + 监控指标 | ① tool 与 moderation 两次调用均返回 HTTP 400；② 响应体 `error.code === "plugin.runtime.tenant_required"` 且 `error.reason["zh-CN"] === "调用非系统插件时必须提供租户 teamId"`；③ 调用前后 `/api/runtime/metrics` 的 `services` 键集合未新增异常租户池。 | 保存两次 HTTP 400 响应 JSON 与调用前后 `/api/runtime/metrics` 快照。 |
| C4 | API 响应 | 两次 `POST /api/moderation/check` 均返回 HTTP 200（`invokeToken` 剥离后仍通过 `ModerationCheckPayloadSchema` 校验）；首次 `data.verdict === "block"`、`data.keywords` 包含 `"forbidden-<run>"`、`data.provider === "lc-test"`；第二次 `data.verdict === "pass"` 且 `data.hits` 为空数组。 | 保存两次 `/api/moderation/check` 响应 JSON。 |
| C5 | API 响应 + CLI 输出 | ① 服务端变体中单次失败响应耗时远小于 `POOL_SERVICE_POD_STARTUP_TIMEOUT`（如 `< 3000ms`），返回 HTTP 400 且 `error.code === "plugin.invoke.failed"`，第 3 次起触发熔断，错误信息包含 `Pod startup failed 3 times consecutively; pod creation has been disabled`；② CLI 变体中 `failing-startup-tool` 立即非 0 退出并输出 `boom-startup-<run>`，`lifecycle-tool` 返回正常执行结果并在退出前输出 `[fgp-lc-shutdown]` 清理标记。 | 保存服务端各次失败耗时与响应 JSON，以及两次 CLI `debug --run` 退出码和完整输出。 |
| C6 | 监控指标 + API 流响应 + 日志 | ① 空闲超过 `POOL_SERVICE_IDLE_TIMEOUT` 后，`team-a` / `team-b` 对应的 `localPool@...@<teamId>` 条目从 `/api/runtime/metrics` 的 `services` 中自动移除；随后再次以 `team-a` 调用可透明重建并正常返回（新 `pid`）；② `POST /api/plugin/delete` 完成后，基础池及其关联的所有 `@<teamId>` 租户池均从 `/api/runtime/metrics` 消失；③ 对应时间窗服务端日志记录到 `[fgp-lc-shutdown]` 与 `[fgp-lc-mod-shutdown]`（证明 `SIGTERM` 前已触发 `host.shutdown` 优雅清理）。 | 保存轮询与删除后的 `/api/runtime/metrics` 快照、重建调用响应以及对应时间窗服务端日志片段。 |
