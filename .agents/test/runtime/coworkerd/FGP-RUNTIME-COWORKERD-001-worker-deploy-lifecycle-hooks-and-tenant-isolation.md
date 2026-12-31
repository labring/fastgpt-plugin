---
case_version: 1
id: "FGP-RUNTIME-COWORKERD-001"
title: "Coworkerd 严格模式下的插件打包部署、生命周期钩子、systemVar 脱敏与多租户分池隔离"
business: "runtime/coworkerd"
types: [api, cli, integration]
category: basic
scenario: success
priority: P0
status: ready
tags: [Coworkerd, Worker编译, TrialLoad, 生命周期钩子, startup, systemVar脱敏, 多租户隔离, 配置约束, 覆盖基础场景, 覆盖异常场景, 覆盖边界场景]
evidence: [response, cli, storage, metrics]
sources:
  - sdk/factory/src/lifecycle.type.ts
  - sdk/factory/src/tool-factory.ts
  - sdk/factory/src/tool-definition.ts
  - sdk/factory/src/runtime-shim.ts
  - sdk/factory/src/bundler.ts
  - apps/cli/src/commands/check.ts
  - apps/cli/src/commands/debug.ts
  - apps/cli/src/runtime/coworkerd-local-runner.ts
  - packages/domain/src/entities/plugin-coworkerd.entity.ts
  - packages/domain/src/value-objects/system-var.vo.ts
  - packages/infrastructure/src/plugin/utils/plugin-invoke.ts
  - packages/infrastructure/src/plugin/plugin.repo.ts
  - packages/infrastructure/src/plugin/plugin-runtime/drivers/coworkerd/coworkerd-runtime.driver.ts
  - packages/infrastructure/src/plugin/plugin-runtime/drivers/coworkerd/coworkerd-api.client.ts
  - packages/infrastructure/src/plugin/plugin-runtime/drivers/coworkerd/ingress-invoker.ts
  - packages/infrastructure/src/plugin/plugin-runtime/drivers/coworkerd/error-handler.ts
  - packages/infrastructure/src/plugin/plugin-runtime/drivers/coworkerd/worker-artifact.ts
  - apps/server/src/deps.ts
  - apps/server/src/routes/plugin.route.ts
  - apps/server/src/routes/tool.route.ts
  - apps/server/src/routes/runtime.route.ts
routes:
  - POST /api/plugin/upload
  - POST /api/plugin/confirm
  - POST /api/plugin/delete
  - POST /api/plugin/runtime-config/get
  - POST /api/plugin/runtime-config/set
  - POST /api/plugin/runtime-config/reset
  - POST /api/tool/runStream
  - GET /api/runtime/metrics
related:
  - FGP-PLUGIN-LIFECYCLE-001
  - FGP-EXECUTION-TOOL-001
  - FGP-RUNTIME-LOCAL-POOL-002
automation: []
baseline: "566a99e1640c89604fda60b4a7ad64b2f2d19bf7"
---

# Coworkerd 模式下的插件打包部署、生命周期钩子、systemVar 脱敏与多租户分池隔离

## 用例简介

在 `PLUGIN_RUNTIME_MODE=coworkerd` 模式下（与 `localPool` 严格互斥、无回退），插件在上传阶段编译为 Worker 产物并在确认阶段由 Coworkerd `v0.7.2` 集群执行 Trial Load 与租户级传播确认，执行期按 `source` 与 `teamId` 路由到隔离的 Coworkerd 租户并剥离控制面敏感字段。本例端到端验证 CLI 本地 `workerd` 校验与构建守卫、上传产物持久化与 `confirm` 原子发布、热 V8 Isolate 内 `startup()` 单次懒执行与只读 `ctx.appState` 跨子工具复用、`systemVar` 脱敏、按 `teamId` 映射独立租户与缺省 fail-closed 拒绝、静态拦截与 `startup()` 失败快返、运行时限额更新与跨租户拒绝，以及卸载时跨租户远端清理。

## 前置准备

- 环境与版本：本地或测试环境运行 `apps/server`（`BASE_URL`，默认 `http://127.0.0.1:3000`），配置 `PLUGIN_RUNTIME_MODE=coworkerd`、`COWORKERD_COMPATIBILITY_DATE=2026-11-29`、`COWORKERD_DEFAULT_CPU_MS=30000`、`COWORKERD_DEFAULT_MEMORY_MIB=128`，连接开发 MongoDB、Redis、私有 S3 文件存储与真实 Coworkerd `v0.7.2` 集群（`COWORKERD_API_SERVER_URL`、`COWORKERD_INGRESS_URL`、`COWORKERD_MANAGEMENT_TOKEN`）；本地具备 `@fastgpt-plugin/cli` 与 `workerd` 可执行文件（`WORKERD_BIN` 或可选依赖 `workerd`）。启动后先确认 `GET /api/runtime/metrics` 返回 `data.healthy === true` 且 `data.reachableNodes >= 1`。
- 身份与权限：所有 `/api/*` 请求携带 `Authorization: Bearer <AUTH_TOKEN>`；只读核查 Coworkerd 管理面（`GET /v1/tenants/{tenantId}/workers`、`GET /v1/status`）时通过环境变量注入 `COWORKERD_MANAGEMENT_TOKEN`，不在文档或证据中保存真实凭证。
- 测试数据：在独立临时目录 `$TMPDIR/fgp-cw-<run>` 准备 4 个带本轮唯一前缀 `fgp-cw-<run>-*` 的轻量工具插件源码，经 CLI `build` / `pack` 生成 `.pkg`：
  - `cw-lifecycle-toolset`（`defineToolSet`，含子工具 `inspect` 与 `echo`）：`startup()` 递增 Isolate 内存计数 `startupCount`、记录唯一 `bootId`（如 `crypto.randomUUID()`）并输出 `[fgp-cw-startup]` 标记，返回 `{ bootId, startupCount }`；`inspect` 通过 `ctx.streamResponse({ type: "answer", content: "chunk-1" })` 输出流片段后返回 `{ bootId: ctx.appState.bootId, startupCount: ctx.appState.startupCount, hasInvokeToken: "invokeToken" in ctx.systemVar, hasTeamId: "teamId" in ctx.systemVar, systemVar: ctx.systemVar }`；`echo` 返回 `{ bootId: ctx.appState.bootId, startupCount: ctx.appState.startupCount }`。
  - `cw-tenant-tool`（`defineTool` 单工具）：`startup()` 生成本 Isolate 唯一 `bootId` 与 `startupCount`；`handler` 返回 `{ bootId: ctx.appState.bootId, startupCount: ctx.appState.startupCount, hasInvokeToken: "invokeToken" in ctx.systemVar, hasTeamId: "teamId" in ctx.systemVar }`。
  - `cw-node-fs-tool`（`defineTool`）：导入 `node:fs`（属于宿主机逃逸类禁用内置模块），用于验证严格模式在 `upload` 阶段静态拒绝。
  - `cw-flaky-startup-tool`（`defineTool`）：模块内维护 `attempts` 计数，`startup()` 第 1 次抛出 `new Error("boom-cw-startup-<run>")`，第 2 次返回 `{ recovered: true, attempts }`；`handler` 返回 `ctx.appState`。
- 复位约定：各测试插件使用本轮唯一 `pluginId` 与隔离 `source`；`C1` 与 `C2` 各自独立安装验证；`C3` 独立验证拒绝与配置更新；`C4` 承接 `C1`、`C2` 产生的远端部署并执行全量卸载与 CLI 本地 `workerd` 调试。
- 验证能力：HTTP 状态码、JSON 响应与 SSE 流帧（`<JSON>\n\n`）、`GET /api/runtime/metrics`、Coworkerd 管理面只读查询（`GET <COWORKERD_API_SERVER_URL>/v1/tenants/{tenantId}` 与 `GET .../workers`）、私有存储对象只读检查（`<pluginId>/<version>/<etag>/worker/artifact.json`）、CLI 退出码与输出。
- 关联标识：记录本轮 `run`、各测试插件的 `pluginId`/`version`/`etag`、使用的 `source` 与 `teamId` 列表，以及预期映射的 Coworkerd 租户名（`system`、`team-team-a`、`team-team-b`、`team-fallback-<run>`、`teamx-<sha256("Team_C")前32位>`）。
- 清理方式：测试结束后对本轮所有已安装 `(pluginId, source)` 调用 `POST /api/plugin/delete`（`scope: "allVersions"`），对改过配置的插件调用 `POST /api/plugin/runtime-config/reset`，删除 `$TMPDIR/fgp-cw-<run>`；如为测试临时创建了额外 Coworkerd 租户，可按需通过管理面核查确认对应 Worker 已清空（注意 `v0.7.2` 已删除租户 ID 永久不可复用，无需删除共享 `system` 租户）。
- 阻塞项：若环境无真实 Coworkerd `v0.7.2` 管理面只读凭证，则远端 Worker 列表核对降级为通过服务端 API 与 `GET /api/runtime/metrics` 间接验证并注明受限项；若本机缺少 `workerd` 可执行文件，则 `C1` 中的 CLI `check --runtime coworkerd` 与 `C4` 中的 CLI `debug --runtime coworkerd` 标注阻塞。

## 测试步骤

| 子场景 | 类型与起始状态 | 输入与操作 |
| --- | --- | --- |
| C1 | 基础场景；`cw-lifecycle-toolset` 源码就绪，尚未打包与安装 | ① 在 `RUNTIME_MODE=dev` 环境变量下执行 `fastgpt-plugin build`、`fastgpt-plugin check --entry <dir> --output ./dist --runtime coworkerd` 与 `fastgpt-plugin pack`，检查输出中是否出现 `[fgp-cw-startup]`；② 将 `.pkg` 通过 `POST /api/plugin/upload` 上传至 `source: "system"`，检查私有存储是否生成 `<pluginId>/<version>/<etag>/worker/artifact.json`；③ 调用 `POST /api/plugin/confirm` 激活到 `source: "system"`；④ 依次调用两次 `POST /api/tool/runStream`（先 `childId: "inspect"`，后 `childId: "echo"`），请求体 `systemVar` 携带 `{ app: { id: "app-cw", name: "CW App" }, chat: { chatId: "chat-cw", uid: "u-cw", usageId: "chat-usage-1" }, invokeToken: "secret-cw-token", teamId: "team-sys", time: "<ISO 时间>", usageId: "top-usage-1" }`。 |
| C2 | 边界场景；`cw-tenant-tool` 已打包为 `.pkg` | ① 将 `cw-tenant-tool` 分别上传并 `confirm` 至 `source: "system"`、`source: "custom-cw-<run>"` 与 `source: "team:fallback-<run>"`；② 以 `source: "custom-cw-<run>"`、缺失 `systemVar.teamId` 调用一次 `POST /api/tool/runStream`，再以空白 `systemVar.teamId: "   "` 调用一次；③ 以 `source: "custom-cw-<run>"` 分别携带 `systemVar.teamId: "team-a"`（连续 2 次）、`"team-b"`（1 次）与 `"Team_C"`（1 次，含大写与下划线）调用 `POST /api/tool/runStream`；④ 以 `source: "team:fallback-<run>"` 且不传 `systemVar.teamId` 调用一次 `POST /api/tool/runStream`；⑤ 只读查询 Coworkerd 管理面对应租户的 Worker 列表。 |
| C3 | 异常与边界场景；严格模式运行中，`cw-node-fs-tool` 与 `cw-flaky-startup-tool` 已打包 | ① 上传 `cw-node-fs-tool` 至 `POST /api/plugin/upload`（`source: "system"`），核对返回结果；② 上传并 `confirm` `cw-flaky-startup-tool` 至 `source: "system"`，连续调用两次 `POST /api/tool/runStream` 并查询 `GET /api/runtime/metrics`；③ 对 `cw-tenant-tool` 先调用 `POST /api/plugin/runtime-config/get`，再调用 `POST /api/plugin/runtime-config/set` 将 `limits` 更新为 `{ cpuMs: 5000, memoryMiB: 256 }`（保持 `tenantId: "system"`）后再次调用 `POST /api/tool/runStream`；随后尝试调用 `POST /api/plugin/runtime-config/set` 修改 `tenantId` 为 `"other-tenant"`。 |
| C4 | 边界场景；承接 C1、C2、C3，多租户 Worker 已部署 | ① 对本轮安装的全部测试插件在各 `source` 下依次调用 `POST /api/plugin/delete`（`scope: "allVersions"`），随后只读查询 Coworkerd 管理面 `system`、`team-team-a`、`team-team-b`、`team-fallback-<run>` 与 `teamx-<sha256("Team_C")前32位>` 租户下的目标 Worker 是否均已移除；② 在本地对 `cw-lifecycle-toolset` 目录运行 `fastgpt-plugin debug <dir> --runtime coworkerd --run --tool inspect --input "{}" --system-var '{"invokeToken":"cli-secret","teamId":"cli-team"}'`。 |

## 预期结果

公共断言：所有经 Coworkerd 执行的插件收到的 `ctx.systemVar` 均不包含 `invokeToken` 与 `teamId`；所有业务异常与租户参数缺失错误均不导致 `GET /api/runtime/metrics` 出现断路器熔断；测试结束后所有本轮测试插件均已卸载且本地临时目录已清理。

| 子场景 | 验证方式 | 特有预期 | 证据获取方式 |
| --- | --- | --- | --- |
| C1 | CLI 输出 + 存储 + API 流响应 | ① `RUNTIME_MODE=dev` 下 `build`/`check --runtime coworkerd`/`pack` 均退出码 0 且输出不含 `[fgp-cw-startup]`，`check` 输出 `Coworkerd (workerd) 兼容性校验通过`；② `upload` 返回成功且私有存储存在 `worker/artifact.json`（格式 `fastgpt-worker-v1`）；③ `confirm` 返回 `confirmed` 包含该插件且 `failed` 为空；④ `inspect` 先输出 `type: "stream"`（`chunk-1`）再输出 `type: "response"`，其中 `hasInvokeToken === false`、`hasTeamId === false`、`systemVar.app.id === "app-cw"`、`systemVar.usageId === "top-usage-1"`；同热 Isolate 下 `inspect` 与 `echo` 返回相同的 `bootId` 且 `startupCount === 1`（若请求路由到不同 Coworkerd 节点则单节点内复用）。 | 保存 CLI 输出、S3 `worker/artifact.json` 存在性检查、`confirm` 响应与两次 SSE 帧 JSON。 |
| C2 | API 响应 + Coworkerd 管理面 | ① `custom-cw-<run>` 缺失或空白 `teamId` 的两次调用均返回 HTTP 400，`error.code === "plugin.runtime.tenant_required"` 且 `error.reason["zh-CN"] === "调用非系统插件时必须提供租户 teamId"`，不触达 Coworkerd 管理面；② `team-a`、`team-b`、`Team_C` 与 `team:fallback-<run>` 均返回 HTTP 200；③ Coworkerd 管理面在 `team-team-a`、`team-team-b`、`team-fallback-<run>` 与 `teamx-<sha256("Team_C")前32位>` 四个独立租户下分别存在各自物理 Worker（与 `system` 租户 Worker 物理隔离），且不同租户返回的 `bootId` 互不相同。 | 保存两次 HTTP 400 响应、各租户 SSE 响应 JSON 及 Coworkerd 管理面租户/Worker 查询结果。 |
| C3 | API 响应 + 监控指标 | ① 严格模式下 `cw-node-fs-tool` 在 `POST /api/plugin/upload` 即被拒绝（`failed` 含不支持 `node:fs` 的明确构建诊断，或整批返回 HTTP 400），不留下可 `confirm` 的 pending 产物；② `cw-flaky-startup-tool` 能够完成 `upload` 与 `confirm`（证明 `startup()` 不在 Trial Load 执行），第 1 次 `runStream` 立即返回 HTTP 400、`error.code === "plugin.invoke.failed"` 且消息包含 `boom-cw-startup-<run>`，`GET /api/runtime/metrics` 保持 `healthy === true`；第 2 次 `runStream` 在同一 Isolate 重试 `startup()` 成功并返回 `{ recovered: true, attempts: 2 }`（若路由至另一冷节点首次仍按相同规则失败）；③ `runtime-config/set` 更新 `limits` 返回 HTTP 200 且后续调用正常；尝试跨 `tenantId` 变更返回 HTTP 500 拒绝（消息提示需先卸载再显式迁移）。 | 保存上传失败响应、两次 `runStream` 响应、`/api/runtime/metrics` 快照与 `runtime-config` 响应。 |
| C4 | API 响应 + Coworkerd 管理面 + CLI 输出 | ① `POST /api/plugin/delete` 返回 HTTP 200，Coworkerd 管理面查询确认基础 `system` 租户及 `team-team-a`、`team-team-b`、`team-fallback-<run>`、`teamx-<sha256("Team_C")前32位>` 下该插件对应的物理 Worker 与版本均已删除；② CLI `debug --runtime coworkerd --run` 退出码为 0，输出包含 `Coworkerd (workerd) 本地 Trial Load 通过`、流式片段 `chunk-1` 及结果 `hasInvokeToken: false`、`hasTeamId: false`、`startupCount: 1`。 | 保存删除后 Coworkerd 管理面查询结果与 CLI `debug --runtime coworkerd` 完整输出。 |
