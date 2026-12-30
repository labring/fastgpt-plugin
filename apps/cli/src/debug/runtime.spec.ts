import { defineTool } from '@fastgpt-plugin/sdk-factory';
import { afterEach, describe, expect, it, vi } from 'vitest';
import z from 'zod';

import { createLocalDebugRuntime, setCurrentLocalDebugRuntime } from './runtime';

describe('LocalDebugRuntime lifecycle handling', () => {
  const previousRuntimeMode = process.env.RUNTIME_MODE;

  afterEach(() => {
    setCurrentLocalDebugRuntime(undefined);
    if (previousRuntimeMode === undefined) {
      delete process.env.RUNTIME_MODE;
    } else {
      process.env.RUNTIME_MODE = previousRuntimeMode;
    }
  });

  it('rejects waitUntilReady immediately when plugin startup fails', async () => {
    const runtime = createLocalDebugRuntime();
    setCurrentLocalDebugRuntime(runtime);
    process.env.RUNTIME_MODE = 'dev';

    defineTool({
      manifest: {
        pluginId: 'debug-startup-fail',
        version: '1.0.0',
        name: { en: 'Fail', 'zh-CN': '失败' },
        description: { en: 'Fail', 'zh-CN': '失败' },
        tags: ['tools']
      },
      startup: async () => {
        throw new Error('debug startup exploded');
      },
      handler: {
        inputSchema: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        handler: async () => ({ ok: true })
      }
    });

    await expect(runtime.waitUntilReady()).rejects.toThrow('debug startup exploded');
  });

  it('dispatches host.shutdown and closes channels on runtime.shutdown()', async () => {
    const runtime = createLocalDebugRuntime();
    setCurrentLocalDebugRuntime(runtime);
    process.env.RUNTIME_MODE = 'dev';

    const shutdownSpy = vi.fn(async (_state: Readonly<{ ready: boolean }>) => {});

    defineTool({
      manifest: {
        pluginId: 'debug-shutdown-ok',
        version: '1.0.0',
        name: { en: 'Shutdown', 'zh-CN': '关闭' },
        description: { en: 'Shutdown', 'zh-CN': '关闭' },
        tags: ['tools']
      },
      startup: async () => ({ ready: true }),
      shutdown: shutdownSpy,
      handler: {
        inputSchema: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        handler: async () => ({ ok: true })
      }
    });

    await runtime.waitUntilReady();
    await runtime.shutdown({ reason: 'unit_test' });

    expect(shutdownSpy).toHaveBeenCalledTimes(1);
    expect(shutdownSpy).toHaveBeenCalledWith({ ready: true });
  });

  it('rejects waitUntilReady with a timeout error when plugin never reports ready', async () => {
    const runtime = createLocalDebugRuntime();

    await expect(runtime.waitUntilReady(30)).rejects.toThrow(
      'Local debug plugin did not become ready within 30ms'
    );
  });
});
