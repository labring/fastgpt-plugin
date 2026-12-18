import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import format from '../../fastgpt-plugin-integration-test-case/scripts/case-format.cjs';
import { scanCatalog, serveCatalog } from '../../fastgpt-plugin-integration-test-case/scripts/catalog.mjs';

import { parseBrowserResults, planExecution } from './execute.mjs';
import state from './report-state.cjs';

const directory = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(directory, '../../../..');
const reportTool = path.join(directory, 'report.mjs');
const executeTool = path.join(directory, 'execute.mjs');
const exec = promisify(execFile);

const item = (id, changes = {}) => ({
  id,
  selected: true,
  result: 'pending',
  scope: '完整子场景（含全部参数变体）',
  attempt: 0,
  history: [],
  ...changes
});

test('脚本映射只接受仓库内入口、合法 FGP 编号和唯一场景覆盖', async () => {
  const businesses = format.flattenBusinesses(
    JSON.parse(await readFile(path.join(repo, '.agents/test/businesses.json'), 'utf8'))
  );
  const file = 'plugin/lifecycle/FGP-PLUGIN-LIFECYCLE-001-upload-confirm.md';
  const content = `---
case_version: 1
id: FGP-PLUGIN-LIFECYCLE-001
title: 插件上传与确认生命周期
business: plugin/lifecycle
category: basic
types: [api, cli]
scenario: success
priority: P0
status: ready
tags: [生命周期]
evidence: [response, cli, metrics]
sources: [apps/server/src/routes/plugin.route.ts]
routes: [POST /api/plugin/upload]
related: []
baseline: test-baseline
automation:
  - runner: node
    script: .agents/test/plugin/lifecycle/FGP-PLUGIN-LIFECYCLE-001.mjs
    items: [C1, C2]
---
# 插件上传与确认生命周期
## 用例简介
验证插件上传与确认主链路。
## 前置准备
本地 dev 环境。
## 测试步骤
| 子场景 | 类型与起始状态 | 输入与操作 |
| --- | --- | --- |
| C1 | 基础场景 | 上传并确认 |
| C2 | 异常场景 | 上传损坏包 |
## 预期结果
| 子场景 | 特有预期 |
| --- | --- |
| C1 | 返回 200 |
| C2 | 返回拒绝错误 |
`;
  assert.ok(format.parseCase(content, file, businesses).case);
  assert.match(
    format.parseCase(content.replace('script: .agents/test/', 'script: ../'), file, businesses)
      .error,
    /automation/
  );
  assert.match(
    format.parseCase(content.replace('items: [C1, C2]', 'items: [C1, C1]'), file, businesses).error,
    /重复覆盖/
  );
  assert.match(
    format.parseCase(
      content.replace('id: FGP-PLUGIN-LIFECYCLE-001', 'id: INVALID-001'),
      file,
      businesses
    ).error,
    /FGP-/
  );
  assert.match(
    format.parseCase(content.replace('## 预期结果', '## 其他章节'), file, businesses).error,
    /缺少章节：预期结果/
  );
});

test('catalog 扫描、过滤与本机只读 HTTP 服务工作正常', async () => {
  const folder = await mkdtemp(path.join(tmpdir(), 'fgp-catalog-test-'));
  let server;
  try {
    await mkdir(path.join(folder, 'plugin/lifecycle'), { recursive: true });
    await writeFile(
      path.join(folder, 'businesses.json'),
      JSON.stringify({ plugin: { name: '插件管理', children: { lifecycle: '生命周期' } } })
    );
    await writeFile(path.join(folder, 'retired-ids.md'), '# 已退役编号\n');
    await writeFile(
      path.join(folder, 'plugin/lifecycle/FGP-PLUGIN-LIFECYCLE-001-demo.md'),
      `---
case_version: 1
id: FGP-PLUGIN-LIFECYCLE-001
title: 上传确认示例
business: plugin/lifecycle
category: basic
types: [api, cli]
scenario: success
priority: P1
status: ready
tags: [upload]
evidence: [response, cli]
sources: []
routes: []
related: []
baseline: head
---
# 上传确认示例
## 用例简介
简介。
## 前置准备
准备。
## 测试步骤
步骤。
## 预期结果
预期。
`
    );
    const catalog = await scanCatalog(folder);
    assert.equal(catalog.cases.length, 1);
    assert.equal(catalog.skipped, 1);
    assert.equal(catalog.errors.length, 0);

    server = serveCatalog({ root: folder, port: 0 });
    await new Promise((resolve) => server.once('listening', resolve));
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/api/cases?type=cli&q=upload`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.matched, 1);
    assert.equal(body.cases[0].id, 'FGP-PLUGIN-LIFECYCLE-001');
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    await rm(folder, { recursive: true, force: true });
  }
});

test('按子场景分派脚本和 AI，不扩展自定义变体范围或隐式复跑终态', () => {
  const run = {
    cases: [
      {
        id: 'FGP-TEST-ONE',
        status: 'ready',
        automation: [{ runner: 'node', script: '.agents/test/api.mjs', items: ['C1', 'C2'] }],
        items: [
          item('C1'),
          item('C2', { scope: '仅第一个变体' }),
          item('C3'),
          item('C4', { result: 'failed', note: '原失败' }),
          item('C5', { result: 'passed' })
        ]
      }
    ]
  };
  const plan = planExecution(run);
  assert.deepEqual(plan.jobs[0].items, ['C1']);
  assert.deepEqual(
    plan.aiTasks.map((entry) => [entry.itemId, entry.action]),
    [
      ['C2', 'execute'],
      ['C3', 'execute'],
      ['C4', 'review']
    ]
  );
  assert.throws(() => planExecution(run, { items: 'C1' }), /需要 --case/);
  assert.throws(() => planExecution(run, { case: 'FGP-TEST-ONE', items: 'C9' }), /不存在/);
});

test('浏览器按原始变体结果判断，预期失败、跳过和重试不能伪装为通过', () => {
  const variants = [
    ['passed', 'expected', ['passed']],
    ['passed', 'unexpected', ['failed']],
    ['failed', 'unexpected', ['passed']],
    ['failed', 'expected', ['failed']],
    ['passed', 'flaky', ['failed', 'passed']],
    ['skipped', 'skipped', ['skipped']],
    ['passed', 'skipped', []]
  ];
  const data = {
    suites: [
      {
        suites: [
          {
            specs: variants.map(([expectedStatus, status, values], i) => ({
              title: '[FGP-TEST-BROWSER/C' + (i + 1) + '] 变体',
              tests: [
                {
                  expectedStatus,
                  status,
                  results: values.map((entryStatus) => ({ status: entryStatus, errors: [] }))
                }
              ]
            }))
          }
        ]
      }
    ]
  };
  assert.deepEqual(
    parseBrowserResults(data, 'FGP-TEST-BROWSER').map((entry) => entry.result),
    ['passed', 'failed', 'failed', 'failed', 'failed', 'blocked', 'blocked']
  );
});

test('执行方随实际尝试记录，AI 复核保留脚本来源，AI 复测单独保留历史', () => {
  const row = item('C1', { plannedExecutor: 'script' });
  const run = { revision: 1, cases: [{ id: 'FGP-TEST-ONE', status: 'ready', items: [row] }] };
  const update = (record) =>
    state.updateItem(
      run,
      { caseId: 'FGP-TEST-ONE', itemId: 'C1', note: '实际观察', ...record },
      new Date().toISOString()
    );
  assert.throws(
    () => update({ result: 'passed', executor: 'script', evidence: [{ path: 'evidence/a.json' }] }),
    /先标记 running/
  );
  update({ result: 'running', executor: 'script' });
  assert.throws(() => update({ result: 'passed', executor: 'script', evidence: [] }), /观察证据/);
  update({ result: 'failed', executor: 'script', evidence: [{ path: 'evidence/script.json' }] });
  update({ result: 'failed', reviewer: 'ai', evidence: [{ path: 'evidence/review.json' }] });
  assert.equal(row.executor, 'script');
  assert.equal(row.reviewer, 'ai');
  assert.throws(
    () => update({ result: 'failed', reviewer: 'ai', executor: 'ai', evidence: [{}] }),
    /变更执行方/
  );
  update({ result: 'running', executor: 'ai' });
  update({ result: 'passed', executor: 'ai', evidence: [{ path: 'evidence/ai.json' }] });
  assert.equal(row.attempt, 2);
  assert.equal(row.executor, 'ai');
  assert.equal(row.history[1].executor, 'script');
  assert.equal(row.history[2].reviewer, 'ai');
  assert.equal(state.executorLabel(row), 'AI');
});

/** 在临时用例库与唯一临时脚本目录验证真实 CLI，所有产物由 finally 清理。 */
async function harness() {
  const folder = await mkdtemp(path.join(tmpdir(), 'fgp-executor-test-'));
  const scripts = await mkdtemp(path.join(repo, '.agents/test/_executor-check-'));
  const root = path.join(folder, 'catalog');
  const caseFolder = path.join(root, 'plugin/lifecycle');
  await mkdir(caseFolder, { recursive: true });
  await writeFile(
    path.join(root, 'businesses.json'),
    JSON.stringify({
      plugin: { name: '插件管理', children: { lifecycle: '上传、安装与卸载' } }
    })
  );
  const caseId = 'FGP-TEST-NODE';
  const script = path.join(scripts, 'case.mjs');
  const relative = path.relative(repo, script).split(path.sep).join('/');
  const content = `---
case_version: 1
id: ${caseId}
title: 执行框架自验证
business: plugin/lifecycle
category: basic
types: [api]
scenario: success
priority: P1
status: ready
tags: []
evidence: [response]
sources: []
routes: []
related: []
baseline: framework-self-check
automation:
  - runner: node
    script: ${relative}
    items: [C1, C2]
---
# 框架自验证，不代表产品业务执行
## 用例简介
验证工具协议。
## 前置准备
临时可控数据。
## 测试步骤
按编号执行。
## 预期结果
| 子场景 | 特有预期 |
| --- | --- |
| C1 | 确定性成功 |
| C2 | 验证失败接手 |
| C3 | 无脚本交给 AI |
`;
  await writeFile(path.join(caseFolder, caseId + '-case.md'), content);
  let report;
  const command = async (tool, args, expectedCode = 0) => {
    try {
      const result = await exec(process.execPath, [tool, ...args], {
        cwd: repo,
        maxBuffer: 2 * 1024 * 1024
      });
      assert.equal(expectedCode, 0, '应当非零退出');
      return JSON.parse(result.stdout);
    } catch (error) {
      if (typeof error.code !== 'number') throw error;
      assert.equal(error.code, expectedCode, error.stderr);
      return error.stdout ? JSON.parse(error.stdout) : { stderr: error.stderr };
    }
  };
  return {
    caseId,
    script,
    async init(baseUrl) {
      const initialized = await command(reportTool, [
        'init',
        '--root',
        root,
        '--ids',
        caseId,
        '--reason',
        '仅框架自验证',
        '--base-url',
        baseUrl
      ]);
      report = initialized.report;
      return report;
    },
    async run(args = [], code = 0) {
      return command(executeTool, ['--report', report, ...args], code);
    },
    async finish(args = [], code = 0) {
      return command(reportTool, ['finish', '--report', report, ...args], code);
    },
    async data() {
      return JSON.parse(
        (await readFile(report, 'utf8')).match(
          /<script id="run-data" type="application\/json">([\s\S]*?)<\/script>/
        )[1]
      );
    },
    async close() {
      if (report) await rm(path.dirname(report), { recursive: true, force: true });
      await rm(scripts, { recursive: true, force: true });
      await rm(folder, { recursive: true, force: true });
    }
  };
}

test('Node 脚本请求真实测试 HTTP 服务，支持 runNodeCase、AI 复核、复测、超时与结束守卫', async () => {
  let valid = false;
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ value: req.url === '/C1' || valid ? 1 : 0, token: 'secret-token-123' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const h = await harness();
  const runtimeImport = path
    .relative(path.dirname(h.script), path.join(repo, '.agents/test/support/runtime.mjs'))
    .split(path.sep)
    .join('/');
  try {
    await writeFile(
      h.script,
      `
import assert from 'node:assert/strict';
import { readHttpResult, runNodeCase } from '${runtimeImport}';

await runNodeCase('${h.caseId}', {
  async C1({ baseUrl, observations }) {
    const res = await readHttpResult(await fetch(baseUrl + '/C1'));
    observations.push({ label: 'C1 响应', value: res });
    assert.equal(res.json.value, 1);
    return 'C1 实际响应符合预期';
  },
  async C2({ baseUrl, observations }) {
    const res = await readHttpResult(await fetch(baseUrl + '/C2'));
    observations.push({ label: 'C2 响应', value: res });
    assert.equal(res.json.value, 1);
    return 'C2 实际响应符合预期';
  }
});
`
    );
    const reportPath = await h.init('http://127.0.0.1:' + server.address().port);
    const first = await h.run([], 1);
    assert.deepEqual(
      first.aiTasks.map((entry) => [entry.itemId, entry.action]),
      [
        ['C2', 'review'],
        ['C3', 'execute']
      ]
    );
    let data = await h.data();
    assert.equal(data.cases[0].items[0].executor, 'script');
    assert.equal(data.cases[0].items[0].result, 'passed');
    assert.equal(data.cases[0].items[1].result, 'failed');
    assert.equal(data.cases[0].items[2].executor, null);

    // 验证敏感字段在证据中被脱敏。
    const c1EvidenceFile = data.cases[0].items[0].evidence.find((entry) =>
      entry.path.endsWith('C1-evidence.json')
    );
    assert.ok(c1EvidenceFile);
    const c1EvidenceText = await readFile(
      path.join(path.dirname(reportPath), c1EvidenceFile.path),
      'utf8'
    );
    assert.doesNotMatch(c1EvidenceText, /secret-token-123/);
    assert.match(c1EvidenceText, /\[REDACTED\]/);

    // 修复后显式复测 C2，保留失败历史。
    valid = true;
    await h.run(['--case', h.caseId, '--items', 'C2']);
    data = await h.data();
    const row = data.cases[0].items[1];
    assert.equal(row.result, 'passed');
    assert.equal(row.attempt, 2);
    assert.ok(
      row.history.some((entry) => entry.result === 'failed' && entry.executor === 'script')
    );
    assert.equal(data.cases[0].items[2].result, 'pending');

    // 验证 runNodeCase 清理失败时将通过降级为 blocked。
    await writeFile(
      h.script,
      `
import { runNodeCase } from '${runtimeImport}';
await runNodeCase('${h.caseId}', {
  async C2({ observations, cleanups }) {
    observations.push({ label: 'ok', value: 1 });
    cleanups.push(async () => { throw new Error('模拟清理失败'); });
    return '主断言通过';
  }
});
`
    );
    await h.run(['--case', h.caseId, '--items', 'C2'], 1);
    data = await h.data();
    assert.equal(data.cases[0].items[1].result, 'blocked');
    assert.match(data.cases[0].items[1].note, /清理未完成/);

    // 验证超时终止与无效 JSON 降级为 blocked。
    await writeFile(h.script, 'setInterval(() => {}, 1000); await new Promise(() => {});');
    await h.run(['--case', h.caseId, '--items', 'C2', '--timeout-ms', '1000'], 1);
    data = await h.data();
    assert.equal(data.cases[0].items[1].result, 'blocked');
    assert.match(data.cases[0].items[1].note, /脚本进程超时/);

    await writeFile(
      h.script,
      "import { writeFile } from 'node:fs/promises'; await writeFile(process.env.FASTGPT_TEST_RESULTS_FILE, 'null');"
    );
    await h.run(['--case', h.caseId, '--items', 'C2'], 1);
    assert.equal((await h.data()).cases[0].items[1].result, 'blocked');

    // C3 仍为 pending 时正常 finish 应拒绝，带 --interrupted 应允许收尾。
    await h.finish(['--note', '尝试提前结束'], 1);
    const closed = await h.finish(['--note', '已清理临时服务', '--interrupted', 'C3 仅用于自检']);
    assert.ok(closed.closedAt);
    assert.equal(closed.interrupted, 'C3 仅用于自检');
  } finally {
    await h.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
