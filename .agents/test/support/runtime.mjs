import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** 前置材料不足与产品断言失败分开记录；该错误不代表业务已执行。 */
export class Blocked extends Error {}

const SENSITIVE_KEY_PATTERN =
  /^(?:authorization|cookie|set-cookie|x-api-key|api[-_]?key|auth[-_]?token|access[-_]?token|refresh[-_]?token|token|secret|password|jwt[-_]?secret)$/i;
const SENSITIVE_JSON_FIELD_PATTERN =
  /"(authorization|cookie|set-cookie|x-api-key|api[-_]?key|auth[-_]?token|access[-_]?token|refresh[-_]?token|token|secret|password|jwt[-_]?secret)"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"/gi;
const CREDENTIAL_URL_PATTERN = /\b((?:mongodb(?:\+srv)?|rediss?|https?):\/\/)([^/\s@]+)@/gi;

/** 脱敏证据中的凭证字符串、敏感请求头键和带认证信息的连接串。 */
export function sanitize(value, secretValues = new Set()) {
  const literals = Array.from(secretValues ?? []).filter(
    (entry) => typeof entry === 'string' && entry.length >= 4
  );

  function maskString(text) {
    let output = text
      .replace(CREDENTIAL_URL_PATTERN, '$1[REDACTED]@')
      .replace(SENSITIVE_JSON_FIELD_PATTERN, '"$1":"[REDACTED]"');
    for (const secret of literals) {
      output = output.replaceAll(secret, '[REDACTED]');
    }
    return output;
  }

  function walk(node, seen) {
    if (typeof node === 'string') return maskString(node);
    if (node === null || typeof node !== 'object') return node;
    if (node instanceof Date) return node.toISOString();
    if (seen.has(node)) return '[Circular]';
    seen.add(node);
    if (Array.isArray(node)) return node.map((entry) => walk(entry, seen));
    const result = {};
    for (const [key, entry] of Object.entries(node)) {
      result[key] = SENSITIVE_KEY_PATTERN.test(key) ? '[REDACTED]' : walk(entry, seen);
    }
    return result;
  }

  return walk(value, new WeakSet());
}

/** 解析真实 JSON 或 SSE 响应；保留原始帧与状态，避免非 JSON 错误页抛出解析异常。 */
export async function readHttpResult(response) {
  const raw = await response.text();
  const sse =
    response.headers.get('content-type')?.includes('text/event-stream') ||
    /^(?:event: [^\r\n]+\r?\n)?data:/.test(raw.trimStart());
  const events = [];
  let json;
  if (sse) {
    for (const block of raw.replace(/\r\n/g, '\n').split('\n\n').filter(Boolean)) {
      const lines = block.split('\n');
      const value = lines
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n');
      if (!value) continue;
      let parsedData = value;
      if (value !== '[DONE]') {
        try {
          parsedData = JSON.parse(value);
        } catch {
          parsedData = value;
        }
      }
      events.push({
        event:
          lines
            .find((line) => line.startsWith('event:'))
            ?.slice(6)
            .trim() ?? 'message',
        data: parsedData
      });
    }
  } else {
    try {
      json = JSON.parse(raw);
    } catch {
      /* 非 JSON 错误响应交由调用方断言处理。 */
    }
  }
  const error =
    response.status >= 400 ||
    Boolean(json?.error) ||
    events.some(
      (event) =>
        event.event === 'error' ||
        event.data?.type === 'error' ||
        Boolean(event.data?.error)
    );
  return {
    http: response.status,
    contentType: response.headers.get('content-type'),
    requestId: response.headers.get('x-request-id'),
    json,
    events,
    error,
    raw
  };
}

/** 读取仓库外测试配置（可选或显式要求）；校验 version 与 baseUrl 一致。 */
export async function loadFixture() {
  if (!process.env.FASTGPT_TEST_FIXTURE)
    throw new Blocked('需要 FASTGPT_TEST_FIXTURE 指向仓库外的测试配置');
  let fixture;
  try {
    fixture = JSON.parse(await readFile(process.env.FASTGPT_TEST_FIXTURE, 'utf8'));
  } catch (error) {
    throw new Blocked('FASTGPT_TEST_FIXTURE 无法读取或解析：' + error.name);
  }
  if (fixture.version !== 1) throw new Blocked('测试配置需 version=1');
  if (
    fixture.baseUrl &&
    process.env.FASTGPT_TEST_BASE_URL &&
    fixture.baseUrl.replace(/\/$/, '') !== process.env.FASTGPT_TEST_BASE_URL.replace(/\/$/, '')
  )
    throw new Blocked('配置 baseUrl 与报告目标不一致');
  return fixture;
}

/** Node 脚本统一写报告协议；未选场景不执行，清理失败使本轮成功结果降为阻塞。 */
export async function runNodeCase(caseId, handlers, options = {}) {
  const { requireFixture = false } = options;
  const ids = JSON.parse(process.env.FASTGPT_TEST_ITEMS ?? '[]');
  assert.equal(process.env.FASTGPT_TEST_CASE_ID, caseId, '通过 test:cases 入口运行');
  assert.ok(
    ids.length &&
      new Set(ids).size === ids.length &&
      ids.every((id) => Object.hasOwn(handlers, id)),
    '选中场景无效'
  );
  const directory = process.env.FASTGPT_TEST_RUN_DIR;
  const resultFile = process.env.FASTGPT_TEST_RESULTS_FILE;
  assert.ok(
    directory && resultFile && path.dirname(path.resolve(resultFile)) === path.resolve(directory),
    '结果必须写入本次证据目录'
  );
  await mkdir(directory, { recursive: true });
  const results = [];
  let fixture;
  let initialError;
  if (requireFixture || process.env.FASTGPT_TEST_FIXTURE) {
    try {
      fixture = await loadFixture();
    } catch (error) {
      initialError = error;
    }
  }
  const shared = {
    baseUrl: process.env.FASTGPT_TEST_BASE_URL,
    fixture,
    run: 'fgptest-' + randomUUID(),
    finalizers: [],
    cleanups: [],
    resources: new Map(),
    secrets: new Set(),
    directory
  };
  for (const itemId of ids) {
    const observations = [];
    const attachments = [];
    const itemFinalizers = [];
    let result = 'passed';
    let note;
    try {
      if (initialError) throw initialError;
      note = await handlers[itemId]({
        ...shared,
        itemId,
        observations,
        attachments,
        itemFinalizers
      });
      assert.ok(observations.length, '通过判定必须有本次响应或数据证据');
    } catch (error) {
      result = error instanceof Blocked ? 'blocked' : 'failed';
      note = `${error.name}: ${error.message}`;
    }
    const itemCleanupErrors = [];
    for (const cleanup of itemFinalizers.reverse())
      try {
        await cleanup();
      } catch (error) {
        itemCleanupErrors.push({ name: error.name, message: error.message });
      }
    if (itemCleanupErrors.length) {
      observations.push({ label: '子场景收尾失败', value: itemCleanupErrors });
      if (result === 'passed') result = 'blocked';
      note += '；本项收尾未完成';
    }
    const evidence = `${itemId}-evidence.json`;
    note = sanitize(note, shared.secrets);
    await writeFile(
      path.join(directory, evidence),
      JSON.stringify(
        sanitize({ caseId, itemId, result, note, observations }, shared.secrets),
        null,
        2
      )
    );
    results.push({
      caseId,
      itemId,
      result,
      note,
      evidence: [{ path: evidence, label: '实际请求与数据核对' }, ...attachments]
    });
  }
  const cleanupResults = [];
  const cleanupErrors = [];
  for (const cleanup of [...shared.finalizers.reverse(), ...shared.cleanups.reverse()]) {
    try {
      const outcome = await cleanup();
      if (outcome) cleanupResults.push(outcome);
    } catch (error) {
      cleanupErrors.push({ error: error.name, message: error.message });
    }
  }
  await writeFile(
    path.join(directory, 'cleanup.json'),
    JSON.stringify(
      sanitize({ results: cleanupResults, errors: cleanupErrors }, shared.secrets),
      null,
      2
    )
  );
  for (const row of results) row.evidence.push({ path: 'cleanup.json', label: '本轮清理结果' });
  if (cleanupErrors.length) {
    for (const row of results) {
      if (row.result === 'passed') row.result = 'blocked';
      row.note += '；清理未完成，见清理证据';
    }
  }
  await writeFile(resultFile, JSON.stringify(results, null, 2));
  if (results.some((row) => row.result !== 'passed')) process.exitCode = 1;
}
