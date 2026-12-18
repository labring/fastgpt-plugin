---
name: fastgpt-plugin-integration-test-runner
description: 筛选并执行 FastGPT Plugin 集成用例，优先运行 Node（或可选 Playwright）脚本，由 AI 执行未覆盖项并复核脚本失败，逐项更新临时 HTML 报告及执行方、说明和证据。适用于已有用例执行、变更回归和复测；仅编写用例或单元测试时不使用。
---

# FastGPT Plugin 用例执行

使用 `.agents/test/` 中已有用例；按本轮相关范围筛选、先生成报告、脚本优先执行，AI 执行未覆盖项并复核脚本失败。不复制维护第二份用例库，不把历史报告当作当前测试证据。

这些用例仅在用户要求执行时手动运行，不接入 CI、`pnpm test`、构建或安装脚本；调度器自检也按需手动运行。

统一使用本地 dev 或指定测试环境及现有配置，不自动启动独立 Mongo、Redis 或另一套测试栈。每轮新建并记录唯一 `pluginId`、`version`、`source`、调试会话及临时目录清单，只操作并清理本轮清单；不清空共享开发库或改动无关数据。

## 本地 Dev 测试环境

- 按 [dev_zh_CN.md](../../../dev_zh_CN.md) 启动目标服务，常见入口包括：
  - `pnpm dev:server`（`apps/server` HTTP/SSE 服务）
  - `pnpm dev:connection-gateway`（`apps/connection-gateway` WebSocket/Redis Streams 网关）
  - `pnpm dev:cli` 或构建后的 CLI（`apps/cli`）
  - `pnpm dev:debug-runtime-monitor`（`apps/debug-runtime-monitor` 监控页面）
- 若修改了 `sdk/factory` 源码，在执行涉及真实 `local-pool` 或 CLI 打包的用例前先运行 `pnpm build:sdk-factory`。
- 确认各参与进程的实际地址、版本与配置（如 `AUTH_TOKEN`、MongoDB、Redis、文件存储后端），仅操作本轮进程与端口，不停止其他任务的服务。

## 筛选本轮用例

先读取仓库 [dev_zh_CN.md](../../../dev_zh_CN.md) 和 [架构文档](../../../docs/dev/architecture.zh.md)，沿用会话中已确认的环境和授权。以下命令在仓库根目录运行，无需额外安装依赖：

1. 结合用户指定功能、变更文件和依赖，查询 `sources`、`routes`、`tags`、正文及必要的 `related` 回归。只读完整相关实现后判断，不以单个文件名或关键词命中直接断言范围。
2. 用例是合并后的业务验收目标，一个文件可含多个场景。完整阅读所选用例的四节正文，确定公共准备、子场景、参数变体、复位或承接关系、清理方式。
3. 写明选择和排除原因。不要默认执行全库，也不主动运行全量单元测试。

```bash
node .agents/skills/fastgpt-plugin-integration-test-case/scripts/catalog.mjs list --business plugin/lifecycle --type api
```

精确到子场景时，在临时目录创建 selection JSON。省略 `items` 表示该用例全部场景；省略 `itemScope` 表示选中行的全部参数变体。若缩小变体范围，必须明确列出，结果只代表该范围。

```json
{
  "cases": [
    {
      "id": "FGP-PLUGIN-LIFECYCLE-001",
      "reason": "本轮验证上传、确认及 rollout 切换",
      "items": ["C1", "C2"],
      "itemScope": { "C1": "仅工具插件单包上传与确认" }
    }
  ]
}
```

## 先生成临时报告

在执行任何场景前生成，即使当前缺少环境也先记录选择范围。环境、鉴权方式、可用工具、目标部署版本及验证渠道必须如实确认；本地 `HEAD` 只是参考，不能替代实际运行版本。缺少必要入口或凭证时记录阻塞，向用户询问缺失信息，同时继续可以独立执行的场景。

```bash
node .agents/skills/fastgpt-plugin-integration-test-runner/scripts/report.mjs init --selection /tmp/selection.json --reason "本轮插件生命周期回归" --environment "本地 dev 环境" --base-url http://127.0.0.1:3000 --target-version "实际核实的服务版本"

# 或按明确 ID / 与查询工具相同的条件选择整个用例
node .agents/skills/fastgpt-plugin-integration-test-runner/scripts/report.mjs init --ids FGP-PLUGIN-LIFECYCLE-001 --reason "插件上传确认回归"
```

命令返回系统临时目录中的 `report.html` 和 `evidenceDirectory`。HTML 是报告状态的唯一存储，可直接打开；需要自动展示进展时启动本机只读预览，页面每 2 秒同步：

```bash
node .agents/skills/fastgpt-plugin-integration-test-runner/scripts/report.mjs serve --report /实际临时目录/report.html --port 4318
```

创建时未知的环境信息核实后，用 `report.mjs context --report <HTML> --environment <环境> --base-url <入口> --target-version <部署版本>` 补齐；不会改变已有执行结果。

测试报告及证据保留在仓库外，不纳入 PR。报告旁的 `evidence/` 一并交付；不在报告里嵌入凭证或未脱敏数据。

## 逐项执行并更新

先检查用例的 `automation` 映射。有脚本则使用 `pnpm test:cases --report <HTML>`，无脚本覆盖的子场景由 AI 执行。读取 [脚本协议与失败复核](references/automation.md)，了解结果和证据约定。该入口会回填已有报告并返回 `aiTasks`，不会调用另一个 AI 或自动结束报告；当前执行方继续处理这些待办。

脚本失败必须由 AI 审查证据，区分脚本兼容、环境问题与真实产品错误；保留失败，修正脚本后显式复测，不能以修改预期、删断言、跳过或自动重试消除失败。缺少脚本不是阻塞，AI 仍按原用例运行。

按用例和子场景顺序串行执行：

1. 创建隔离测试数据，记录 `run` 标识、实际资源 ID（如 `pluginId`、`version`、`source`、`sessionId`）和时间。前置失败影响多个场景时逐项记录阻塞原因。
2. 每项操作前写入 `running`。按步骤实际调用接口、运行 CLI 或检查服务，按规则复位；同一行多个选中变体逐一执行，记录各自实际值和结果。
3. 验证所有本轮必需断言：HTTP/SSE/WS 响应、CLI 退出码与产物、数据库/Redis/文件存储精确状态、`/metrics` 或日志记录。
4. 保存脱敏后的实际观察到 `evidence/`，文件名区分场景、变体及尝试次数，复测不覆盖旧证据。单测/mock、代码阅读和旧报告不能冒充本轮集成结果。
5. 立即更新该项。将更新内容写入临时 JSON，通过文件参数传入：

```json
{
  "caseId": "FGP-PLUGIN-LIFECYCLE-001",
  "itemId": "C1",
  "result": "running",
  "executor": "ai",
  "note": "开始上传并确认隔离测试插件"
}
```

```bash
node .agents/skills/fastgpt-plugin-integration-test-runner/scripts/report.mjs update --report /实际临时目录/report.html --record /tmp/update.json
```

终态记录必须替换本轮真实观察，且证据文件实际存在于本轮 `evidence/` 中：

```json
{
  "caseId": "FGP-PLUGIN-LIFECYCLE-001",
  "itemId": "C1",
  "result": "passed",
  "executor": "ai",
  "note": "上传、确认及工具调用返回符合预期，Mongo 与本地存储记录一致。",
  "evidence": [{ "path": "evidence/C1-observation.json", "label": "上传响应、调用流与存储快照" }]
}
```

结果取值为 `pending`、`running`、`passed`、`failed`、`blocked`、`skipped`。复测必须先重新写入 `running`，报告保留先前结果与证据。

## 清理和交付

按原用例清理实际创建的资源（卸载测试插件、关闭调试会话、删除临时目录），保留失败证据。清理失败或需保留现场时记录资源 ID 和原因。

```bash
node .agents/skills/fastgpt-plugin-integration-test-runner/scripts/report.mjs show --report /实际临时目录/report.html
node .agents/skills/fastgpt-plugin-integration-test-runner/scripts/report.mjs finish --report /实际临时目录/report.html --note "实际清理结果及遗留资源"
```

结束命令拒绝尚有待执行/执行中项的正常收尾。用户终止或不可继续时加 `--interrupted "原因"`，保留未完成状态。最终简洁给出报告绝对路径链接、执行范围、通过/失败/阻塞/跳过数量及必要遗留事项，不将执行结果回写用例库。
