import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { buildPluginPackage } from '../build';
import { checkBuildOutput } from '../check';
import { createDebugSystemVar } from '../debug/session';

import {
  buildWorkerdCapnpConfig,
  resolveLocalCompatibilityFlags,
  startLocalCoworkerdRunner,
  verifyCoworkerdCompatibility
} from './coworkerd-local-runner';

const tempDirs: string[] = [];

async function makeTempPlugin(source: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'fastgpt-cli-coworkerd-test-'));
  tempDirs.push(dir);
  await fs.writeFile(path.join(dir, 'index.ts'), source, 'utf8');
  await fs.writeFile(path.join(dir, 'logo.svg'), '<svg/>', 'utf8');
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

const VALID_PLUGIN_SOURCE = `
import { createHash } from 'node:crypto';
import { createToolHandler, defineTool } from '@fastgpt-plugin/sdk-factory';
import z from 'zod';

const secretSchema = z.object({});

const handler = createToolHandler({
  inputSchema: z.object({ text: z.string() }),
  outputSchema: z.object({ hash: z.string(), uploadedUrl: z.string() }),
  secretSchema,
  handler: async (input, ctx) => {
    ctx.streamResponse({ type: 'answer', content: 'working:' + input.text });
    const hash = createHash('sha256').update(input.text).digest('hex');
    const [uploaded, err] = await ctx.invoke.uploadFile({
      file: new TextEncoder().encode(input.text),
      fileName: 'hello.txt',
      contentType: 'text/plain'
    });
    if (err || !uploaded) {
      throw new Error('upload failed');
    }
    return { hash, uploadedUrl: uploaded.accessURL };
  }
});

export default defineTool({
  manifest: {
    pluginId: 'localWorkerdDemo',
    version: '0.1.0',
    versionDescription: { en: 'Initial version', 'zh-CN': '初始版本' },
    name: { en: 'Local Workerd Demo', 'zh-CN': '本地 Workerd 示例' },
    description: { en: 'Demo tool for local workerd runner', 'zh-CN': '本地 Workerd 运行器示例' },
    tags: ['tools']
  },
  secretSchema,
  handler
});
`;

describe('coworkerd-local-runner', () => {
  it('verifies and executes a valid plugin in local workerd including streaming and uploadFile', async () => {
    const pluginDir = await makeTempPlugin(VALID_PLUGIN_SOURCE);
    const uploadDir = path.join(pluginDir, 'uploads');

    const verify = await verifyCoworkerdCompatibility({
      entry: path.join(pluginDir, 'index.ts'),
      bundledInput: false
    });
    expect(verify.ok).toBe(true);
    expect(verify.errors).toEqual([]);
    expect(verify.bundleBytes).toBeGreaterThan(0);
    expect(verify.loadDurationMs).toBeGreaterThanOrEqual(0);

    const runner = await startLocalCoworkerdRunner({
      entry: path.join(pluginDir, 'index.ts'),
      bundledInput: false,
      uploadDir
    });

    try {
      const systemVar = createDebugSystemVar(
        {
          entryDir: pluginDir,
          indexPath: path.join(pluginDir, 'index.ts'),
          type: 'tool',
          pluginId: 'localWorkerdDemo',
          version: '0.1.0',
          name: 'Local Workerd Demo',
          description: 'Demo',
          secretSchema: {},
          isToolSet: false,
          tools: []
        },
        'tool'
      );

      const result = await runner.invoke({
        pluginId: 'localWorkerdDemo',
        input: { text: 'hello-coworkerd' },
        systemVar
      });

      expect(result.error).toBeUndefined();
      expect(result.response).toMatchObject({
        hash: expect.stringMatching(/^[a-f0-9]{64}$/),
        uploadedUrl: expect.stringContaining('hello.txt')
      });
      expect(result.streamMessages).toEqual(
        expect.arrayContaining([
          { type: 'stream', data: { type: 'answer', content: 'working:hello-coworkerd' } },
          expect.objectContaining({ type: 'response' })
        ])
      );

      const uploadedFiles = await fs.readdir(uploadDir);
      expect(uploadedFiles.some((name) => name.endsWith('hello.txt'))).toBe(true);
    } finally {
      await runner.close();
    }
  }, 30_000);

  it('rejects unsupported static Node builtins at build time', async () => {
    const pluginDir = await makeTempPlugin(`
      import fs from 'node:fs';
      import { createToolHandler, defineTool } from '@fastgpt-plugin/sdk-factory';
      import z from 'zod';
      export default defineTool({
        pluginId: 'badFs',
        version: '0.1.0',
        name: { en: 'Bad FS' },
        description: { en: 'Uses node:fs' },
        icon: 'icon.svg',
        tags: ['tools'],
        handler: createToolHandler({
          inputSchema: z.object({}),
          outputSchema: z.object({ exists: z.boolean() }),
          handler: async () => ({ exists: fs.existsSync('/tmp') })
        })
      });
    `);

    const verify = await verifyCoworkerdCompatibility({
      entry: path.join(pluginDir, 'index.ts'),
      bundledInput: false
    });
    expect(verify.ok).toBe(false);
    expect(verify.errors[0]).toContain('node:fs');
  }, 20_000);

  it('catches runtime missing node:* module (e.g. node:quic via createRequire) during local workerd Trial Load', async () => {
    const pluginDir = await makeTempPlugin(`
      import { createRequire } from 'node:module';
      import { createToolHandler, defineTool } from '@fastgpt-plugin/sdk-factory';
      import z from 'zod';
      const req = createRequire(import.meta.url);
      const quic = req('node:quic');
      export default defineTool({
        pluginId: 'badQuic',
        version: '0.1.0',
        name: { en: 'Bad Quic' },
        description: { en: 'Requires unavailable node:quic at top level' },
        icon: 'icon.svg',
        tags: ['tools'],
        handler: createToolHandler({
          inputSchema: z.object({}),
          outputSchema: z.object({ ok: z.boolean() }),
          handler: async () => ({ ok: Boolean(quic) })
        })
      });
    `);

    const verify = await verifyCoworkerdCompatibility({
      entry: path.join(pluginDir, 'index.ts'),
      bundledInput: false
    });
    expect(verify.ok).toBe(false);
    expect(verify.errors[0]).toContain('node:quic');
  }, 20_000);

  it('supports node:perf_hooks via createRequire at default 2026-11-29 compatibility date', async () => {
    const pluginDir = await makeTempPlugin(`
      import { createRequire } from 'node:module';
      import { createToolHandler, defineTool } from '@fastgpt-plugin/sdk-factory';
      import z from 'zod';
      const req = createRequire(import.meta.url);
      const perf = req('node:perf_hooks');
      export default defineTool({
        pluginId: 'okPerfHooks',
        version: '0.1.0',
        name: { en: 'OK Perf Hooks' },
        description: { en: 'Requires node:perf_hooks at top level' },
        icon: 'icon.svg',
        tags: ['tools'],
        handler: createToolHandler({
          inputSchema: z.object({}),
          outputSchema: z.object({ now: z.number() }),
          handler: async () => ({ now: perf.performance.now() })
        })
      });
    `);

    const verify = await verifyCoworkerdCompatibility({
      entry: path.join(pluginDir, 'index.ts'),
      bundledInput: false
    });
    expect(verify.ok).toBe(true);
    expect(verify.errors).toEqual([]);
  }, 20_000);

  it('catches top-level throws during local workerd Trial Load', async () => {
    const pluginDir = await makeTempPlugin(`
      import { createToolHandler, defineTool } from '@fastgpt-plugin/sdk-factory';
      import z from 'zod';
      throw new Error('top level boom');
      export default defineTool({
        pluginId: 'topThrow',
        version: '0.1.0',
        name: { en: 'Top Throw' },
        description: { en: 'Throws at module load' },
        icon: 'icon.svg',
        tags: ['tools'],
        handler: createToolHandler({
          inputSchema: z.object({}),
          outputSchema: z.object({}),
          handler: async () => ({})
        })
      });
    `);

    const verify = await verifyCoworkerdCompatibility({
      entry: path.join(pluginDir, 'index.ts'),
      bundledInput: false
    });
    expect(verify.ok).toBe(false);
    expect(verify.errors[0]).toContain('top level boom');
  }, 20_000);

  it('integrates with checkBuildOutput(..., { runtime: "coworkerd" })', async () => {
    const repoFixtureRoot = path.resolve(process.cwd(), '../../test/fixtures/tools');
    const pluginDir = await fs.mkdtemp(path.join(repoFixtureRoot, '.coworkerd-check-'));
    tempDirs.push(pluginDir);
    await fs.writeFile(path.join(pluginDir, 'index.ts'), VALID_PLUGIN_SOURCE, 'utf8');
    await fs.writeFile(path.join(pluginDir, 'logo.svg'), '<svg/>', 'utf8');

    const distDir = path.join(pluginDir, 'dist');
    await buildPluginPackage({
      entry: pluginDir,
      output: distDir,
      minify: false,
      format: 'esm'
    });

    const result = await checkBuildOutput({
      entry: pluginDir,
      output: distDir,
      runtime: 'coworkerd'
    });

    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.coworkerd?.bundleBytes).toBeGreaterThan(0);
    expect(result.coworkerd?.loadDurationMs).toBeGreaterThanOrEqual(0);
  }, 30_000);

  it('omits redundant nodejs_compat flag only when both target and workerd compatibility dates are >= 2026-08-04', () => {
    expect(resolveLocalCompatibilityFlags('2026-11-29', '2026-12-16')).toEqual([]);
    expect(resolveLocalCompatibilityFlags('2026-08-04', '2026-08-04')).toEqual([]);
    expect(resolveLocalCompatibilityFlags('2026-08-03', '2026-12-16')).toEqual(['nodejs_compat']);
    expect(resolveLocalCompatibilityFlags('2026-11-29', '2026-07-01')).toEqual(['nodejs_compat']);
    expect(resolveLocalCompatibilityFlags('2026-11-29', undefined)).toEqual(['nodejs_compat']);
  });

  it('enables trustBrowserCas TLS options for outbound internet access in local workerd capnp config', () => {
    const config = buildWorkerdCapnpConfig({
      port: 8787,
      compatibilityDate: '2026-11-29',
      compatibilityFlags: []
    });
    expect(config).toContain(
      '(name = "internet", network = (allow = ["public", "private"], tlsOptions = (trustBrowserCas = true)))'
    );
  });
});
