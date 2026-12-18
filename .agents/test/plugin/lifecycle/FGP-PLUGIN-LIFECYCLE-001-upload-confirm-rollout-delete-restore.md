---
case_version: 1
id: "FGP-PLUGIN-LIFECYCLE-001"
title: "工具插件的打包上传、确认激活、同版本替换与软删恢复"
business: "plugin/lifecycle"
types: [api, cli, integration]
category: basic
scenario: success
priority: P0
status: ready
tags: [生命周期, 上传确认, 版本替换, 软删恢复, 覆盖基础场景, 覆盖异常场景, 覆盖边界场景]
evidence: [response, cli, database, storage, metrics]
sources:
  - apps/cli/src/commands/pack.ts
  - apps/server/src/routes/plugin.route.ts
  - apps/server/src/routes/runtime.route.ts
  - packages/interface-adapter/src/contracts/route/plugin.contract.ts
  - packages/interface-adapter/src/contracts/dto/plugin.dto.ts
  - packages/usecase/src/plugin/plugin-upload.uc.ts
  - packages/usecase/src/plugin/plugin-confirm.uc.ts
  - packages/usecase/src/plugin/plugin-replace-active.ts
  - packages/usecase/src/plugin/plugin-delete.uc.ts
  - packages/usecase/src/plugin/plugin-prune-disabled.uc.ts
  - packages/infrastructure/src/plugin/plugin.repo.ts
  - packages/infrastructure/src/storage/mongo/models/plugin.model.ts
  - packages/infrastructure/src/storage/mongo/models/plugin-installation.model.ts
  - packages/infrastructure/src/plugin/plugin-runtime/drivers/local-pool/local-pool-runtime.driver.ts
routes:
  - POST /api/plugin/upload
  - POST /api/plugin/confirm
  - GET /api/plugins
  - GET /api/plugin/versions
  - POST /api/plugin/delete
  - POST /api/plugin/restore
  - POST /api/plugin/prune-disabled
  - GET /api/runtime/metrics
related:
  - FGP-EXECUTION-TOOL-001
automation: []
baseline: "9b54e614247e7d7a0d99330a7ac3779dd975dfa1"
---

# 工具插件的打包上传、确认激活、同版本替换与软删恢复

## 用例简介

开发者通过 CLI 将工具插件源码打包为 `.pkg`，再通过服务端接口完成上传、确认激活、同版本不同 `etag` 替换、多版本并存、按版本或全版本软删除及保留文件恢复。本例验证待确认态隔离、确认后运行时注册、被替换旧实例禁用注销、异常包拦截，以及软删后免重传恢复与清理后不可恢复的完整生命周期不变量。

## 前置准备

- 环境与版本：本地已启动 `apps/server`（`BASE_URL`，默认 `http://127.0.0.1:3000`），连接开发 MongoDB、Redis 与配置的文件存储后端（本地存储或 S3），运行时驱动为 `local-pool`；若改过 `sdk/factory`，先执行 `pnpm build:sdk-factory`。记录服务进程实际源码提交。
- 身份与权限：所有 `/api/*` 请求携带 `Authorization: Bearer <AUTH_TOKEN>`（对应 `serverEnv.AUTH_TOKEN`），凭证通过环境变量注入，不写入仓库或证据文件。
- 测试数据：基于 `test/fixtures/tools/getTime` 拷贝到本轮独立临时目录，将 manifest 中的 `pluginId` 改为唯一标识 `fgp-test-lifecycle-<run>`，使用独立 `source`（`test-lifecycle-<run>`）并准备 3 份源码目录：
  - `pkg_v1`：`version: "1.0.0"`，通过 CLI `pack --entry <dir> --output <out> --name v1` 生成 `v1.pkg`；
  - `pkg_v1_rebuilt`：`version: "1.0.0"`，修改源码注释或输出字段使产物内容变化（产生不同 `etag`），打包为 `v1-rebuilt.pkg`；
  - `pkg_v2`：`version: "1.1.0"`，打包为 `v2.pkg`；
  - 异常对照文件：一个 `.txt` 非法后缀文件，以及一个截断/非 zip 内容的损坏 `.pkg` 文件。
- 复位约定：`C1 -> C2 -> C3 -> C4 -> C6` 依次承接同一 `pluginId` 与 `source` 的状态流转；`C5` 独立执行且不依赖或修改已有 `active` 插件状态。
- 验证能力：HTTP JSON 响应、CLI 退出码与产物路径、MongoDB 只读查询（集合 `system_plugins`、`plugin_installations`，严格限定本轮 `pluginId` 或 `source`）、文件存储路径检查与 `GET /api/runtime/metrics`。
- 关联标识：记录本轮 `run`、唯一 `pluginId`、`source` 及每次上传返回的 `{ pluginId, version, etag }` 三元组。
- 清理方式：测试结束后调用 `POST /api/plugin/delete`（`{ pluginId, source, scope: "allVersions" }`）卸载本轮测试插件，并删除本地临时目录。**注意**：`POST /api/plugin/prune-disabled` 会全局清理库中所有未被 `pending` 引用的 `disabled` 插件，在共享开发库执行 `C6` 的清理步骤前须先只读快照已有 `disabled` 记录并确认环境允许执行；若环境禁止全局清理，则 `C6` 清理段按阻塞记录。
- 阻塞项：无。

## 测试步骤

| 子场景 | 类型与起始状态 | 输入与操作 |
| --- | --- | --- |
| C1 | 基础场景；初始库中无本轮 `pluginId` 与 `source` 记录 | 运行 CLI 打包 `pkg_v1` 为 `v1.pkg`；调用 `POST /api/plugin/upload`（`multipart/form-data`，字段 `files=v1.pkg`、`source=<source>`）；查询 `GET /api/plugins?sources=<source>` 与 MongoDB 待确认记录；随后以返回的 `{ pluginId, version: "1.0.0", etag: etag_v1 }` 调用 `POST /api/plugin/confirm`（携带 `source`）；再次查询 `GET /api/plugins?sources=<source>`、`GET /api/plugin/versions?pluginId=<pluginId>&source=<source>` 与 `GET /api/runtime/metrics`。 |
| C2 | 边界场景；承接 C1（`1.0.0 / etag_v1` 处于 `active`） | 上传 `v1-rebuilt.pkg`（同 `pluginId` 与 `version: "1.0.0"`，新 `etag_v1_new`）并调用 `POST /api/plugin/confirm` 确认；检查 `GET /api/plugins?sources=<source>`、`GET /api/plugins?includeDisabled=true&sources=<source>`、MongoDB 三张集合及运行时指标。 |
| C3 | 基础场景；承接 C2（`1.0.0 / etag_v1_new` 处于 `active`） | 上传 `v2.pkg`（`version: "1.1.0"`，得到 `etag_v2`）并调用 `POST /api/plugin/confirm`；查询 `GET /api/plugin/versions?pluginId=<pluginId>&source=<source>` 与 `GET /api/plugins?sources=<source>`。 |
| C4 | 边界场景；承接 C3（`1.0.0` 与 `1.1.0` 同时 `active`） | 调用 `POST /api/plugin/delete`（`{ pluginId, source, version: "1.0.0", scope: "version" }`）单版本软删；检查 `GET /api/plugin/versions?pluginId=<pluginId>&source=<source>`、`GET /api/tool?pluginId=<pluginId>&source=<source>&version=1.0.0` 与 `includeDisabled=true` 差异；随后不重新上传，直接调用 `POST /api/plugin/restore`（`{ pluginId, version: "1.0.0", etag: etag_v1_new, source }`）并再次查询版本列表与 MongoDB 状态。 |
| C5 | 异常场景；独立对照，不影响已有 `active` 插件 | 依次执行 3 个异常变体：① 调用 `POST /api/plugin/upload` 不附带 `files` 字段；② 调用 `POST /api/plugin/upload` 上传 `.txt` 文件与损坏 `.pkg` 文件（同带本轮 `source`）；③ 用不存在的 `{ pluginId, version: "9.9.9", etag: "non-existent" }` 调用 `POST /api/plugin/confirm`。 |
| C6 | 边界场景；承接 C4（`1.0.0` 与 `1.1.0` 均为 `active`） | 调用 `POST /api/plugin/delete`（`{ pluginId, source, scope: "allVersions" }`）软删全部版本；校验默认列表为空且两个版本均呈 `disabled`；若当前环境允许全局清理，调用 `POST /api/plugin/prune-disabled` 后再对已清理的 `{ pluginId, version: "1.1.0", etag: etag_v2, source }` 调用 `POST /api/plugin/restore`。 |

## 预期结果

公共断言：所有成功 JSON 接口返回 HTTP 200 且响应体满足 `{ data: ... }`（`delete` 与 `restore` 为 HTTP 200 空响应体）；所有测试数据仅限本轮 `pluginId` / `source`，未改动库中其他 `source` 的现有插件；结束后本轮插件已卸载且本地临时目录已清理。

| 子场景 | 验证方式 | 特有预期 | 证据获取方式 |
| --- | --- | --- | --- |
| C1 | CLI + API + 数据库 + 监控指标 | CLI `pack` 退出码为 0 且输出非空 `.pkg`；`upload` 返回 HTTP 200、`data.plugins` 含 1 条 `1.0.0` 记录且无 `failed`，此时 `plugin_installations` 存在 `status: "pending"` 记录（`system_plugins` 尚为 `disabled`）且默认 `GET /api/plugins?sources=<source>` 不包含该插件；`confirm` 返回 HTTP 200 且 `data.confirmed` 含该三元组、`data.failed` 为空；确认后 `plugin_installations` 状态为 `active`、`system_plugins.status` 为 `active`，`GET /api/plugins` 与 `GET /api/plugin/versions` 均可见 `1.0.0`，`GET /api/runtime/metrics` 出现对应运行时服务记录。 | 保存 CLI 输出、各接口脱敏响应 JSON、MongoDB 按 `pluginId` 过滤的只读快照与 `/api/runtime/metrics` 响应。 |
| C2 | API + 数据库 + 监控指标 | `confirm` 成功激活 `etag_v1_new`（`etag_v1_new !== etag_v1`）；同 `(source, pluginId, version: "1.0.0")` 下 `plugin_installations` 仅 `etag_v1_new` 为 `active`，旧 `etag_v1` 在 `system_plugins` 中切换为 `disabled` 并触发旧运行时实例注销替换；默认 `GET /api/plugins?sources=<source>` 返回 `etag_v1_new`。 | 对比替换前后的 `system_plugins` / `plugin_installations` 快照、`confirm` 响应及 `/api/runtime/metrics` 服务列表。 |
| C3 | API + 数据库 | `GET /api/plugin/versions?pluginId=<pluginId>&source=<source>` 同时返回 `1.0.0` 与 `1.1.0`，`plugin_installations` 中两个版本均为 `active`，彼此互不禁用。 | 保存 `confirm`、`/api/plugin/versions` 与 `/api/plugins` 响应 JSON 及 MongoDB 查询结果。 |
| C4 | API + 数据库 + 存储 | `delete` 返回 HTTP 200 空体；`1.1.0` 仍为 `active`，`GET /api/plugin/versions` 仅返回 `1.1.0`，`GET /api/tool?version=1.0.0` 返回 404 而 `includeDisabled=true` 仍可查到 `1.0.0`，底层 `system_plugins` 记录与存储文件保留；`restore` 返回 HTTP 200 空体，无需重新上传即可将 `1.0.0` 恢复为 `active` 并重新出现在 `GET /api/plugin/versions` 中。 | 保存 `delete` 前后版本列表与详情查询对比、`restore` 响应状态码及 MongoDB `plugin_installations` 状态变化记录。 |
| C5 | API + 数据库 | ① 无 `files` 返回 HTTP 400 且 `error.reason['zh-CN']` 提示缺少上传文件；② 非法后缀与损坏 `.pkg` 返回 HTTP 200、`data.plugins` 为空数组、`data.failed` 包含对应 `fileName` 与错误原因，且 `plugin_installations` 中无新增 `pending` 残留；③ 不存在的 `uniqueId` 调 `confirm` 返回 HTTP 200、`data.confirmed` 为空、`data.failed` 包含该 `uniqueId` 与失败原因。 | 保存 3 个变体的 HTTP 状态码、响应 JSON 及 `plugin_installations` 只读查询结果。 |
| C6 | API + 数据库 + 存储 | `delete`（`scope: "allVersions"`）返回 HTTP 200 空体后，默认 `GET /api/plugins?sources=<source>` 为空，而 `GET /api/plugins?includeDisabled=true&sources=<source>` 返回该插件且 `installationStatus === "disabled"`；若执行了 `POST /api/plugin/prune-disabled`，返回 HTTP 200 且 `data.plugins` 包含本次已禁用三元组、`system_plugins` 对应记录与存储文件已移除，随后调用 `POST /api/plugin/restore` 返回 HTTP 500（因保留文件已删除而恢复失败）。 | 保存 `delete`、`includeDisabled` 列表、`prune-disabled` 与失败 `restore` 的 HTTP 状态码及响应 JSON，以及清理前后 MongoDB 记录快照。 |
