---
case_version: 1
id: "FGP-RUNTIME-LOCAL-POOL-001"
title: "本地进程池 Pod stderr 日志降级与滑动窗口错误率健康检查"
business: "runtime/local-pool"
types: [api, cli, integration]
category: abnormal
scenario: special
priority: P1
status: ready
tags: [本地进程池, Pod日志降级, 滑动窗口, 健康检查, 错误率恢复, 覆盖基础场景, 覆盖异常场景, 覆盖边界场景]
evidence: [response, log, metrics]
sources:
  - packages/infrastructure/src/plugin/plugin-runtime/drivers/local-pool/local-pool-runtime.driver.ts
  - packages/infrastructure/src/plugin/plugin-runtime/drivers/local-pool/service/index.ts
  - packages/infrastructure/src/plugin/plugin-runtime/drivers/local-pool/service/pod-fleet.ts
  - packages/infrastructure/src/plugin/plugin-runtime/drivers/local-pool/service/stats.ts
  - packages/infrastructure/src/plugin/plugin-runtime/drivers/local-pool/types.ts
  - packages/infrastructure/src/plugin/plugin-runtime/drivers/local-pool/pod/index.ts
  - apps/server/src/routes/tool.route.ts
  - apps/server/src/routes/runtime.route.ts
routes:
  - POST /api/plugin/upload
  - POST /api/plugin/confirm
  - POST /api/plugin/delete
  - POST /api/tool/runStream
  - GET /api/runtime/metrics
related:
  - FGP-EXECUTION-TOOL-001
  - FGP-PLUGIN-LIFECYCLE-001
automation: []
baseline: "3250726c91c968cba1f0c447c58984d575506a6c"
---

# 本地进程池 Pod stderr 日志降级与滑动窗口错误率健康检查

## 用例简介

插件在 `local-pool` 子进程中运行时，第三方驱动或插件自身的 `stderr` 输出不应被宿主机误报为系统 `error`，同时定时健康检查必须基于近期有效调用样本判定异常并在状态跃迁时收敛告警。本例验证 Pod `stderr` 日志降级为 `debug`（同时保留真实进程崩溃的 `error` 日志）、`request_aborted` 不计入失败样本、低于 10 个样本不误报、达到阈值后去重告警与恢复日志，以及 200 样本滑动窗口淘汰历史失败的完整行为。

## 前置准备

- 环境与版本：本地启动 `apps/server`（`BASE_URL`，默认 `http://127.0.0.1:3000`），运行时模式为 `PLUGIN_RUNTIME_MODE=localPool`，连接开发 MongoDB、Redis 与文件存储；为缩短健康检查验证耗时，建议启动测试服务时设置 `POOL_HEALTH_CHECK_INTERVAL=2000`（默认 `30000` ms，使用默认值时需将后续“等待健康检查周期”延长至对应倍数）。验证 `C1` 的 `debug` 级别 `stderr` 结构化字段时需开启 `LOG_CONSOLE_LEVEL=debug`（并可对照默认 `LOG_CONSOLE_LEVEL=info` 确认生产默认级别不输出 `stderr` 日志）。记录实际配置值与源码提交。
- 身份与权限：所有 `/api/*` 请求携带 `Authorization: Bearer <AUTH_TOKEN>`，凭证通过环境变量注入，不写入仓库或证据。
- 测试数据：基于 `test/fixtures/tools/getTime` 在本轮独立临时目录构造一个可控行为测试工具插件（唯一 `pluginId: "fgp-test-pool-health-<run>"`、`version: "1.0.0"`、`source: "test-pool-<run>"`），入参支持 `{ mode: "ok" | "stderr" | "crash" | "delay", delayMs?: number }`：
  - `ok`：立即返回 `{ ok: true }`；
  - `stderr`：调用 `console.error("fgp-stderr-probe-<run>")` 后返回 `{ ok: true }`；
  - `crash`：在执行期间调用 `process.exit(1)` 触发真实子进程崩溃退出；
  - `delay`：等待 `delayMs`（默认 `5000` ms）后返回 `{ ok: true }`。
  通过 CLI `pack` 打包，并按 `POST /api/plugin/upload` + `POST /api/plugin/confirm` 安装激活到本轮 `source`，记录服务端生成的运行时键 `localPool@<pluginId>@1.0.0@<etag>`。
- 复位约定：公共测试插件安装一次；`C1` 与 `C2` 独立验证不产生失败样本；`C3 -> C4 -> C5` 围绕同一插件顺序演进滑动窗口样本数与健康状态（若单独执行 `C3`、`C4` 或 `C5`，需先重新上传新 `etag` 或使用全新 `pluginId` 以确保 `recentSampleCount` 从 `0` 起步）。
- 验证能力：HTTP/SSE 响应、`GET /api/runtime/metrics` 返回的 `data.services["localPool@<pluginId>@1.0.0@<etag>"]`（含 `errorRate`、`recentSampleCount`、`totalRequests`、`crashCount`）以及 `apps/server` 实时日志输出。
- 关联标识：记录本轮 `run`、`pluginId`、`source`、`etag`、运行时键 `localPool@<pluginId>@1.0.0@<etag>` 及各阶段时间窗。
- 清理方式：测试结束后调用 `POST /api/plugin/delete`（`{ pluginId, source, scope: "allVersions" }`）卸载并注销本轮测试插件，删除本地临时源码与 `.pkg` 目录，确认 `GET /api/runtime/metrics` 中该运行时键已移除。
- 阻塞项：无（若当前环境无法调整 `POOL_HEALTH_CHECK_INTERVAL` 且无法等待默认 30s 周期，或无法读取服务端控制台日志，则对应健康检查日志子断言记录阻塞）。

## 测试步骤

| 子场景 | 类型与起始状态 | 输入与操作 |
| --- | --- | --- |
| C1 | 基础场景；测试插件已激活（`recentSampleCount === 0`） | 调用 `POST /api/tool/runStream` 传入 `{ mode: "stderr" }`，检查响应与服务端日志；再调用一次 `{ mode: "crash" }` 作为对照（或观察 `C3` 首次 `crash`），核对真实子进程崩溃日志级别。 |
| C2 | 边界场景；新激活的测试插件（或记录当前 `errorRate` 与 `recentSampleCount` 基线） | 连续发起 3 次 `POST /api/tool/runStream` 传入 `{ mode: "delay", delayMs: 5000 }`，每次建立流约 200ms 后由客户端主动 abort 中断；全部中断结束后查询 `GET /api/runtime/metrics` 并等待 1 个 `POOL_HEALTH_CHECK_INTERVAL` 周期。 |
| C3 | 边界场景；重新准备 `recentSampleCount === 0` 的干净基线（或扣除已有成功样本，确保失败数 `< 10` 且无前置成功样本） | 连续调用 3 次 `POST /api/tool/runStream` 传入 `{ mode: "crash" }`；查询 `GET /api/runtime/metrics`，并持续等待至少 2 个 `POOL_HEALTH_CHECK_INTERVAL` 周期（轮询日志，最长等待 `3 * POOL_HEALTH_CHECK_INTERVAL`）。 |
| C4 | 异常场景；承接 C3（当前已有 3 次失败样本，`recentSampleCount === 3`） | 再连续调用 7 次 `{ mode: "crash" }` 使近期失败样本达到 `10`；查询 `GET /api/runtime/metrics` 并等待至少 2 个 `POOL_HEALTH_CHECK_INTERVAL` 周期观察告警去重；随后连续调用 10 次 `{ mode: "ok" }` 将 `errorRate` 降至 `0.5`，查询 `GET /api/runtime/metrics` 并再等待至少 2 个 `POOL_HEALTH_CHECK_INTERVAL` 周期观察恢复日志。 |
| C5 | 边界场景；插件处于有历史失败样本状态（如承接 C4 已有 10 次失败，或先制造 10 次失败进入不健康态） | 连续调用 200 次 `POST /api/tool/runStream` 传入 `{ mode: "ok" }`（可小并发如 4 并发执行）；完成后查询 `GET /api/runtime/metrics`，并等待 1 个 `POOL_HEALTH_CHECK_INTERVAL` 周期检查健康状态。 |

## 预期结果

公共断言：所有阶段仅操作本轮隔离 `pluginId` 与 `source`，不影响同实例其他插件的指标或 Pod 池；结束后插件已卸载，`/api/runtime/metrics` 无本轮残留服务条目。

| 子场景 | 验证方式 | 特有预期 | 证据获取方式 |
| --- | --- | --- | --- |
| C1 | API 流响应 + 日志 | `{ mode: "stderr" }` 返回 HTTP 200 与 `type === "response"` 帧；服务端不因 `fgp-stderr-probe-<run>` 输出任何 `error` 级别日志；在 `LOG_CONSOLE_LEVEL=debug` 下可检索到该标记以 `debug` 级别输出，消息带 `[plugin:localPool@<pluginId>@1.0.0@<etag>][pod:<8位podId>]` 前缀且结构化属性含 `{ pluginId, podId, stream: "stderr" }`；对照 `{ mode: "crash" }` 时服务端仍输出 `error` 级别 `Plugin request failed` / `Tool Stream Consume Error` 日志。 | 保存流响应、默认 `info` 与 `debug` 日志片段对照。 |
| C2 | API 流响应 + 监控指标 + 日志 | 3 次主动取消后，`GET /api/runtime/metrics` 中 `totalRequests` 较基线递增 3，但 `recentSampleCount` 与 `errorRate` 不因 `request_aborted` 增加（保持原值，干净基线下仍为 `0` / `0`）；健康检查周期内不输出 `Plugin unhealthy: error rate too high`。 | 对比取消前后 `/api/runtime/metrics` 快照与对应时间窗服务端日志。 |
| C3 | API + 监控指标 + 日志 | 3 次崩溃失败后，`GET /api/runtime/metrics` 中该服务显示 `recentSampleCount === 3`、`errorRate === 1`、`crashCount >= 3`；因 `recentSampleCount < 10`，连续等待至少 2 个健康检查周期期间服务端**不输出** `Plugin unhealthy: error rate too high` 告警。 | 保存 `/api/runtime/metrics` 快照及跨越 2 个健康检查周期的完整服务端日志。 |
| C4 | API + 监控指标 + 日志 | 补齐至 10 次失败后，`GET /api/runtime/metrics` 显示 `recentSampleCount === 10`、`errorRate === 1`；在连续 2 个健康检查周期内服务端仅输出 **1 次** `warn` 级别 `Plugin unhealthy: error rate too high`（带 `pluginId`、`errorRate: 1`、`sampleCount: 10`），不按周期重复刷屏；补发 10 次 `{ mode: "ok" }` 后，`GET /api/runtime/metrics` 显示 `recentSampleCount === 20`、`errorRate === 0.5`（`<= 0.5`），服务端在随后的 2 个健康检查周期内仅输出 **1 次** `info` 级别 `Plugin recovered: error rate normal`（带 `pluginId`、`errorRate: 0.5`、`sampleCount: 20`）。 | 保存告警前/后及恢复前/后的 `/api/runtime/metrics` 快照，以及带时间戳的连续健康检查日志片段。 |
| C5 | API + 监控指标 + 日志 | 连续 200 次 `{ mode: "ok" }` 完成后，`GET /api/runtime/metrics` 显示 `recentSampleCount === 200` 且 `errorRate === 0`（早期失败样本已被 200 条滑动窗口上限淘汰），而 `totalRequests` 仍为包含历史失败在内的全生命周期累计值（`>= 210`）；若此前处于不健康态，健康检查在下一个周期记录一次 `Plugin recovered: error rate normal`（`errorRate: 0`、`sampleCount: 200`）。 | 保存 200 次调用前后的 `/api/runtime/metrics` 快照及健康检查恢复日志。 |
