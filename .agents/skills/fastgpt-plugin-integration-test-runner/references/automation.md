# 脚本执行约定

Node 脚本（以及可选的 Playwright 脚本）共用已有临时 HTML 报告。脚本只负责 Markdown 声明的业务断言；AI 负责范围筛选、未覆盖项和失败复核。`fastgpt-plugin` 以 Node 脚本（HTTP / SSE / WebSocket / CLI / 存储校验）为主，不依赖浏览器。

## 关联脚本

用例 frontmatter 可选填写，省略或为空表示 AI 执行。一个子场景只能映射一次；一个脚本可覆盖同一用例多个完整子场景。

```yaml
automation:
  - runner: node
    script: .agents/test/plugin/lifecycle/FGP-PLUGIN-LIFECYCLE-001.mjs
    items: [C1, C2, C3]
```

Node 使用 `runner: node` 和仓库内 `.mjs` 入口；如后续需要为 `apps/debug-runtime-monitor` 增加界面脚本，可使用 `runner: playwright` 和 `.browser.spec.ts` 入口（需先配置 `.agents/test/playwright.config.ts`）。脚本与用例放在同一业务目录；公共运行封装可复用 `.agents/test/support/runtime.mjs`。不要声明尚未实现或仅覆盖部分参数变体的子场景。

## 入口和环境

这批集成用例不接入 CI，也不加入默认 `pnpm test`、构建或安装流程。仅在明确选定本轮用例后手动运行：

```bash
pnpm test:cases --report /实际临时目录/report.html --plan
pnpm test:cases --report /实际临时目录/report.html
# AI 复核并修正脚本后，显式重跑失败项；历史结果和证据保留
pnpm test:cases --report /实际临时目录/report.html --case FGP-PLUGIN-LIFECYCLE-001 --items C1
```

报告先由 `report.mjs init` 创建，必须填写实际 `BASE_URL` 和目标部署版本。本入口默认仅执行 `pending` 的脚本项，串行运行，不默认重试。缩小了参数变体范围的 `itemScope` 不自动执行完整脚本，交由 AI 按范围处理。通过的场景不重复跑；失败和阻塞项进入 AI 复核清单。

凭证优先通过环境变量或 `FASTGPT_TEST_FIXTURE` 指向仓库外的测试配置文件传入，不写入仓库，不写入日志与证据。

## Node 脚本协议

调度器直接用 Node 运行入口，不经过 shell。以下环境变量由调度器传入：

| 环境变量 | 含义 |
| --- | --- |
| `FASTGPT_TEST_BASE_URL` | 报告中核实的测试入口（如 `apps/server` 地址） |
| `FASTGPT_TEST_CASE_ID` | 当前用例 ID |
| `FASTGPT_TEST_ITEMS` | 本轮子场景编号的 JSON 数组 |
| `FASTGPT_TEST_RUN_DIR` | 本次尝试的独立证据目录 |
| `FASTGPT_TEST_RESULTS_FILE` | 结果 JSON 文件的绝对路径 |

脚本按 `FASTGPT_TEST_ITEMS` 执行完整子场景，将以下结构的数组写入 `FASTGPT_TEST_RESULTS_FILE`；失败也写观察结果再非零退出。推荐直接使用 `.agents/test/support/runtime.mjs` 的 `runNodeCase`、`readHttpResult`、`sanitize` 和 `Blocked`：

```json
[
  {
    "caseId": "FGP-PLUGIN-LIFECYCLE-001",
    "itemId": "C1",
    "variant": "明确的参数变体名称",
    "result": "passed",
    "note": "实际与预期对照，只有完成全部断言才能通过",
    "evidence": [{ "path": "C1-evidence.json", "label": "脱敏响应及数据核对" }]
  }
]
```

`result` 仅支持 `passed`、`failed`、`blocked`。证据路径相对 `FASTGPT_TEST_RUN_DIR`，必须是本次目录里的真实文件，不能通过 `..` 或符号链接引用外部文件。通过或失败判定必须提供实际响应或数据快照；只返回退出码 0 不算通过。没有产出选中场景结果、协议异常或清理失败时不能标记通过。

维护调度器、状态或模板后，局部自检使用：

```bash
node --test .agents/skills/fastgpt-plugin-integration-test-runner/scripts/execute.test.mjs
```

其中 HTTP 场景使用临时本地服务，仅验证框架及报告行为，不作为产品业务用例的通过证据。

## AI 接手与失败复核

执行命令返回 `aiTasks`：`action=execute` 表示无脚本覆盖或本轮范围无法由脚本精确表达；`action=review` 表示需复核失败、阻塞或未完成定义。AI 沿用原 Markdown、环境和报告，不创建另一套验收目标。

复核结论写入现有结果说明并附证据，保留原脚本记录：

- 脚本兼容：独立检查产品仍满足原预期，定位到数据准备、超时或已确认的接口变更；修复脚本后显式复测，不删断言或改预期来通过。
- 产品错误：独立复现预期与实际的差异，保留 `failed`，记录复现与影响。执行任务本身不授权顺便修改产品代码。
- 环境问题或证据不足：记录依赖、权限或执行条件，补齐前不宣称产品通过；不能把所有超时都推断成脚本兼容问题。

复核原失败或阻塞时，保持原 `result` 和 `executor`，增加 `reviewer: ai` 并附复核证据；报告会标明“脚本执行 · AI 复核”，不改成 AI 已执行。实际重新执行时，先进入 `running` 并设置 `executor: script` 或 `executor: ai`，再根据本次证据记录终态。历史保留各次执行方；先检查已有写入与清理状态，再重试，不盲目重放非幂等操作。
