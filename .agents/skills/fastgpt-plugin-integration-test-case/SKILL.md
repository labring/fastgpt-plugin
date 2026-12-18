---
name: fastgpt-plugin-integration-test-case
description: 为 FastGPT Plugin 生成、维护或合并去重按业务归档的集成测试用例 Markdown，以一个业务验收目标覆盖多个相关场景，支持接口、CLI、UI、端到端和服务集成测试及单页阅读器。不用于单独编写 Vitest 单元测试。
---

# FastGPT Plugin 集成测试用例

生成可由测试人员或自动化执行方复现的用例，存放于仓库根目录 `.agents/test/`。默认交付用例文档，不执行真实业务操作，也不自动转换为测试代码。已有脚本优先复用并声明覆盖，用户同时要求执行或自动化时，沿用其授权、环境和测试范围。

需要筛选并实际执行已有用例、逐项记录临时 HTML 报告时，使用 [用例执行 skill](../fastgpt-plugin-integration-test-runner/SKILL.md)。

用例统一面向本地 dev 环境及其已配置服务（如 `apps/server`、`apps/connection-gateway`、MongoDB、Redis、文件存储及本地 CLI），不要求新建独立数据库或重写部署栈。通过本轮新建的唯一 `pluginId`、`version`、`source`、会话和临时目录清单隔离测试数据，按清单清理，不清空共享开发库或改动无关数据。

## 业务与目录

先读取仓库 [dev_zh_CN.md](../../../dev_zh_CN.md)、[架构文档](../../../docs/dev/architecture.zh.md) 和 [业务分类](../../test/businesses.json)。该 JSON 登记已确认的分类名称和路径，阅读器与查询工具直接读取它；分类可随业务需求扩展。

- 路径为 `.agents/test/<业务域>/<子业务>/<可选细分>/<ID>-<业务目标>.md`，业务目录最多 3 层；每级直接子业务最多 3 个。按业务规则组织最小且可维护的用例集合，不为尚无用例的分类创建空目录。
- 当前已登记业务域包括：
  - `plugin`：`lifecycle`（上传、安装与卸载）、`configuration`（配置与版本切换）、`static-data`（模型与工作流预设）
  - `execution`：`tool`（工具调用与流式输出）、`moderation`（内容审核执行）、`reverse-invoke`（反向调用与权限）
  - `runtime`：`local-pool`（本地进程池与热更新）、`metrics`（运行时指标与监控）
  - `debug`：`gateway`（Connection Gateway 长连接）、`session`（调试会话与路由）、`cli`（CLI 调试客户端）
  - `cli`：`scaffolding`（创建与模板）、`packaging`（构建、检查与打包）
  - `sdk`：`client`（Client SDK 协议与流消费）、`factory`（Factory SDK 与网络代理）
- 按主要验收目标确定唯一归属。例如通过 `apps/server` 调用远程调试工具主要验证远程调试链路时归 `debug/session`，`local-pool` 进程池扩缩容与 rollout 切换本身归 `runtime/local-pool`。其他业务用 `tags`、`related` 和 `sources` 关联，不复制相同用例。
- 生成用例时先按实际业务目标判断现有分类是否合适，优先复用语义匹配的分类，不为符合现有目录而强行归类。没有合适分类时，说明原因，给出建议分类名称、路径和目录树，询问用户是否新建或调整分类。确认前暂缓受影响用例的归档，其他归属明确的用例可继续；确认后先更新 `businesses.json`，再创建对应目录和用例。已有明确授权的分类调整直接执行，已确认分类下新增用例无需重复确认。
- 工具仅纳入 `case_version: 1` 的 Markdown。历史说明或 `.agents/test/retired-ids.md` 会被自动跳过。

## 根据业务生成用例

1. 确定本次功能、变更或回归范围。先查询已有用例，优先更新；保留已有 ID。只在本次需求有明确理由时增加场景，不按源文件或函数数量凑用例。
2. 建立完整的行为依据链：需求/设计 → 路由/DTO/CLI 入口 → Usecase 编排 → Infrastructure（Mongo/Redis/S3/本地文件/进程池/Connection Gateway）→ SDK/客户端消费。只追踪本次相关路径，但不能只看单个 route 或 helper 就下结论。
3. 预期先依据已确认需求和业务不变量，再检查实现是否符合。代码与需求冲突时标出待确认项，不能把现有 bug 写成正确预期。`sources` 记录实际阅读的仓库相对路径，`baseline` 记录当前 commit；不臆造接口、HTTP 方法、错误码、字段、集合名或命令参数。
4. 先按业务规则、前置数据和验证方法归组，再选择有区分度的代表场景：一条完整主链路，以及必要的拒绝、边界、配置切换或兼容对照。相同规则在多个入口或参数下的变化，优先用同一用例内的场景矩阵描述差异；不枚举所有组合，也不为凑齐基础/异常/边界三类新增文件。
5. 一个 Markdown 对应一个完整业务验收目标，可以覆盖多个相关场景。读取并填充 [用例模板](assets/case-template.md)：公共准备和公共断言各写一次，场景表只记录输入/初态差异、操作及特有预期。相互独立的子场景明确恢复哪个基线；连续状态流转明确承接前一步，不将准备过程复制为一组新用例。
6. 只有互不相容的环境/权限、明显不同的资源准备或验收职责、无法放入同一可复现流程等实际原因才拆分。API、CLI、数据库、存储是同一目标的验证手段，不是拆文件的理由。通用的空值、鉴权失败等边界在所属规则中集中验证，其他用例只保留能区分本业务行为的对照。
7. 交付前再收敛一次：检查新增场景能否由已有用例扩展覆盖，删除重复的准备、步骤和边界断言；合并后保留代表用例 ID，更新关联引用与 [retired-ids.md](../../test/retired-ids.md)，退役编号不重新分配。
8. 做文档局部校验并在阅读器检查。生成用例不等于执行通过；缺少环境、凭证、日志或数据库读取能力时，写明阻塞条件及待补证据。不要伪造通过结果。

## 用例类型、测试方式与验证证据

`category` 为单选用例类型，所有用例必须填写：`basic`（基础场景）验证常规业务路径；`abnormal`（异常场景）验证非法操作、业务拒绝、依赖失败及恢复；`boundary`（边界场景）验证临界条件、作用域边界、配置切换和历史兼容。

用例类型与 `scenario` 相互独立。两者按用例主要验收目标归类，不限制其内部子场景的类型和结果；子场景在表中分别标记，必要时通过 `tags` 补充覆盖范围。

`types` 表示测试方式，可多选；`evidence` 表示验证证据：

| types | 适用范围 |
| --- | --- |
| api | 通过真实 HTTP / SSE / WebSocket 入口验证入参、鉴权、响应及副作用 |
| cli | 通过真实 `@fastgpt-plugin/cli` 命令验证创建、构建、检查、调试、打包及产物 |
| ui | 通过 `apps/debug-runtime-monitor` 等界面验证展示与交互 |
| e2e | 验证跨 CLI、Connection Gateway、Server、运行时与存储的完整目标 |
| integration | 验证真实服务与 MongoDB、Redis、文件存储、进程池或外部服务的协作 |

- API / 流式 / 长连接：根据实际 Hono 路由与 OpenAPI/DTO 合约确定请求与响应；同时验证 HTTP 状态、业务 payload 或 SSE 事件序列、取消（abort / 499）与断线语义，不能只检查 HTTP 200。不把导入路由并 mock 所有依赖称为真实接口集成测试。
- CLI：写明命令参数、工作目录、退出码、关键 stdout/stderr 及生成产物（如 `.pkg` 内容、manifest 字段、external 依赖）。
- 数据库 / 缓存 / 文件存储：从对应 Schema、Repo 与存储实现确认集合、Redis 键/Stream 或对象路径，给出按本次 `pluginId` / `version` / `source` / `run` 限定的只读检查、操作前后快照和变化断言。
- 指标与日志：结合实际 `/metrics` 与 logger 输出核实字段和等级；不把预期内的工具业务错误要求记为系统 error 日志。
- 异步与进程池链路：写出状态变化（如 rollout drain、pod 回收、WSS 重连/吊销）、完成/失败判据、轮询间隔与最长等待时间，超时列为失败或阻塞；避免固定 sleep 后直接判成功。

## Markdown 约定

模板 frontmatter 用于查询，正文必须有「用例简介、前置准备、测试步骤、预期结果」四个二级标题。

- 「用例简介」面向阅读者，用一小段自然语言讲清业务情境、关键操作和需要保证的结果，通常 2～3 句话。不写分类解释、合并过程或执行状态。
- `id`：全库唯一、稳定，以 `FGP-` 开头，例如 `FGP-PLUGIN-LIFECYCLE-001`。新建前同时检查当前用例与 `retired-ids.md`，已用过或退役的编号不能复用；改名和移动不改变 ID。
- `business`：与文件所在的业务目录完全相同，例如 `plugin/lifecycle`。
- `category`：`basic` / `abnormal` / `boundary`。
- `scenario`：`success` / `failure` / `special`，表示主要验证的业务场景，不表示实际执行结果。
- `status`：`draft` / `ready` / `deprecated`，只有前置准备、步骤、断言可复现且无阻塞时才设 `ready`；不代表测试已通过。
- `priority`：`P0` / `P1` / `P2`。
- `types`、`tags`、`evidence`、`sources`、`routes`、`related` 均为数组。没有相关接口时 `routes: []`，不编造占位接口。
- `automation` 可选，按 [脚本执行约定](../fastgpt-plugin-integration-test-runner/references/automation.md) 关联实际存在的仓库内脚本及完整子场景 ID（Node 使用 `.mjs`，可选浏览器使用 `.browser.spec.ts`）。没有脚本不影响用例归档，由 AI 执行。

## 查询与阅读

以下命令从仓库根目录运行，无需额外安装依赖（自动复用阅读器内嵌库）：

```bash
# 校验用例、ID、分类与必需章节；不执行产品测试
node .agents/skills/fastgpt-plugin-integration-test-case/scripts/catalog.mjs validate

# 查询并输出 JSON；可组合 --business、--category、--type、--scenario、--tag、--evidence、--status、--priority、--q
node .agents/skills/fastgpt-plugin-integration-test-case/scripts/catalog.mjs list --business plugin/lifecycle --category basic --type api

# 启动只读阅读器和查询接口，默认只监听本机
node .agents/skills/fastgpt-plugin-integration-test-case/scripts/catalog.mjs serve
```

浏览器访问 `http://127.0.0.1:4317/`，JSON 入口为 `GET /api/cases`，支持与 CLI 同名查询参数。每次读取重新扫描，不另维护 `index.json` 或数据库。

唯一页面是 `.agents/test/index.html`，支持本机扫描服务与直接打开 HTML 离线选择 `.agents/test/` 目录阅读。维护页面解析逻辑时修改 `scripts/case-format.cjs`，再运行 `catalog.mjs sync-reader` 将共用解析器嵌回单页。新增用例只写 Markdown，不改 HTML。

交付前运行上述 `validate`；改动查询工具或阅读器时，使用临时用例目录验证过滤、解析失败诊断、重复 ID、目录扫描、Markdown 渲染和刷新，不在正式用例库留下演示数据。
