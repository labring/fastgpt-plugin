---
case_version: 1
id: "FGP-PLUGIN-LIFECYCLE-002"
title: "插件服务版本号暴露、CLI 兼容范围校验与安装启动兼容性拦截"
business: "plugin/lifecycle"
types: [api, cli, integration]
category: boundary
scenario: special
priority: P1
status: ready
tags: [版本兼容, engines, SemVer, 生命周期, CLI构建校验, 启动容错, 覆盖基础场景, 覆盖异常场景, 覆盖边界场景]
evidence: [response, cli, database, log, metrics]
sources:
  - apps/server/package.json
  - apps/server/main.ts
  - apps/server/src/deps.ts
  - apps/server/src/init.ts
  - apps/server/src/version.ts
  - apps/server/src/routes/plugin-service-feature.route.ts
  - apps/server/src/routes/plugin.route.ts
  - packages/domain/src/ports/plugin/plugin-repo.port.ts
  - packages/domain/src/value-objects/plugin/plugin-engines.vo.ts
  - packages/infrastructure/src/plugin/plugin.repo.ts
  - packages/infrastructure/src/plugin/tool.impl.ts
  - packages/infrastructure/src/plugin/moderation.impl.ts
  - packages/infrastructure/src/plugin/utils/pkg-parser.ts
  - packages/infrastructure/src/plugin/utils/plugin-invoke.ts
  - packages/usecase/src/plugin/plugin-engine-compatibility.ts
  - packages/usecase/src/plugin/plugin-upload.uc.ts
  - packages/usecase/src/plugin/plugin-install.uc.ts
  - packages/usecase/src/plugin/plugin-confirm.uc.ts
  - packages/usecase/src/plugin/plugin-register-active.uc.ts
  - packages/interface-adapter/src/contracts/route/plugin-service-feature.contract.ts
  - packages/interface-adapter/src/contracts/route/plugin.contract.ts
  - packages/interface-adapter/src/contracts/dto/plugin-service-feature.dto.ts
  - packages/interface-adapter/src/contracts/dto/plugin.dto.ts
  - packages/infrastructure/src/storage/mongo/models/plugin.model.ts
  - apps/cli/src/build/index.ts
  - apps/cli/src/check/index.ts
  - apps/cli/src/commands/build.ts
  - apps/cli/src/commands/check.ts
  - apps/cli/src/commands/pack.ts
  - sdk/factory/src/index.ts
routes:
  - GET /api/plugin/features
  - POST /api/plugin/upload
  - POST /api/plugin/confirm
  - POST /api/plugin/install
  - POST /api/plugin/delete
  - POST /api/plugin/restore
  - GET /api/plugins
  - POST /api/tool/runStream
  - POST /api/moderation/check
  - GET /api/runtime/metrics
related:
  - FGP-PLUGIN-LIFECYCLE-001
  - FGP-EXECUTION-TOOL-001
automation: []
baseline: "6603cc5ca7239a70f11840d1b43a2688d48a3c58"
---

# 插件服务版本号暴露、CLI 兼容范围校验与安装启动兼容性拦截

## 用例简介

插件开发者通过 CLI 构建、检查并打包声明了 `engines.pluginServer` 的插件包，`apps/server` 对外暴露规范化服务版本号并在上传、URL 安装、确认激活、软删恢复、服务启动注册以及运行时调用六个环节统一执行 SemVer 兼容性校验。本例验证 CLI 对非法范围的拦截与默认范围回填、服务端版本解析与回退、不兼容插件的强拒绝且不污染数据库/本地文件状态、降级重启时启动期容错跳过不兼容插件且运行时调用返回明示版本错误，以及预发布服务版本的兼容边界规则。

## 前置准备

- 环境与版本：本地可启动 `apps/server`（默认 `BASE_URL=http://127.0.0.1:3000`），连接本地开发 MongoDB、Redis 与文件存储（`local-pool` 运行时）；本地已构建 `@fastgpt-plugin/sdk-factory` 与 `@fastgpt-plugin/cli`。本例需支持以不同 `PLUGIN_SERVER_VERSION` 环境变量启动或重启 `apps/server`（若共享开发实例不允许重启切换版本，C4/C5/C6 须在独立端口启动对照 `apps/server` 实例，指向同一测试库或隔离集合前先确认环境允许）。记录服务源码实际 commit。
- 身份与权限：所有 `/api/*` 请求携带 `Authorization: Bearer <AUTH_TOKEN>`（对应 `serverEnv.AUTH_TOKEN`），凭证仅通过环境变量注入，不写入仓库或证据。
- 测试数据：基于 `test/fixtures/tools/getTime` 复制到本轮独立临时目录（`$TMPDIR/fgp-compat-<run>`），使用独立 `source`（`test-compat-<run>`）与唯一 `pluginId` 前缀准备以下插件源码与 `.pkg`：
  - `P_legacy`（`fgp-compat-legacy-<run>@1.0.0`）：不声明 `engines` 字段（模拟存量全兼容插件）；
  - `P_compat`（`fgp-compat-ok-<run>@1.0.0`）：声明 `engines: { pluginServer: ">=1.3.0" }`；
  - `P_high`（`fgp-compat-high-<run>@1.0.0`）：声明 `engines: { pluginServer: ">=1.5.0" }`；
  - `P_mod_high`（`fgp-compat-mod-high-<run>@1.0.0`）：最小内容审核插件（`type: "moderation"`），声明 `engines: { pluginServer: ">=1.5.0" }`，用于验证降级后 `POST /api/moderation/check` 运行态显式版本报错；
  - `P_incompat`（`fgp-compat-too-high-<run>@1.0.0`）：声明 `engines: { pluginServer: ">=99.0.0" }`；
  - `P_invalid_range`（源码目录与篡改后 `.pkg`，不入库）：声明 `engines: { pluginServer: "not-a-semver" }`（另可对照空白字符串）；
  - `P_prerelease_core`（`fgp-compat-pre-core-<run>@1.0.0`）：声明 `engines: { pluginServer: ">=1.4.0" }`（另可对照 `^1.4.0` / `~1.4.0` / `1.4.x`）；
  - `P_prerelease_strict`（`fgp-compat-pre-strict-<run>@1.0.0`）：声明 `engines: { pluginServer: ">=1.4.0-beta.2" }`；
  - 可选默认范围回填夹具：在临时目录准备一份本地 `node_modules/@fastgpt-plugin/sdk-factory` 桩包导出 `DEFAULT_PLUGIN_SERVER_ENGINE_RANGE = ">=1.4.0"`，用于验证 CLI 未声明 `engines` 时自动回填与显式声明覆盖（当前仓库 `sdk/factory` 默认值为 `undefined`，按需提升）。
  - 为 `POST /api/plugin/install` 启动一个仅绑定本机的临时静态 HTTP 文件服务器提供上述 `.pkg` 下载 URL（避免外网依赖）。
- 复位约定：`C1` 完成 CLI 校验、打包与服务版本暴露检查（基线 `D0`：`PLUGIN_SERVER_VERSION=1.3.2`，库中无本轮 `source` 记录）；`C2`、`C3` 独立运行于 `1.3.2` 实例；`C4`、`C5` 需在 `PLUGIN_SERVER_VERSION=1.5.0` 下准备状态再切换到 `PLUGIN_SERVER_VERSION=1.3.2` 验证；`C6` 在 `PLUGIN_SERVER_VERSION=1.4.0-beta.1` 对照实例验证。
- 验证能力：CLI 进程退出码与 stdout/stderr、HTTP JSON 响应、MongoDB 只读查询（`system_plugins`、`plugin_installations`，严格按本轮 `pluginId` / `source` 过滤）、服务端实时日志输出及 `GET /api/runtime/metrics`。
- 关联标识：记录本轮 `run`、`source`、各测试插件 `{ pluginId, version, etag }` 三元组、使用的 `PLUGIN_SERVER_VERSION` 值及日志时间窗。
- 清理方式：测试结束后调用 `POST /api/plugin/delete`（`scope: "allVersions"`）卸载本轮 `source` 下全部测试插件，关闭本轮临时 HTTP 静态服务与对照 `apps/server` 实例，删除临时目录 `$TMPDIR/fgp-compat-<run>`；不清空共享开发库，也不改动其他 `source` 记录。
- 阻塞项：无（若当前环境无法重启或另启不同 `PLUGIN_SERVER_VERSION` 的 `apps/server` 实例，执行报告中将 `C4`/`C5`/`C6` 标注为环境受限阻塞并说明缺少多版本对照实例）。

## 测试步骤

| 子场景 | 类型与起始状态 | 输入与操作 |
| --- | --- | --- |
| C1 | 基础+异常；基线 `D0`，无本轮数据库记录 | 1. 分别对 `P_legacy`、`P_compat`、`P_high`、`P_incompat`、`P_prerelease_core`、`P_prerelease_strict` 执行 CLI `build --entry <dir> --output ./dist`、`check --entry <dir> --output ./dist` 与 `pack --entry <dir> --output <out>`；检查 `P_legacy` 与 `P_compat` 的 `dist/manifest.json` 中 `engines` 字段。<br>2. 对 `P_invalid_range` 执行 `build`（以及手工将合法 `dist/manifest.json` 改为非法 `engines.pluginServer` 后执行 `check`）。<br>3. 使用带 `DEFAULT_PLUGIN_SERVER_ENGINE_RANGE = ">=1.4.0"` 桩包的临时夹具，分别对「未声明 `engines`」与「显式声明 `engines.pluginServer: ">=1.5.0 <2.0.0"`」执行 `build` 并查看 `dist/manifest.json`。<br>4. 依次以：① 未设 `PLUGIN_SERVER_VERSION`、② `PLUGIN_SERVER_VERSION=v1.3.2`、③ `PLUGIN_SERVER_VERSION=not-a-semver` 启动 `apps/server`，调用 `GET /api/plugin/features` 并查看启动日志。 |
| C2 | 基础；`PLUGIN_SERVER_VERSION=1.3.2` 实例，库中无本轮 `source` 激活记录 | 1. 通过 `POST /api/plugin/upload`（`source=<source>`）上传 `P_legacy.pkg`，再调 `POST /api/plugin/confirm` 确认激活。<br>2. 通过 `POST /api/plugin/install`（`urls: ["<localHttp>/P_compat.pkg"]`, `source: "<source>"`）直接安装 `P_compat`。<br>3. 查询 `GET /api/plugins?sources=<source>`、MongoDB `system_plugins` 与 `plugin_installations`、以及 `GET /api/runtime/metrics`。 |
| C3 | 异常；基于 `1.3.2` 实例（独立对照，不改动 `C2` 已有记录） | 1. 调用 `POST /api/plugin/upload`（`source=<source>`）分别上传 `P_incompat.pkg`（要求 `>=99.0.0`）与篡改 manifest 后的非法范围包 `P_invalid_range.pkg`。<br>2. 调用 `POST /api/plugin/install`（`urls: ["<localHttp>/P_incompat.pkg"]`, `source: "<source>"`）。<br>3. 查询 MongoDB `system_plugins`、`plugin_installations` 与 `GET /api/plugins?sources=<source>&includeDisabled=true`。 |
| C4 | 异常+边界；降级窗口验证（先 `1.5.0` 准备状态，再切换 `1.3.2` 验证） | 1. 在 `PLUGIN_SERVER_VERSION=1.5.0` 实例下：① 上传 `P_high.pkg`（要求 `>=1.5.0`）保持 `pending` 不确认，记录 `etag_pending`；② 使用另一独立 `pluginId` 打包 `P_high_restore@1.0.0`（要求 `>=1.5.0`），安装激活后调用 `POST /api/plugin/delete`（`scope: "version"`）使其进入 `disabled` 保留态，记录 `etag_restore`；③ 清理对应本地缓存目录以观察降级校验是否触发远端拉取落盘。<br>2. 将 `apps/server` 切换为 `PLUGIN_SERVER_VERSION=1.3.2` 启动。<br>3. 分别调用 `POST /api/plugin/confirm`（确认 `P_high / etag_pending`）与 `POST /api/plugin/restore`（恢复 `P_high_restore / etag_restore`），随后只读检查本地插件缓存目录、MongoDB 状态与 `GET /api/runtime/metrics`。 |
| C5 | 边界+异常；降级重启容错、运行态显式版本拦截与更新自动清理旧不兼容版本（先 `1.5.0` 准备，再以 `1.3.2` 重启） | 1. 在 `PLUGIN_SERVER_VERSION=1.5.0` 实例下安装并确认 `P_compat`（`>=1.3.0`）、`P_high`（`>=1.5.0`）与 `P_mod_high`（`>=1.5.0`），确保三者均为 `active`。<br>2. 停止服务，以 `PLUGIN_SERVER_VERSION=1.3.2` 重新启动 `apps/server`，观察启动进程退出码与完整启动日志。<br>3. 启动完成后调用 `GET /api/plugin/features`、`GET /api/runtime/metrics`：① 对 `P_compat` 发起 `POST /api/tool/runStream`；② 对不兼容的 `P_high` 发起 `POST /api/tool/runStream`；③ 对不兼容的 `P_mod_high` 发起 `POST /api/moderation/check`。<br>4. 在 `1.3.2` 实例下为同 `pluginId` 的 `P_high` 重新安装兼容版 `1.0.0`（`>=1.3.0`），验证旧不兼容 `P_high` 版本在同 `source` 下被自动禁用，而其他兼容版本多版本共存不受影响。 |
| C6 | 边界；独立对照实例 `PLUGIN_SERVER_VERSION=1.4.0-beta.1` | 1. 调用 `GET /api/plugin/features` 确认返回 `version: "1.4.0-beta.1"`。<br>2. 依次通过 `POST /api/plugin/upload`（`source=<source>`）上传：① `P_prerelease_core.pkg`（`>=1.4.0`）；② `P_prerelease_strict.pkg`（`>=1.4.0-beta.2`）；③ `P_high.pkg`（`>=1.5.0`）。<br>3. 对比三次响应中的 `data.plugins` 与 `data.failed`。 |

## 预期结果

公共断言：所有带有效 `Bearer` token 的正常接口返回 HTTP 200 且遵循 `{ data: ... }`（`delete` / `restore` 成功为空体）；所有被拦截的不兼容操作均不产生预期外激活记录、不修改既有兼容插件运行状态；测试清理后本轮 `source` 下插件均已禁用卸载且临时文件已删除。

| 子场景 | 验证方式 | 特有预期 | 证据获取方式 |
| --- | --- | --- | --- |
| C1 | CLI + API + 日志 | 1. 合法包 `build`/`check`/`pack` 退出码均为 0；`P_legacy` 的 `dist/manifest.json` 不含 `engines`，`P_compat` 含 `engines: { pluginServer: ">=1.3.0" }`。<br>2. `P_invalid_range` 的 `build` 与 `check` 均以非 0 退出码失败并输出含 `engines.pluginServer` 非法 SemVer 范围的明确错误。<br>3. 桩包夹具未声明 `engines` 时自动写入 `engines.pluginServer: ">=1.4.0"`，显式声明时保留 `">=1.5.0 <2.0.0"`。<br>4. `GET /api/plugin/features`：① 未设环境变量时返回 `apps/server/package.json` 规范化版本；② 设 `v1.3.2` 时去除前导 `v` 返回 `"1.3.2"`；③ 设非法值时回退到 `package.json` 版本并在日志记录 `warn` 级 `Invalid PLUGIN_SERVER_VERSION, falling back to package.json version`。 | 保存 CLI 退出码与日志、相关 `dist/manifest.json` 片段、3 次 `/api/plugin/features` 响应及启动告警日志。 |
| C2 | API + 数据库 + 监控指标 | `P_legacy`（`upload`+`confirm`）与 `P_compat`（`install`）均成功激活且 `failed` 为空；MongoDB `system_plugins` 中 `P_compat` 持久化 `engines: { pluginServer: ">=1.3.0" }`，`P_legacy` 无 `engines` 字段；`GET /api/plugins?sources=<source>` 返回两条 `active` 记录且 `P_compat` 条目包含 `engines.pluginServer === ">=1.3.0"`；`/api/runtime/metrics` 包含两个运行时服务。 | 保存接口响应 JSON、MongoDB `system_plugins` / `plugin_installations` 只读快照及 `/api/runtime/metrics`。 |
| C3 | API + 数据库 | 批量 `upload` 返回 HTTP 200，`data.plugins` 为空数组，`data.failed` 含 `P_incompat.pkg`（含 `>=99.0.0` 与 `1.3.2` 中英文原因）及被拒绝的非法 `P_invalid_range.pkg`（其中空白或非字符串 `engines.pluginServer` 由 `pkg-parser` 返回 `http.validation_failed`，非 SemVer 字符串由兼容校验拦截，均进入 `data.failed` 不入库）；`install` 返回 HTTP 200，`data.installed` 为空数组，`data.failed` 含对应 URL 及相同不兼容原因；`system_plugins` 与 `plugin_installations` 中均无 `P_incompat` 或 `P_invalid_range` 新增记录。 | 保存 `upload` / `install` 响应 JSON 及 MongoDB 按 `pluginId` 过滤的空结果快照。 |
| C4 | API + 数据库 + 监控指标 | ① `confirm` 返回 HTTP 200，`data.confirmed` 为空、`data.failed` 包含 `P_high` 三元组与含 `>=1.5.0` 和 `1.3.2` 的不兼容原因；`plugin_installations` 仍保持 `pending`、`system_plugins` 未变为 `active`。<br>② `restore` 拒绝恢复并在公开错误响应中返回含 `>=1.5.0` 与 `1.3.2` 的中英文 `reason`；`P_high_restore` 保持 `disabled`，`/api/runtime/metrics` 中不出现 `P_high` 或 `P_high_restore`。<br>③ 两次校验均仅读取 Mongo 元数据（`getPluginMetaById`），不触发远端 `index.js` 拉取落盘。 | 保存 `confirm`（200）与 `restore` 错误响应、本地缓存目录检查记录、操作前后 MongoDB 状态快照及 `/api/runtime/metrics`。 |
| C5 | 集成 + 日志 + API + 监控指标 | `apps/server` 以 `1.3.2` 正常完成初始化并持续监听，不因 `P_high` / `P_mod_high` 不兼容而崩溃退出；启动日志记录 `error` 级 `Skip registering incompatible active plugin`（含 `uniqueId`、`required: ">=1.5.0"`、`currentServerVersion: "1.3.2"`）以及 `Register active plugins on init completed`；`/api/runtime/metrics` 仅注册 `P_compat` 而无 `P_high` / `P_mod_high`；① `P_compat` 的 `runStream` 正常返回时间结果；② `P_high` 的 `runStream` 与 ③ `P_mod_high` 的 `moderation/check` 均在 invoke 前被拦截，返回 `common.operation_failed` 及含 `>=1.5.0` 与 `1.3.2` 的明确中英文版本错误（不再返回 `plugin.runtime.plugin_not_found` / `Plugin not found`）；④ 为 `P_high` 安装兼容版后，原不兼容版本在该 `source` 下的安装记录自动变为 `disabled`，`GET /api/plugins` 返回兼容版且运行时正常可执行。 | 保存启动日志关键片段、`/api/runtime/metrics` 快照、`P_compat` 成功流响应、`P_high` / `P_mod_high` 明确版本错误响应及更新清理后的 MongoDB 与列表快照。 |
| C6 | API 响应 | `/api/plugin/features` 返回 `version: "1.4.0-beta.1"`；① `P_prerelease_core`（`>=1.4.0`）放宽同 `major.minor.patch` 匹配，上传成功进入 `data.plugins`；② `P_prerelease_strict`（`>=1.4.0-beta.2`）按显式 prerelease 严格匹配，被拒绝进入 `data.failed`；③ `P_high`（`>=1.5.0`）被拒绝进入 `data.failed`。 | 保存 `/api/plugin/features` 与三次 `upload` 响应 JSON 对比。 |
