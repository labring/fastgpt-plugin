import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  PluginChannelClientMethod,
  PluginChannelHostMethod,
  type PluginChannelRequestHandler
} from '@infrastructure/plugin/plugin-runtime/ports/channel';

const { createCurrentProcessPluginChannelMock } = vi.hoisted(() => ({
  createCurrentProcessPluginChannelMock: vi.fn(() => ({
    notify: vi.fn(async () => {}),
    setRequestHandler: vi.fn(),
    onClose: vi.fn(() => () => {})
  }))
}));

vi.mock('@infrastructure/plugin/plugin-runtime/drivers/channel/ipc', () => ({
  createCurrentProcessPluginChannel: createCurrentProcessPluginChannelMock
}));

import {
  PLUGIN_BUILD_GUARD_GLOBAL_KEY,
  PluginFactory,
  type PluginLifecycleHooks,
  resolvePluginIpcTimeoutMs
} from './plugin-factory';

class TestPluginFactory<TStartup = undefined> extends PluginFactory<TStartup> {
  public getPluginType() {
    return 'tool' as const;
  }

  public constructor(lifecycle?: PluginLifecycleHooks<TStartup>) {
    super(lifecycle);
  }

  public readAppState() {
    return this.getAppState();
  }

  public triggerShutdown() {
    return this.runShutdown();
  }
}

describe('resolvePluginIpcTimeoutMs', () => {
  it('returns parsed positive number when PLUGIN_IPC_TIMEOUT_MS is valid', () => {
    expect(resolvePluginIpcTimeoutMs('120000')).toBe(120000);
    expect(resolvePluginIpcTimeoutMs('45000')).toBe(45000);
  });

  it('returns undefined when unset, non-numeric, non-finite, or non-positive', () => {
    expect(resolvePluginIpcTimeoutMs(undefined)).toBeUndefined();
    expect(resolvePluginIpcTimeoutMs('')).toBeUndefined();
    expect(resolvePluginIpcTimeoutMs('abc')).toBeUndefined();
    expect(resolvePluginIpcTimeoutMs('Infinity')).toBeUndefined();
    expect(resolvePluginIpcTimeoutMs('0')).toBeUndefined();
    expect(resolvePluginIpcTimeoutMs('-1000')).toBeUndefined();
  });
});

describe('PluginFactory localPool IPC timeout configuration', () => {
  const previousRuntimeMode = process.env.RUNTIME_MODE;
  const previousTimeout = process.env.PLUGIN_IPC_TIMEOUT_MS;

  afterEach(() => {
    createCurrentProcessPluginChannelMock.mockClear();
    if (previousRuntimeMode === undefined) {
      delete process.env.RUNTIME_MODE;
    } else {
      process.env.RUNTIME_MODE = previousRuntimeMode;
    }
    if (previousTimeout === undefined) {
      delete process.env.PLUGIN_IPC_TIMEOUT_MS;
    } else {
      process.env.PLUGIN_IPC_TIMEOUT_MS = previousTimeout;
    }
  });

  it('passes defaultTimeoutMs to createCurrentProcessPluginChannel when PLUGIN_IPC_TIMEOUT_MS is set', async () => {
    process.env.RUNTIME_MODE = 'localPool';
    process.env.PLUGIN_IPC_TIMEOUT_MS = '120000';

    const factory = new TestPluginFactory();
    await new Promise((resolve) => setImmediate(resolve));
    await factory.triggerShutdown();

    expect(createCurrentProcessPluginChannelMock).toHaveBeenCalledWith({
      defaultTimeoutMs: 120000
    });
  });

  it('falls back to channel default options when PLUGIN_IPC_TIMEOUT_MS is invalid or unset', async () => {
    process.env.RUNTIME_MODE = 'localPool';
    process.env.PLUGIN_IPC_TIMEOUT_MS = '0';

    const factory = new TestPluginFactory();
    await new Promise((resolve) => setImmediate(resolve));
    await factory.triggerShutdown();

    expect(createCurrentProcessPluginChannelMock).toHaveBeenCalledWith(undefined);
  });
});

describe('PluginFactory lifecycle hooks and build guard', () => {
  const previousRuntimeMode = process.env.RUNTIME_MODE;

  afterEach(() => {
    createCurrentProcessPluginChannelMock.mockClear();
    delete (globalThis as Record<string, unknown>)[PLUGIN_BUILD_GUARD_GLOBAL_KEY];
    vi.restoreAllMocks();
    if (previousRuntimeMode === undefined) {
      delete process.env.RUNTIME_MODE;
    } else {
      process.env.RUNTIME_MODE = previousRuntimeMode;
    }
  });

  it('skips channel initialization and startup when build guard is active even with RUNTIME_MODE set', async () => {
    process.env.RUNTIME_MODE = 'localPool';
    (globalThis as Record<string, unknown>)[PLUGIN_BUILD_GUARD_GLOBAL_KEY] = true;

    const startup = vi.fn(async () => ({ ready: true }));
    new TestPluginFactory({ startup });
    await new Promise((resolve) => setImmediate(resolve));

    expect(createCurrentProcessPluginChannelMock).not.toHaveBeenCalled();
    expect(startup).not.toHaveBeenCalled();
  });

  it('blocks client.ready until startup completes and executes shutdown idempotently via host.shutdown', async () => {
    process.env.RUNTIME_MODE = 'localPool';

    let capturedRequestHandler: PluginChannelRequestHandler<'client'> | null = null;
    const notifyMock = vi.fn(async () => {});
    createCurrentProcessPluginChannelMock.mockReturnValueOnce({
      notify: notifyMock,
      setRequestHandler: vi.fn((handler) => {
        capturedRequestHandler = handler;
      }),
      onClose: vi.fn(() => () => {})
    });

    let resolveStartup!: (value: { token: string }) => void;
    const startupPromise = new Promise<{ token: string }>((resolve) => {
      resolveStartup = resolve;
    });
    const shutdown = vi.fn(async () => {});

    const factory = new TestPluginFactory({
      startup: () => startupPromise,
      shutdown
    });

    await new Promise((resolve) => setImmediate(resolve));
    expect(notifyMock).not.toHaveBeenCalled();

    resolveStartup({ token: 'warm-cache' });
    await startupPromise;
    await new Promise((resolve) => setImmediate(resolve));

    expect(notifyMock).toHaveBeenCalledWith(
      PluginChannelClientMethod.ready,
      expect.objectContaining({ runtimeMode: 'localPool' })
    );
    expect(factory.readAppState()).toEqual({ token: 'warm-cache' });

    const pingReply = await capturedRequestHandler!({
      id: 'ping-1',
      method: PluginChannelHostMethod.ping,
      params: { timestamp: 12345 },
      raw: {} as never,
      waitForInputStream: vi.fn()
    });
    expect(pingReply).toMatchObject({ timestamp: 12345 });

    const shutdownReply1 = await capturedRequestHandler!({
      id: 'shutdown-1',
      method: PluginChannelHostMethod.shutdown,
      params: { reason: 'scale-down' },
      raw: {} as never,
      waitForInputStream: vi.fn()
    });
    const shutdownReply2 = await capturedRequestHandler!({
      id: 'shutdown-2',
      method: PluginChannelHostMethod.shutdown,
      params: { reason: 'duplicate' },
      raw: {} as never,
      waitForInputStream: vi.fn()
    });

    expect(shutdownReply1).toEqual({ accepted: true });
    expect(shutdownReply2).toEqual({ accepted: true });
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(shutdown).toHaveBeenCalledWith({ token: 'warm-cache' });
  });

  it('emits client.fail without client.ready and exits non-zero when startup fails in localPool', async () => {
    process.env.RUNTIME_MODE = 'localPool';

    const notifyMock = vi.fn(async () => {});
    createCurrentProcessPluginChannelMock.mockReturnValueOnce({
      notify: notifyMock,
      setRequestHandler: vi.fn(),
      onClose: vi.fn(() => () => {})
    });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const shutdown = vi.fn(async () => {});

    const factory = new TestPluginFactory({
      startup: async () => {
        throw new Error('failed to load dictionary');
      },
      shutdown
    });

    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(notifyMock).toHaveBeenCalledTimes(1);
    expect(notifyMock).toHaveBeenCalledWith(
      PluginChannelClientMethod.fail,
      expect.objectContaining({
        reason: 'startup',
        error: {
          code: 'PLUGIN_STARTUP_FAILED',
          message: 'failed to load dictionary'
        }
      })
    );
    expect(exitSpy).toHaveBeenCalledWith(1);

    await factory.triggerShutdown();
    expect(shutdown).not.toHaveBeenCalled();
  });

  it('reports accepted: false when shutdown throws', async () => {
    process.env.RUNTIME_MODE = 'localPool';

    let capturedRequestHandler: PluginChannelRequestHandler<'client'> | null = null;
    createCurrentProcessPluginChannelMock.mockReturnValueOnce({
      notify: vi.fn(async () => {}),
      setRequestHandler: vi.fn((handler) => {
        capturedRequestHandler = handler;
      }),
      onClose: vi.fn(() => () => {})
    });

    new TestPluginFactory({
      startup: async () => ({ ready: true }),
      shutdown: async () => {
        throw new Error('cleanup boom');
      }
    });

    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    const reply = await capturedRequestHandler!({
      id: 'shutdown-err',
      method: PluginChannelHostMethod.shutdown,
      params: {},
      raw: {} as never,
      waitForInputStream: vi.fn()
    });

    expect(reply).toEqual({
      accepted: false,
      message: 'cleanup boom'
    });
  });
});
