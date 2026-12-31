import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PluginTypeEnum } from '@domain/entities/plugin-base.entity';
import type { PluginStreamMessageType } from '@domain/value-objects/plugin-stream.vo';
import { successResult } from '@domain/value-objects/result.vo';
import type { StreamData } from '@domain/value-objects/stream.vo';

const tempRoots: string[] = [];
const originalSdkFactoryPath = process.env.FASTGPT_PLUGIN_SDK_FACTORY_PATH;

async function setupRuntimeWorkspace() {
  const tempRoot = await realpath(
    await mkdtemp(path.join(os.tmpdir(), 'fastgpt-lifecycle-e2e-'))
  );
  tempRoots.push(tempRoot);
  const cacheRoot = path.join(tempRoot, 'cache');
  const workspaceSdkRoot = await realpath(path.resolve(process.cwd(), 'sdk/factory'));
  const workspaceZodRoot = await realpath(
    path.resolve(process.cwd(), 'sdk/factory/node_modules/zod')
  );

  await mkdir(path.join(cacheRoot, 'node_modules'), { recursive: true });
  await symlink(workspaceZodRoot, path.join(cacheRoot, 'node_modules', 'zod'), 'dir');

  process.env.FASTGPT_PLUGIN_SDK_FACTORY_PATH = workspaceSdkRoot;
  vi.doMock('@infrastructure/env', async (importOriginal) => {
    const actual = (await importOriginal()) as { env: Record<string, unknown> };
    return {
      ...actual,
      env: {
        ...actual.env,
        LOCAL_FILE_BASE_PATH: cacheRoot,
        POOL_SERVICE_POD_STARTUP_TIMEOUT: 5_000,
        POOL_SERVICE_POD_TERMINATION_GRACE_PERIOD: 2_000
      }
    };
  });

  const [
    { ensureSdkFactoryRuntimeDependencyAtRoot },
    { LocalPoolPluginRuntimeManager },
    { PluginPod }
  ] = await Promise.all([
    import('./sdk-factory-runtime'),
    import('./local-pool-runtime.driver'),
    import('./pod')
  ]);

  await ensureSdkFactoryRuntimeDependencyAtRoot({ runtimeRoot: cacheRoot });

  return {
    cacheRoot,
    LocalPoolPluginRuntimeManager,
    PluginPod
  };
}

function createFakeManagerDeps(
  pluginEntries: Record<string, { path: string; type: 'tool' | 'moderation' | 'externalDataset' }>
) {
  const redisStore = new Map<string, string>();
  const redisClient = {
    getClient: {
      get: vi.fn(async (key: string) => redisStore.get(key) ?? null),
      set: vi.fn(async (key: string, value: string, mode?: string) => {
        if (mode === 'NX' && redisStore.has(key)) {
          return null;
        }
        redisStore.set(key, value);
        return 'OK';
      })
    }
  };
  const pluginRuntimeConfigModel = {
    findOne: vi.fn(() => ({
      lean: vi.fn(async () => ({
        config: {
          minPods: 0,
          maxPods: 2,
          podTimeout: 10_000,
          maxConcurrentRequestsPerPod: 4
        }
      }))
    })),
    updateOne: vi.fn(async () => {}),
    deleteOne: vi.fn(async () => {})
  };
  const mongoClient = {
    getModel: vi.fn(() => pluginRuntimeConfigModel)
  };
  const pluginRepo = {
    getPluginById: vi.fn(async ({ pluginId, version, etag }: { pluginId: string; version: string; etag: string }) => {
      const entry = pluginEntries[pluginId];
      if (!entry) {
        throw new Error(`Missing test plugin entry: ${pluginId}`);
      }
      return successResult({
        info: {
          pluginId,
          version,
          etag,
          type:
            entry.type === 'moderation'
              ? PluginTypeEnum.moderation
              : entry.type === 'externalDataset'
                ? PluginTypeEnum.externalDataset
                : PluginTypeEnum.tool,
          name: { en: pluginId },
          icon: 'logo.svg',
          description: { en: pluginId }
        },
        indexFile: {},
        entryFilePath: entry.path
      });
    })
  };

  return { mongoClient, redisClient, pluginRepo };
}

async function collectStreamMessages(
  stream: StreamData<PluginStreamMessageType>
): Promise<PluginStreamMessageType[]> {
  const messages: PluginStreamMessageType[] = [];
  await stream.consume((chunk) => {
    messages.push(chunk);
  });
  return messages;
}

describe.skipIf(process.platform === 'win32')('localPool plugin lifecycle E2E', () => {
  afterEach(async () => {
    if (originalSdkFactoryPath === undefined) {
      delete process.env.FASTGPT_PLUGIN_SDK_FACTORY_PATH;
    } else {
      process.env.FASTGPT_PLUGIN_SDK_FACTORY_PATH = originalSdkFactoryPath;
    }
    vi.doUnmock('@infrastructure/env');
    vi.resetModules();
    await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('runs startup once per Pod, strips systemVar, isolates tenants by teamId, and runs shutdown on teardown', async () => {
    const { cacheRoot, LocalPoolPluginRuntimeManager, PluginPod } = await setupRuntimeWorkspace();
    const pluginDir = path.join(cacheRoot, 'plugin', 'lifecycle-tool', '1.0.0', 'etag-1');
    const pluginPath = path.join(pluginDir, 'index.mjs');
    await mkdir(pluginDir, { recursive: true });
    await writeFile(
      pluginPath,
      [
        `import z from 'zod';`,
        `import { defineTool } from '@fastgpt-plugin/sdk-factory';`,
        `let startupCount = 0;`,
        `export default defineTool({`,
        `  manifest: {`,
        `    pluginId: 'lifecycle-tool',`,
        `    version: '1.0.0',`,
        `    name: { en: 'Lifecycle Tool' },`,
        `    description: { en: 'Lifecycle Tool' }`,
        `  },`,
        `  startup: async () => {`,
        `    startupCount += 1;`,
        `    return { pid: process.pid, startupCount, tag: 'warm-tool' };`,
        `  },`,
        `  shutdown: async (appState) => {`,
        `    process.stdout.write('SHUTDOWN_TOOL:' + appState.tag + ':' + appState.pid + '\\n');`,
        `  },`,
        `  handler: {`,
        `    inputSchema: z.object({ label: z.string() }),`,
        `    outputSchema: z.object({`,
        `      pid: z.number(),`,
        `      startupCount: z.number(),`,
        `      tag: z.string(),`,
        `      label: z.string(),`,
        `      systemVarKeys: z.array(z.string()),`,
        `      usageId: z.string().optional(),`,
        `      chatUsageId: z.string().optional()`,
        `    }),`,
        `    handler: async (input, ctx) => ({`,
        `      pid: ctx.appState.pid,`,
        `      startupCount: ctx.appState.startupCount,`,
        `      tag: ctx.appState.tag,`,
        `      label: input.label,`,
        `      systemVarKeys: Object.keys(ctx.systemVar).sort(),`,
        `      usageId: ctx.systemVar.usageId,`,
        `      chatUsageId: ctx.systemVar.chat?.usageId`,
        `    })`,
        `  }`,
        `});`
      ].join('\n'),
      'utf8'
    );

    (LocalPoolPluginRuntimeManager as any).instance = undefined;
    const deps = createFakeManagerDeps({
      'lifecycle-tool': { path: pluginPath, type: 'tool' }
    });
    const manager = LocalPoolPluginRuntimeManager.getInstance(deps as any);
    const uniqueId = { pluginId: 'lifecycle-tool', version: '1.0.0', etag: 'etag-1' };

    try {
      const [, regErr] = await manager.register(uniqueId);
      expect(regErr).toBeNull();

      const invokeTool = async (label: string, source: string, teamId?: string) => {
        const [stream, err] = await manager.invoke<'run', unknown, PluginStreamMessageType, true>({
          uniqueId,
          eventName: 'run',
          payload: {
            input: { label },
            systemVar: {
              app: { id: 'app-1', name: 'App' },
              chat: { chatId: 'chat-1', usageId: 'chat-usage-1' },
              invokeToken: 'must-not-reach-pod',
              teamId: teamId ?? 'team-sys',
              time: '2026-01-01T00:00:00.000Z',
              usageId: 'root-usage-1'
            }
          },
          returnStream: true,
          options: {
            source,
            ...(teamId ? { teamId } : {})
          }
        });
        expect(err).toBeNull();
        const messages = await collectStreamMessages(stream!);
        const responseMsg = messages.find((m) => m.type === 'response');
        return responseMsg?.data as {
          pid: number;
          startupCount: number;
          tag: string;
          label: string;
          systemVarKeys: string[];
          usageId?: string;
          chatUsageId?: string;
        };
      };

      // 1. System source reuses the same Pod and strips invokeToken/teamId
      const sys1 = await invokeTool('s1', 'system');
      const sys2 = await invokeTool('s2', 'system');
      expect(sys1.startupCount).toBe(1);
      expect(sys2.startupCount).toBe(1);
      expect(sys1.pid).toBe(sys2.pid);
      expect(sys1.tag).toBe('warm-tool');
      expect(sys1.systemVarKeys).not.toContain('invokeToken');
      expect(sys1.systemVarKeys).not.toContain('teamId');
      expect(sys1.usageId).toBe('root-usage-1');
      expect(sys1.chatUsageId).toBe('chat-usage-1');

      // 2. Non-system tenants get physically distinct OS processes, while same tenant reuses its own Pod
      const teamA1 = await invokeTool('a1', 'team:team-a', 'team-a');
      const teamA2 = await invokeTool('a2', 'team:team-a', 'team-a');
      const teamB1 = await invokeTool('b1', 'team:team-b', 'team-b');
      expect(teamA1.pid).toBe(teamA2.pid);
      expect(teamA1.pid).not.toBe(teamB1.pid);
      expect(teamA1.pid).not.toBe(sys1.pid);
      expect(teamB1.pid).not.toBe(sys1.pid);

      // 3. Direct PluginPod teardown runs shutdown(appState) via host.shutdown before SIGTERM
      const stdoutChunks: string[] = [];
      let resolveExit!: (payload: { signal: string | null }) => void;
      const exited = new Promise<{ signal: string | null }>((resolve) => {
        resolveExit = resolve;
      });
      const pod = new PluginPod('e2e-shutdown-pod', {
        pluginPath,
        podTimeout: 5_000,
        maxRequests: 10,
        maxConcurrentRequests: 1,
        terminationGracePeriod: 2_000,
        startupTimeoutMs: 5_000,
        pluginPermissions: [],
        getInvokeSession: () => undefined,
        callbacks: {
          onStdout: (chunk) => stdoutChunks.push(chunk),
          onExit: ({ signal }) => resolveExit({ signal })
        }
      });
      await pod.start();
      pod.kill('SIGTERM');
      const exit = await exited;
      expect(stdoutChunks.join('')).toContain('SHUTDOWN_TOOL:warm-tool:');
      expect(exit.signal).toBe('SIGTERM');
    } finally {
      await manager.shutdown();
    }
  }, 20_000);

  it('supports defineModeration startup/check with stripped systemVar and rejects startup failure cleanly', async () => {
    const { cacheRoot, LocalPoolPluginRuntimeManager } = await setupRuntimeWorkspace();

    const modDir = path.join(cacheRoot, 'plugin', 'lifecycle-mod', '1.0.0', 'etag-mod');
    const modPath = path.join(modDir, 'index.mjs');
    const failDir = path.join(cacheRoot, 'plugin', 'failing-tool', '1.0.0', 'etag-fail');
    const failPath = path.join(failDir, 'index.mjs');
    await Promise.all([
      mkdir(modDir, { recursive: true }),
      mkdir(failDir, { recursive: true })
    ]);

    await writeFile(
      modPath,
      [
        `import { defineModeration, defineModerationManifest } from '@fastgpt-plugin/sdk-factory';`,
        `export default defineModeration({`,
        `  manifest: defineModerationManifest({`,
        `    pluginId: 'lifecycle-mod',`,
        `    version: '1.0.0',`,
        `    name: { en: 'Lifecycle Mod', 'zh-CN': '生命周期审查' },`,
        `    description: { en: 'Lifecycle Mod', 'zh-CN': '生命周期审查' },`,
        `    meta: { provider: 'e2e-dict' }`,
        `  }),`,
        `  startup: async () => ({ banned: ['blocked-term'] }),`,
        `  provider: {`,
        `    name: 'e2e-dict',`,
        `    check: async (input, ctx) => {`,
        `      if ('invokeToken' in ctx.systemVar || 'teamId' in ctx.systemVar) {`,
        `        throw new Error('control-plane fields leaked into moderation systemVar');`,
        `      }`,
        `      const matched = ctx.appState.banned.find((w) => input.content.includes(w));`,
        `      if (matched) {`,
        `        return { verdict: 'block', hits: [{ label: 'other', providerLabel: 'e2e', keywords: [matched] }] };`,
        `      }`,
        `      return { verdict: 'pass', hits: [] };`,
        `    }`,
        `  }`,
        `});`
      ].join('\n'),
      'utf8'
    );

    await writeFile(
      failPath,
      [
        `import z from 'zod';`,
        `import { defineTool } from '@fastgpt-plugin/sdk-factory';`,
        `export default defineTool({`,
        `  manifest: {`,
        `    pluginId: 'failing-tool',`,
        `    version: '1.0.0',`,
        `    name: { en: 'Failing Tool' },`,
        `    description: { en: 'Failing Tool' }`,
        `  },`,
        `  startup: async () => {`,
        `    throw new Error('seed data unavailable');`,
        `  },`,
        `  handler: {`,
        `    inputSchema: z.object({}),`,
        `    outputSchema: z.object({ ok: z.boolean() }),`,
        `    handler: async () => ({ ok: true })`,
        `  }`,
        `});`
      ].join('\n'),
      'utf8'
    );

    (LocalPoolPluginRuntimeManager as any).instance = undefined;
    const deps = createFakeManagerDeps({
      'lifecycle-mod': { path: modPath, type: 'moderation' },
      'failing-tool': { path: failPath, type: 'tool' }
    });
    const manager = LocalPoolPluginRuntimeManager.getInstance(deps as any);

    const modUniqueId = { pluginId: 'lifecycle-mod', version: '1.0.0', etag: 'etag-mod' };
    const failUniqueId = { pluginId: 'failing-tool', version: '1.0.0', etag: 'etag-fail' };

    try {
      await manager.register(modUniqueId);
      await manager.register(failUniqueId);

      // Moderation check works end-to-end with startup appState + stripped systemVar
      const [modStream, modErr] = await manager.invoke<
        'check',
        unknown,
        PluginStreamMessageType,
        true
      >({
        uniqueId: modUniqueId,
        eventName: 'check',
        payload: {
          input: { content: 'text with blocked-term inside' },
          systemVar: {
            app: { id: 'app-1', name: 'App' },
            chat: { chatId: 'chat-1' },
            invokeToken: 'secret-token',
            teamId: 'team-x',
            time: '2026-01-01T00:00:00.000Z'
          }
        },
        returnStream: true,
        options: { source: 'system' }
      });

      expect(modErr).toBeNull();
      const modMessages = await collectStreamMessages(modStream!);
      expect(modMessages[0]).toMatchObject({
        type: 'response',
        data: {
          verdict: 'block',
          keywords: ['blocked-term'],
          provider: 'e2e-dict'
        }
      });

      // Failing startup trips the 3-strike circuit breaker and refuses invocations
      const [, failErr] = await manager.invoke<'run', unknown, PluginStreamMessageType, true>({
        uniqueId: failUniqueId,
        eventName: 'run',
        payload: { input: {}, systemVar: {} },
        returnStream: true,
        options: { source: 'system' }
      });
      expect(failErr).not.toBeNull();
      expect(failErr?.reason.en).toContain(
        'Pod startup failed 3 times consecutively; pod creation has been disabled'
      );
    } finally {
      await manager.shutdown();
    }
  }, 20_000);

  it('supports defineExternalDataset startup/search/validate/listDatasets/getDocument with stripped systemVar and graceful shutdown', async () => {
    const { cacheRoot, LocalPoolPluginRuntimeManager, PluginPod } = await setupRuntimeWorkspace();
    const extDir = path.join(cacheRoot, 'plugin', 'lifecycle-ext', '1.0.0', 'etag-ext');
    const extPath = path.join(extDir, 'index.mjs');
    await mkdir(extDir, { recursive: true });

    await writeFile(
      extPath,
      [
        `import z from 'zod';`,
        `import { defineExternalDataset, defineExternalDatasetManifest } from '@fastgpt-plugin/sdk-factory';`,
        `export default defineExternalDataset({`,
        `  manifest: defineExternalDatasetManifest({`,
        `    pluginId: 'lifecycle-ext',`,
        `    version: '1.0.0',`,
        `    name: { en: 'Lifecycle Ext', 'zh-CN': '生命周期外部库' },`,
        `    description: { en: 'Lifecycle Ext', 'zh-CN': '生命周期外部库' },`,
        `    meta: { provider: 'e2e-ext' }`,
        `  }),`,
        `  secretSchema: z.object({ apiKey: z.string().min(1) }),`,
        `  startup: async () => ({ tag: 'warm-ext-pod' }),`,
        `  shutdown: async (appState) => {`,
        `    process.stdout.write('SHUTDOWN_EXT:' + appState.tag + '\\n');`,
        `  },`,
        `  provider: {`,
        `    search: async (input, ctx) => {`,
        `      if ('invokeToken' in ctx.systemVar || 'teamId' in ctx.systemVar) {`,
        `        throw new Error('control-plane fields leaked into externalDataset systemVar');`,
        `      }`,
        `      return {`,
        `        chunks: [{ id: 'c1', documentId: 'doc-1', content: ctx.appState.tag + ':' + ctx.remoteDatasetId + ':' + input.query, score: 0.92 }]`,
        `      };`,
        `    },`,
        `    validate: async (ctx) => ({ ok: true, message: ctx.appState.tag + ':' + ctx.secrets.apiKey }),`,
        `    listDatasets: async () => ({ datasets: [{ id: 'rd-1', name: 'Remote KB' }], hasMore: false }),`,
        `    getDocument: async (input, ctx) => ({`,
        `      kind: 'text',`,
        `      documentId: input.documentId,`,
        `      content: ctx.appState.tag + ':' + ctx.remoteDatasetId + ':' + input.documentId`,
        `    })`,
        `  }`,
        `});`
      ].join('\n'),
      'utf8'
    );

    (LocalPoolPluginRuntimeManager as any).instance = undefined;
    const deps = createFakeManagerDeps({
      'lifecycle-ext': { path: extPath, type: 'externalDataset' }
    });
    const manager = LocalPoolPluginRuntimeManager.getInstance(deps as any);
    const uniqueId = { pluginId: 'lifecycle-ext', version: '1.0.0', etag: 'etag-ext' };
    const fullSystemVar = {
      app: { id: 'app-1', name: 'App' },
      chat: { chatId: 'chat-1' },
      invokeToken: 'must-be-stripped',
      teamId: 'team-x',
      time: '2026-01-01T00:00:00.000Z'
    };

    try {
      const [, regErr] = await manager.register(uniqueId);
      expect(regErr).toBeNull();

      const [searchStream, searchErr] = await manager.invoke<
        'search',
        unknown,
        PluginStreamMessageType,
        true
      >({
        uniqueId,
        eventName: 'search',
        payload: {
          input: { query: 'hello' },
          remoteDatasetId: 'rd-1',
          secrets: { apiKey: 'secret-1' },
          systemVar: fullSystemVar
        },
        returnStream: true,
        options: { source: 'system' }
      });
      expect(searchErr).toBeNull();
      const searchMsgs = await collectStreamMessages(searchStream!);
      expect(searchMsgs[0]).toMatchObject({
        type: 'response',
        data: {
          chunks: [{ id: 'c1', documentId: 'doc-1', content: 'warm-ext-pod:rd-1:hello', score: 0.92 }]
        }
      });

      const [valStream, valErr] = await manager.invoke<
        'validate',
        unknown,
        PluginStreamMessageType,
        true
      >({
        uniqueId,
        eventName: 'validate',
        payload: {
          remoteDatasetId: 'rd-1',
          secrets: { apiKey: 'secret-1' },
          systemVar: fullSystemVar
        },
        returnStream: true,
        options: { source: 'system' }
      });
      expect(valErr).toBeNull();
      const valMsgs = await collectStreamMessages(valStream!);
      expect(valMsgs[0]).toMatchObject({
        type: 'response',
        data: { ok: true, message: 'warm-ext-pod:secret-1' }
      });

      const [listStream, listErr] = await manager.invoke<
        'listDatasets',
        unknown,
        PluginStreamMessageType,
        true
      >({
        uniqueId,
        eventName: 'listDatasets',
        payload: {
          input: { page: 1, pageSize: 10 },
          secrets: { apiKey: 'secret-1' },
          systemVar: fullSystemVar
        },
        returnStream: true,
        options: { source: 'system' }
      });
      expect(listErr).toBeNull();
      const listMsgs = await collectStreamMessages(listStream!);
      expect(listMsgs[0]).toMatchObject({
        type: 'response',
        data: { datasets: [{ id: 'rd-1', name: 'Remote KB' }], hasMore: false }
      });

      const [docStream, docErr] = await manager.invoke<
        'getDocument',
        unknown,
        PluginStreamMessageType,
        true
      >({
        uniqueId,
        eventName: 'getDocument',
        payload: {
          input: { documentId: 'doc-1' },
          remoteDatasetId: 'rd-1',
          secrets: { apiKey: 'secret-1' },
          systemVar: fullSystemVar
        },
        returnStream: true,
        options: { source: 'system' }
      });
      expect(docErr).toBeNull();
      const docMsgs = await collectStreamMessages(docStream!);
      expect(docMsgs[0]).toMatchObject({
        type: 'response',
        data: { kind: 'text', documentId: 'doc-1', content: 'warm-ext-pod:rd-1:doc-1' }
      });

      // Verify direct Pod graceful shutdown invokes shutdown(appState)
      const stdoutChunks: string[] = [];
      let resolveExit!: (payload: { signal: string | null }) => void;
      const exited = new Promise<{ signal: string | null }>((resolve) => {
        resolveExit = resolve;
      });
      const pod = new PluginPod('e2e-ext-shutdown-pod', {
        pluginPath: extPath,
        podTimeout: 5_000,
        maxRequests: 10,
        maxConcurrentRequests: 1,
        terminationGracePeriod: 2_000,
        startupTimeoutMs: 5_000,
        pluginPermissions: [],
        getInvokeSession: () => undefined,
        callbacks: {
          onStdout: (chunk) => stdoutChunks.push(chunk),
          onExit: ({ signal }) => resolveExit({ signal })
        }
      });
      await pod.start();
      pod.kill('SIGTERM');
      const exit = await exited;
      expect(stdoutChunks.join('')).toContain('SHUTDOWN_EXT:warm-ext-pod');
      expect(exit.signal).toBe('SIGTERM');
    } finally {
      await manager.shutdown();
    }
  }, 20_000);
});
