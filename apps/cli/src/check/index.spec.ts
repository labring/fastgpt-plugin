import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { checkBuildOutput } from './index';

describe('checkBuildOutput', () => {
  let testCwd: string;

  beforeEach(async () => {
    testCwd = await mkdtemp(path.join(tmpdir(), 'fastgpt-plugin-check-'));
  });

  afterEach(async () => {
    await rm(testCwd, { recursive: true, force: true });
  });

  it('入口目录不存在时应优先报告 entry 错误', async () => {
    const missingEntry = path.join(testCwd, 'missing-plugin');

    const result = await checkBuildOutput({
      entry: missingEntry,
      output: './dist'
    });

    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain(`入口目录不存在: ${missingEntry}`);
  });

  it('相对 output 应基于 entry 目录解析', async () => {
    const entryDir = path.join(testCwd, 'plugin');
    await mkdir(entryDir, { recursive: true });
    await writeFile(path.join(entryDir, 'index.ts'), 'export default {};\n', 'utf-8');

    const result = await checkBuildOutput({
      entry: entryDir,
      output: './dist'
    });

    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([
      `构建产物目录不存在: ${path.join(entryDir, 'dist')}。请先运行 pnpm run build，或使用 --output 指向 dist 目录。`
    ]);
  });

  it('runtime 为 coworkerd 时允许校验 moderation 类型插件', async () => {
    const entryDir = path.join(testCwd, 'mod-plugin');
    const distDir = path.join(entryDir, 'dist');
    await mkdir(distDir, { recursive: true });
    await writeFile(path.join(entryDir, 'index.ts'), 'export default {};\n', 'utf-8');
    await writeFile(path.join(distDir, 'logo.svg'), '<svg/>', 'utf-8');
    await writeFile(
      path.join(distDir, 'manifest.json'),
      JSON.stringify({
        pluginId: 'demo-moderation',
        version: '1.0.0',
        type: 'moderation',
        name: { en: 'Demo Moderation', 'zh-CN': '示例审查' },
        description: { en: 'Moderation check test', 'zh-CN': '审查校验测试' },
        icon: 'logo.svg',
        tags: ['tools'],
        secretSchema: {},
        meta: {
          provider: 'demo-provider'
        }
      }),
      'utf-8'
    );
    await writeFile(
      path.join(distDir, 'index.js'),
      `import { defineModeration } from '@fastgpt-plugin/sdk-factory';
export default defineModeration({
  manifest: {
    pluginId: 'demo-moderation',
    version: '1.0.0',
    name: { en: 'Demo Moderation', 'zh-CN': '示例审查' },
    description: { en: 'Moderation check test', 'zh-CN': '审查校验测试' },
    icon: 'logo.svg',
    tags: ['tools'],
    meta: { provider: 'demo-provider' }
  },
  check: async () => ({ verdict: 'pass', keywords: [], hits: [], provider: 'demo-provider' })
});
`,
      'utf-8'
    );

    const result = await checkBuildOutput({
      entry: entryDir,
      output: './dist',
      runtime: 'coworkerd'
    });

    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.coworkerd?.bundleBytes).toBeGreaterThan(0);
    expect(result.coworkerd?.loadDurationMs).toBeGreaterThanOrEqual(0);
  }, 30_000);
});
