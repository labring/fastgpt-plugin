import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PluginTypeEnum } from '@domain/entities/plugin-base.entity';
import { RegisteredError } from '@domain/value-objects/error.vo';
import { successResult } from '@domain/value-objects/result.vo';
import { ErrorCode } from '@infrastructure/errors/error.registry';
import { getLogger, mod } from '@infrastructure/logger';
import { __getRuntimeGaugeSourcesForTest } from '@infrastructure/metrics';

import { LocalPoolPluginRuntimeManager } from './local-pool-runtime.driver';
import type { LocalPoolPluginConfigType } from './types';

const serviceMockState = vi.hoisted(() => {
  const runtimeState = {
    initializeGate: undefined as (() => Promise<void>) | undefined
  };
  const instances: Array<{
    serviceName: string;
    config: unknown;
    callbacks?: {
      onIdleEmpty?: () => void;
      onPodStartup?: (payload: { outcome: 'success' | 'failure' | 'timeout' }) => void;
    };
    initialize: ReturnType<typeof vi.fn>;
    updateConfig: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    drainTo: ReturnType<typeof vi.fn>;
    invoke: ReturnType<typeof vi.fn>;
    getMetrics: ReturnType<typeof vi.fn>;
  }> = [];

  const PluginService = vi.fn(function (
    serviceName: string,
    _pluginPath: string,
    config: unknown,
    callbacks?: {
      onIdleEmpty?: () => void;
      onPodStartup?: (payload: { outcome: 'success' | 'failure' | 'timeout' }) => void;
    }
  ) {
    const instance = {
      serviceName,
      config,
      callbacks,
      initialize: vi.fn(async () => {
        await runtimeState.initializeGate?.();
      }),
      updateConfig: vi.fn(async () => {}),
      destroy: vi.fn(async () => {}),
      drainTo: vi.fn(async () => {}),
      invoke: vi.fn(async () => ({ serviceName })),
      getMetrics: vi.fn(() => ({
        pods: { total: 0, running: 0, busy: 0, idle: 0, pending: 0 },
        queueLength: 0,
        responseTime: { avg: 0, p95: 0 },
        rps: 0,
        errorRate: 0,
        recentSampleCount: 0,
        crashCount: 0,
        totalRequests: 0,
        minPods: 0,
        maxPods: 2
      }))
    };
    instances.push(instance);
    return instance;
  });

  return {
    instances,
    PluginService,
    setInitializeGate: (gate: (() => Promise<void>) | undefined) => {
      runtimeState.initializeGate = gate;
    }
  };
});

vi.mock('./service/index', () => ({
  PluginService: serviceMockState.PluginService
}));

const savedConfigs: Array<{ pluginId: string; config: LocalPoolPluginConfigType }> = [];

const pluginRuntimeConfigModel = {
  storedConfig: undefined as Record<string, unknown> | undefined,
  findOne: vi.fn(() => ({
    lean: vi.fn(async () =>
      pluginRuntimeConfigModel.storedConfig
        ? {
            config: pluginRuntimeConfigModel.storedConfig
          }
        : null
    )
  })),
  updateOne: vi.fn(
    async ({ pluginId }: { pluginId: string }, update: { $set: { config: any } }) => {
      pluginRuntimeConfigModel.storedConfig = update.$set.config;
      savedConfigs.push({
        pluginId,
        config: update.$set.config
      });
    }
  ),
  deleteOne: vi.fn(async () => {})
};

const mongoClient = {
  getModel: vi.fn(() => pluginRuntimeConfigModel)
};

const redisStore = new Map<string, string>();
const redisClient = {
  getClient: {
    get: vi.fn(),
    set: vi.fn()
  }
};

const pluginRepo = {
  getPluginById: vi.fn()
};

const weatherPluginInfo = (overrides: Record<string, unknown> = {}) => ({
  pluginId: 'weather',
  version: '1.0.0',
  etag: 'etag-weather',
  type: PluginTypeEnum.tool,
  name: { en: 'Weather' },
  icon: 'https://example.com/icon.svg',
  description: { en: 'Weather' },
  toolDescription: 'Weather',
  ...overrides
});

const weatherUniqueId = {
  pluginId: 'weather',
  version: '1.0.0',
  etag: 'etag-weather'
};

const runtimeId = 'localPool@weather@1.0.0@etag-weather';
const runtimeRedisKey = `plugin-runtime:${runtimeId}`;
const configRedisKey = 'plugin-runtime:localPoolConfig@weather';

const pluginConfig = (overrides: Partial<LocalPoolPluginConfigType> = {}) => ({
  minPods: 0,
  maxPods: 2,
  podTimeout: 120000,
  maxConcurrentRequestsPerPod: 10,
  ...overrides
});

function createManager() {
  (LocalPoolPluginRuntimeManager as any).instance = undefined;
  return LocalPoolPluginRuntimeManager.getInstance({
    mongoClient: mongoClient as any,
    redisClient: redisClient as any,
    pluginRepo: pluginRepo as any
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  savedConfigs.length = 0;
  redisStore.clear();
  serviceMockState.instances.length = 0;
  serviceMockState.setInitializeGate(undefined);
  pluginRuntimeConfigModel.storedConfig = undefined;
  redisClient.getClient.get.mockImplementation(async (key: string) => redisStore.get(key) ?? null);
  redisClient.getClient.set.mockImplementation(
    async (key: string, value: string, mode?: string) => {
      if (mode === 'NX' && redisStore.has(key)) {
        return null;
      }
      redisStore.set(key, value);
      return 'OK';
    }
  );
  pluginRepo.getPluginById.mockResolvedValue(
    successResult({
      info: weatherPluginInfo(),
      indexFile: {},
      entryFilePath: '/virtual/weather.js'
    })
  );
});

describe('LocalPoolPluginRuntimeManager config', () => {
  it('registers and unregisters a local-pool runtime gauge source', async () => {
    const manager = createManager();

    expect(__getRuntimeGaugeSourcesForTest()).toEqual([
      expect.objectContaining({
        runtimeMode: 'localPool'
      })
    ]);

    await manager.shutdown();

    expect(__getRuntimeGaugeSourcesForTest()).toEqual([]);
  });

  it('returns only plugin-scoped config fields', async () => {
    pluginRuntimeConfigModel.storedConfig = {
      minPods: 1,
      maxPods: 2,
      podTimeout: 120000,
      maxConcurrentRequestsPerPod: 10,
      idleTimeout: 60000,
      maxRequestsPerPod: 100,
      maxQueueSize: 500,
      queueTimeout: 60000
    };

    const manager = createManager();
    const [config, err] = await manager.getConfig('weather');

    expect(err).toBeNull();
    expect(config).toEqual({
      minPods: 1,
      maxPods: 2,
      podTimeout: 120000,
      maxConcurrentRequestsPerPod: 10
    });

    await manager.shutdown();
  });

  it('persists only plugin-scoped config fields', async () => {
    pluginRuntimeConfigModel.storedConfig = undefined;
    savedConfigs.length = 0;

    const manager = createManager();
    const [, err] = await manager.updateConfig('weather', {
      minPods: 1,
      maxPods: 2,
      podTimeout: 120000,
      maxConcurrentRequestsPerPod: 10,
      idleTimeout: 60000,
      maxRequestsPerPod: 100,
      maxQueueSize: 500,
      queueTimeout: 60000
    } as LocalPoolPluginConfigType);

    expect(err).toBeNull();
    expect(savedConfigs).toEqual([
      {
        pluginId: 'weather',
        config: {
          minPods: 1,
          maxPods: 2,
          podTimeout: 120000,
          maxConcurrentRequestsPerPod: 10
        }
      }
    ]);

    await manager.shutdown();
  });
});

describe('LocalPoolPluginRuntimeManager version keys', () => {
  it('reserves pending pods across concurrent registrations', async () => {
    const manager = createManager();
    (manager as any).managerConfig.maxTotalPods = 1;
    pluginRuntimeConfigModel.storedConfig = pluginConfig({ minPods: 1 });

    let releaseInitialize!: () => void;
    const initializeGate = new Promise<void>((resolve) => {
      releaseInitialize = resolve;
    });
    serviceMockState.setInitializeGate(() => initializeGate);

    const firstRegistration = manager.register(weatherUniqueId);
    await vi.waitFor(() => expect(serviceMockState.instances).toHaveLength(1));

    const [, secondErr] = await manager.register({
      pluginId: 'other-weather',
      version: '1.0.0',
      etag: 'etag-other-weather'
    });

    expect(secondErr?.error).toBeInstanceOf(RegisteredError);
    expect((secondErr?.error as RegisteredError).code).toBe(
      ErrorCode.pluginRuntimePodQuotaExceeded
    );

    releaseInitialize();
    const [, firstErr] = await firstRegistration;
    expect(firstErr).toBeNull();

    await manager.shutdown();
  });

  it('publishes a runtime version key when a runtime is registered', async () => {
    const manager = createManager();

    const [, err] = await manager.register(weatherUniqueId);

    expect(err).toBeNull();
    expect(redisStore.get(runtimeRedisKey)).toBeDefined();
    expect(redisClient.getClient.set).toHaveBeenCalledWith(
      runtimeRedisKey,
      expect.any(String),
      'NX'
    );

    await manager.shutdown();
  });

  it('keeps an existing runtime key stable and syncs it locally during startup', async () => {
    redisStore.set(runtimeRedisKey, 'remote-runtime-version');
    const manager = createManager();

    const [, registerErr] = await manager.register(weatherUniqueId);
    const [, invokeErr] = await manager.invoke({
      uniqueId: weatherUniqueId,
      eventName: 'run',
      payload: {},
      returnStream: false
    });

    expect(registerErr).toBeNull();
    expect(invokeErr).toBeNull();
    expect(redisStore.get(runtimeRedisKey)).toBe('remote-runtime-version');
    expect(serviceMockState.PluginService).toHaveBeenCalledTimes(1);
    expect(serviceMockState.instances[0].invoke).toHaveBeenCalledTimes(1);

    await manager.shutdown();
  });

  it('lazily registers a runtime on another node when Redis has a newer runtime key', async () => {
    redisStore.set(runtimeRedisKey, 'remote-runtime-version');
    const manager = createManager();

    const [firstResult, firstErr] = await manager.invoke({
      uniqueId: weatherUniqueId,
      eventName: 'run',
      payload: {},
      returnStream: false
    });
    const [secondResult, secondErr] = await manager.invoke({
      uniqueId: weatherUniqueId,
      eventName: 'run',
      payload: {},
      returnStream: false
    });

    expect(firstErr).toBeNull();
    expect(secondErr).toBeNull();
    expect(firstResult).toEqual({ serviceName: runtimeId });
    expect(secondResult).toEqual({ serviceName: runtimeId });
    expect(serviceMockState.PluginService).toHaveBeenCalledTimes(1);
    expect(pluginRepo.getPluginById).toHaveBeenCalledTimes(1);

    await manager.shutdown();
  });

  it('reloads a cached runtime once after another node refreshes the config key', async () => {
    const manager = createManager();
    await manager.register(weatherUniqueId);
    expect(serviceMockState.PluginService).toHaveBeenCalledTimes(1);

    redisStore.set(configRedisKey, 'remote-config-version');
    const [, firstErr] = await manager.invoke({
      uniqueId: weatherUniqueId,
      eventName: 'run',
      payload: {},
      returnStream: false
    });
    const [, secondErr] = await manager.invoke({
      uniqueId: weatherUniqueId,
      eventName: 'run',
      payload: {},
      returnStream: false
    });

    expect(firstErr).toBeNull();
    expect(secondErr).toBeNull();
    expect(serviceMockState.instances[0].destroy).toHaveBeenCalledTimes(1);
    expect(serviceMockState.PluginService).toHaveBeenCalledTimes(2);
    expect(pluginRepo.getPluginById).toHaveBeenCalledTimes(2);

    await manager.shutdown();
  });

  it('refreshes the config key for unloaded runtimes without marking the local node synced', async () => {
    const manager = createManager();

    const [, configErr] = await manager.updateConfig(
      'weather',
      pluginConfig({
        minPods: 1,
        maxPods: 3
      })
    );
    const [, invokeErr] = await manager.invoke({
      uniqueId: weatherUniqueId,
      eventName: 'run',
      payload: {},
      returnStream: false
    });

    expect(configErr).toBeNull();
    expect(invokeErr).toBeNull();
    expect(redisStore.get(configRedisKey)).toBeDefined();
    expect(serviceMockState.PluginService).toHaveBeenCalledTimes(1);
    expect(serviceMockState.instances[0].config).toEqual(
      expect.objectContaining({
        minPods: 1,
        maxPods: 3
      })
    );

    await manager.shutdown();
  });

  it('updates loaded services locally and syncs the config key after config changes', async () => {
    const manager = createManager();
    await manager.register(weatherUniqueId);

    const [, configErr] = await manager.updateConfig(
      'weather',
      pluginConfig({
        minPods: 1,
        maxPods: 3
      })
    );
    const [, invokeErr] = await manager.invoke({
      uniqueId: weatherUniqueId,
      eventName: 'run',
      payload: {},
      returnStream: false
    });

    expect(configErr).toBeNull();
    expect(invokeErr).toBeNull();
    expect(serviceMockState.instances[0].updateConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        minPods: 1,
        maxPods: 3
      })
    );
    expect(serviceMockState.PluginService).toHaveBeenCalledTimes(1);

    await manager.shutdown();
  });
});

describe('LocalPoolPluginRuntimeManager unregister', () => {
  it('returns a failure result when the plugin is not cached', async () => {
    const manager = createManager();

    const [, err] = await manager.unregister({
      pluginId: 'weather',
      version: '1.0.0',
      etag: 'etag-weather'
    });

    expect(err?.reason.en).toBe('Plugin not found');

    await manager.shutdown();
  });

  it('drains a cached plugin service to its replacement before unregistering it', async () => {
    const manager = createManager();
    const oldRuntimeId = 'localPool@weather@1.0.0@old-etag';
    const newRuntimeId = 'localPool@weather@1.0.0@new-etag';
    const oldService = {
      drainTo: vi.fn(async () => {}),
      destroy: vi.fn(),
      getMetrics: vi.fn(() => ({
        pods: { total: 0 }
      }))
    };
    const newService = {
      destroy: vi.fn(),
      getMetrics: vi.fn(() => ({
        pods: { total: 0 }
      }))
    };
    const item = (etag: string, service: unknown) => ({
      config: {
        minPods: 0,
        maxPods: 1,
        podTimeout: 120000,
        maxConcurrentRequestsPerPod: 1
      },
      filePath: `/virtual/${etag}.js`,
      service,
      meta: {
        pluginId: 'weather',
        version: '1.0.0',
        etag,
        type: PluginTypeEnum.tool,
        name: { en: 'Weather' },
        icon: 'https://example.com/icon.svg',
        description: { en: 'Weather' },
        toolDescription: 'Weather'
      },
      mutex: {
        acquire: vi.fn(),
        release: vi.fn()
      }
    });

    (manager as any).plugins.set(oldRuntimeId, item('old-etag', oldService));
    (manager as any).plugins.set(newRuntimeId, item('new-etag', newService));
    (manager as any).pluginIdMap.set('weather', [oldRuntimeId, newRuntimeId]);

    const [, err] = await manager.unregister(
      {
        pluginId: 'weather',
        version: '1.0.0',
        etag: 'old-etag'
      },
      {
        replacementUniqueId: {
          pluginId: 'weather',
          version: '1.0.0',
          etag: 'new-etag'
        }
      }
    );

    expect(err).toBeNull();
    expect(oldService.drainTo).toHaveBeenCalledWith(newService);
    expect(oldService.destroy).not.toHaveBeenCalled();
    expect((manager as any).plugins.has(oldRuntimeId)).toBe(false);
    expect((manager as any).plugins.has(newRuntimeId)).toBe(true);
    expect((manager as any).pluginIdMap.get('weather')).toEqual([newRuntimeId]);

    await manager.shutdown();
  });
});

describe('LocalPoolPluginRuntimeManager invoke', () => {
  it('returns the original invoke error message when plugin service invoke fails', async () => {
    const manager = createManager();
    const startupError = new Error(
      '[test-service] Pod startup failed 3 times consecutively; pod creation has been disabled'
    );
    const runtimeId = 'localPool@weather@1.0.0@etag-weather';

    (manager as any).plugins.set(runtimeId, {
      config: {
        minPods: 0,
        maxPods: 1,
        podTimeout: 120000,
        maxConcurrentRequestsPerPod: 1
      },
      filePath: '/virtual/weather.js',
      service: {
        invoke: vi.fn(async () => {
          throw startupError;
        }),
        getMetrics: vi.fn()
      },
      meta: {
        pluginId: 'weather',
        version: '1.0.0',
        etag: 'etag-weather',
        type: PluginTypeEnum.tool,
        name: { en: 'Weather' },
        icon: 'https://example.com/icon.svg',
        description: { en: 'Weather' },
        toolDescription: 'Weather'
      },
      mutex: {
        acquire: vi.fn(),
        release: vi.fn()
      }
    });

    const [result, err] = await manager.invoke({
      uniqueId: {
        pluginId: 'weather',
        version: '1.0.0',
        etag: 'etag-weather'
      },
      eventName: 'run',
      payload: {},
      returnStream: false
    });

    expect(result).toBeNull();
    expect(err?.reason).toEqual({
      en: 'Invoke failed: [test-service] Pod startup failed 3 times consecutively; pod creation has been disabled',
      'zh-CN':
        '调用失败：[test-service] Pod startup failed 3 times consecutively; pod creation has been disabled'
    });
    expect(err?.error).toBeInstanceOf(RegisteredError);
    expect((err?.error as RegisteredError).code).toBe(ErrorCode.pluginInvokeFailed);
    expect(err?.error.cause).toBe(startupError);

    await manager.shutdown();
  });

  it('returns a readable timeout reason for local-pool invoke timeouts', async () => {
    const manager = createManager();
    const timeoutError = Object.assign(new Error('Request timeout: request'), {
      code: 'REQUEST_TIMEOUT',
      method: 'run',
      timeoutMs: 30_000
    });
    const runtimeId = 'localPool@weather@1.0.0@etag-weather';

    (manager as any).plugins.set(runtimeId, {
      config: {
        minPods: 0,
        maxPods: 1,
        podTimeout: 120000,
        maxConcurrentRequestsPerPod: 1
      },
      filePath: '/virtual/weather.js',
      service: {
        invoke: vi.fn(async () => {
          throw timeoutError;
        }),
        getMetrics: vi.fn()
      },
      meta: {
        pluginId: 'weather',
        version: '1.0.0',
        etag: 'etag-weather',
        type: PluginTypeEnum.tool,
        name: { en: 'Weather' },
        icon: 'https://example.com/icon.svg',
        description: { en: 'Weather' },
        toolDescription: 'Weather'
      },
      mutex: {
        acquire: vi.fn(),
        release: vi.fn()
      }
    });

    const [result, err] = await manager.invoke({
      uniqueId: {
        pluginId: 'weather',
        version: '1.0.0',
        etag: 'etag-weather'
      },
      eventName: 'run',
      payload: {},
      returnStream: false
    });

    expect(result).toBeNull();
    expect(err?.reason).toEqual({
      en: 'Plugin invocation timed out after 30000ms while handling event "run"',
      'zh-CN': '插件调用超时（30000ms），事件：run'
    });
    expect(err?.error).toBeInstanceOf(RegisteredError);
    expect((err?.error as RegisteredError).code).toBe(ErrorCode.pluginInvokeTimeout);
    expect(err?.error.cause).toBe(timeoutError);

    await manager.shutdown();
  });

  it('returns a readable timeout reason for local-pool queue timeouts', async () => {
    const manager = createManager();
    const queueError = Object.assign(new Error('Queue wait timeout'), {
      code: 'QUEUE_TIMEOUT',
      method: 'run',
      timeoutMs: 20_000
    });
    const runtimeId = 'localPool@weather@1.0.0@etag-weather';

    (manager as any).plugins.set(runtimeId, {
      config: {
        minPods: 0,
        maxPods: 1,
        podTimeout: 120000,
        maxConcurrentRequestsPerPod: 1
      },
      filePath: '/virtual/weather.js',
      service: {
        invoke: vi.fn(async () => {
          throw queueError;
        }),
        getMetrics: vi.fn()
      },
      meta: {
        pluginId: 'weather',
        version: '1.0.0',
        etag: 'etag-weather',
        type: PluginTypeEnum.tool,
        name: { en: 'Weather' },
        icon: 'https://example.com/icon.svg',
        description: { en: 'Weather' },
        toolDescription: 'Weather'
      },
      mutex: {
        acquire: vi.fn(),
        release: vi.fn()
      }
    });

    const [result, err] = await manager.invoke({
      uniqueId: {
        pluginId: 'weather',
        version: '1.0.0',
        etag: 'etag-weather'
      },
      eventName: 'run',
      payload: {},
      returnStream: false
    });

    expect(result).toBeNull();
    expect(err?.reason).toEqual({
      en: 'Plugin invocation waited too long for an available local-pool pod after 20000ms while handling event "run"',
      'zh-CN': '插件调用等待空闲本地运行实例超时（20000ms），事件：run'
    });
    expect(err?.error).toBeInstanceOf(RegisteredError);
    expect((err?.error as RegisteredError).code).toBe(ErrorCode.pluginInvokeQueueTimeout);
    expect(err?.error.cause).toBe(queueError);

    await manager.shutdown();
  });

  it('logs pod stderr output at debug level instead of error', async () => {
    const toolLogger = getLogger(mod.tool);
    const debugSpy = vi.spyOn(toolLogger, 'debug');
    const errorSpy = vi.spyOn(toolLogger, 'error');
    const manager = createManager();

    const [registerRes, registerErr] = await manager.register(weatherUniqueId);
    expect(registerErr).toBeNull();
    expect(registerRes).toEqual({});

    const ctorOptions = serviceMockState.PluginService.mock.calls[0] as unknown[];
    const callbacks = ctorOptions[3] as {
      onPodLog?: (event: { podId: string; stream: 'stdout' | 'stderr'; message: string }) => void;
    };

    callbacks.onPodLog?.({
      podId: '12345678-abcd',
      stream: 'stderr',
      message: 'Database query error: connect ETIMEDOUT'
    });

    expect(debugSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        '[plugin:localPool@weather@1.0.0@etag-weather][pod:12345678] Database query error: connect ETIMEDOUT'
      ),
      {
        pluginId: 'localPool@weather@1.0.0@etag-weather',
        podId: '12345678-abcd',
        stream: 'stderr'
      }
    );
    expect(errorSpy).not.toHaveBeenCalled();

    await manager.shutdown();
  });

  it('requires min samples and deduplicates unhealthy error rate warnings until recovery', async () => {
    vi.useFakeTimers();
    const toolLogger = getLogger(mod.tool);
    const warnSpy = vi.spyOn(toolLogger, 'warn');
    const infoSpy = vi.spyOn(toolLogger, 'info');
    const manager = createManager();

    await manager.register(weatherUniqueId);
    const serviceInstance = serviceMockState.instances[0]!;

    let outcomeStats = { total: 3, errorRate: 2 / 3 };
    serviceInstance.getMetrics.mockImplementation(() => ({
      pods: { total: 1, running: 0, busy: 0, idle: 1, pending: 0 },
      queueLength: 0,
      responseTime: { avg: 0, p95: 0 },
      rps: 0,
      errorRate: outcomeStats.errorRate,
      recentSampleCount: outcomeStats.total,
      crashCount: 0,
      totalRequests: outcomeStats.total,
      minPods: 0,
      maxPods: 2
    }));

    // Below minimum sample threshold: should not warn
    await vi.advanceTimersByTimeAsync(30_000);
    expect(warnSpy).not.toHaveBeenCalled();

    // Above threshold and > 0.5: warns once across consecutive ticks
    outcomeStats = { total: 10, errorRate: 1 };
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Plugin unhealthy: error rate too high'), {
      pluginId: runtimeId,
      errorRate: 1,
      sampleCount: 10
    });

    // Window sample count drops below 10 while errorRate is still 1.0: must NOT falsely log recovery
    outcomeStats = { total: 9, errorRate: 1 };
    await vi.advanceTimersByTimeAsync(30_000);
    expect(infoSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('Plugin recovered: error rate normal'),
      expect.anything()
    );

    // Recovers when errorRate <= 0.5: logs info once and can warn again if unhealthy recurs
    outcomeStats = { total: 20, errorRate: 0.2 };
    await vi.advanceTimersByTimeAsync(30_000);
    expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('Plugin recovered: error rate normal'), {
      pluginId: runtimeId,
      errorRate: 0.2,
      sampleCount: 20
    });

    outcomeStats = { total: 20, errorRate: 0.6 };
    await vi.advanceTimersByTimeAsync(30_000);
    expect(warnSpy).toHaveBeenCalledTimes(2);

    // Recovers when window expires completely (total === 0): logs info once and allows re-alerting
    outcomeStats = { total: 0, errorRate: 0 };
    await vi.advanceTimersByTimeAsync(30_000);
    expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining('Plugin recovered: error rate normal'), {
      pluginId: runtimeId,
      errorRate: 0,
      sampleCount: 0
    });

    outcomeStats = { total: 10, errorRate: 0.8 };
    await vi.advanceTimersByTimeAsync(30_000);
    expect(warnSpy).toHaveBeenCalledTimes(3);

    vi.useRealTimers();
    await manager.shutdown();
  });

  it('keeps system plugins on the shared pool and strips invokeToken and teamId from payload.systemVar', async () => {
    const manager = createManager();
    await manager.register(weatherUniqueId);

    const payload = {
      input: { city: 'Shanghai' },
      systemVar: {
        app: { id: 'app-1', name: 'App' },
        chat: { chatId: 'chat-1', usageId: 'chat-usage-1' },
        invokeToken: 'top-secret-token',
        teamId: 'team-a',
        time: '2026-01-01T00:00:00.000Z',
        usageId: 'root-usage-1'
      }
    };

    const [res, err] = await manager.invoke({
      uniqueId: weatherUniqueId,
      eventName: 'run',
      payload,
      returnStream: false,
      options: {
        source: 'system',
        teamId: 'team-a'
      }
    });

    expect(err).toBeNull();
    expect(res).toEqual({ serviceName: runtimeId });
    expect(serviceMockState.instances).toHaveLength(1);
    expect(serviceMockState.instances[0].invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: {
          input: { city: 'Shanghai' },
          systemVar: {
            app: { id: 'app-1', name: 'App' },
            chat: { chatId: 'chat-1', usageId: 'chat-usage-1' },
            time: '2026-01-01T00:00:00.000Z',
            usageId: 'root-usage-1'
          }
        }
      })
    );
    // Original caller payload is not mutated.
    expect(payload.systemVar.invokeToken).toBe('top-secret-token');
    expect(payload.systemVar.teamId).toBe('team-a');

    await manager.shutdown();
  });

  it('fails closed when invoking a non-system plugin without teamId', async () => {
    const manager = createManager();
    await manager.register(weatherUniqueId);

    const [res, err] = await manager.invoke({
      uniqueId: weatherUniqueId,
      eventName: 'run',
      payload: { input: {} },
      returnStream: false,
      options: {
        source: 'community'
      }
    });

    expect(res).toBeNull();
    expect(err?.error).toBeInstanceOf(RegisteredError);
    expect((err?.error as RegisteredError).code).toBe(ErrorCode.pluginRuntimeTenantRequired);
    expect(serviceMockState.instances[0].invoke).not.toHaveBeenCalled();

    await manager.shutdown();
  });

  it('isolates non-system plugins into separate tenant pools with minPods=0 and deduplicates concurrent creation', async () => {
    pluginRuntimeConfigModel.storedConfig = pluginConfig({ minPods: 2, maxPods: 4 });
    const manager = createManager();
    await manager.register(weatherUniqueId);

    let releaseTenantInit!: () => void;
    const tenantInitGate = new Promise<void>((resolve) => {
      releaseTenantInit = resolve;
    });
    serviceMockState.setInitializeGate(() => tenantInitGate);

    const concurrentA1 = manager.invoke({
      uniqueId: weatherUniqueId,
      eventName: 'run',
      payload: { input: { req: 1 } },
      returnStream: false,
      options: { source: 'team:team-a', teamId: 'team-a' }
    });
    const concurrentA2 = manager.invoke({
      uniqueId: weatherUniqueId,
      eventName: 'run',
      payload: { input: { req: 2 } },
      returnStream: false,
      options: { source: 'team:team-a', teamId: 'team-a' }
    });

    await vi.waitFor(() => expect(serviceMockState.instances).toHaveLength(2));
    releaseTenantInit();
    serviceMockState.setInitializeGate(undefined);

    const [[resA1, errA1], [resA2, errA2]] = await Promise.all([concurrentA1, concurrentA2]);
    expect(errA1).toBeNull();
    expect(errA2).toBeNull();
    expect(resA1).toEqual({ serviceName: `${runtimeId}@team-a` });
    expect(resA2).toEqual({ serviceName: `${runtimeId}@team-a` });
    expect(serviceMockState.instances[1].config).toEqual(
      expect.objectContaining({ minPods: 0, maxPods: 4 })
    );

    const [resB, errB] = await manager.invoke({
      uniqueId: weatherUniqueId,
      eventName: 'run',
      payload: { input: { req: 3 } },
      returnStream: false,
      options: { source: 'team:team-b', teamId: 'team-b' }
    });

    expect(errB).toBeNull();
    expect(resB).toEqual({ serviceName: `${runtimeId}@team-b` });
    expect(serviceMockState.instances).toHaveLength(3);
    expect(serviceMockState.instances[0].invoke).not.toHaveBeenCalled();

    await manager.shutdown();
  });

  it('auto-evicts empty idle tenant pools and recreates them on subsequent calls', async () => {
    const manager = createManager();
    await manager.register(weatherUniqueId);

    const [, err1] = await manager.invoke({
      uniqueId: weatherUniqueId,
      eventName: 'run',
      payload: {},
      returnStream: false,
      options: { source: 'team:team-a', teamId: 'team-a' }
    });
    expect(err1).toBeNull();
    expect(serviceMockState.instances).toHaveLength(2);

    const tenantInstance = serviceMockState.instances[1];
    tenantInstance.callbacks?.onIdleEmpty?.();

    expect(tenantInstance.destroy).toHaveBeenCalledTimes(1);
    expect((manager as any).plugins.has(`${runtimeId}@team-a`)).toBe(false);

    const [res2, err2] = await manager.invoke({
      uniqueId: weatherUniqueId,
      eventName: 'run',
      payload: {},
      returnStream: false,
      options: { source: 'team:team-a', teamId: 'team-a' }
    });
    expect(err2).toBeNull();
    expect(res2).toEqual({ serviceName: `${runtimeId}@team-a` });
    expect(serviceMockState.instances).toHaveLength(3);

    await manager.shutdown();
  });

  it('updates tenant pool configs with minPods=0 and destroys tenant pools on unregister', async () => {
    const manager = createManager();
    await manager.register(weatherUniqueId);

    await manager.invoke({
      uniqueId: weatherUniqueId,
      eventName: 'run',
      payload: {},
      returnStream: false,
      options: { source: 'team:team-a', teamId: 'team-a' }
    });

    await manager.updateConfig(
      'weather',
      pluginConfig({ minPods: 2, maxPods: 5, podTimeout: 60_000 })
    );

    const baseInstance = serviceMockState.instances[0];
    const tenantInstance = serviceMockState.instances[1];
    expect(baseInstance.updateConfig).toHaveBeenCalledWith(
      expect.objectContaining({ minPods: 2, maxPods: 5, podTimeout: 60_000 })
    );
    expect(tenantInstance.updateConfig).toHaveBeenCalledWith(
      expect.objectContaining({ minPods: 0, maxPods: 5, podTimeout: 60_000 })
    );

    const [, unregErr] = await manager.unregister(weatherUniqueId);
    expect(unregErr).toBeNull();
    expect(baseInstance.destroy).toHaveBeenCalledTimes(1);
    expect(tenantInstance.destroy).toHaveBeenCalledTimes(1);
    expect((manager as any).plugins.size).toBe(0);
    expect((manager as any).pluginIdMap.size).toBe(0);

    await manager.shutdown();
  });

  it('forwards POOL_SERVICE_POD_NODE_OPTIONS from global service config to PluginService', async () => {
    const previousNodeOptions = process.env.POOL_SERVICE_POD_NODE_OPTIONS;
    process.env.POOL_SERVICE_POD_NODE_OPTIONS =
      '--no-network-family-autoselection --dns-result-order=ipv4first';

    let manager: LocalPoolPluginRuntimeManager | undefined;
    try {
      vi.resetModules();
      const { LocalPoolPluginRuntimeManager: FreshManager } = await import(
        './local-pool-runtime.driver'
      );
      (FreshManager as any).instance = undefined;
      manager = FreshManager.getInstance({
        mongoClient: mongoClient as any,
        redisClient: redisClient as any,
        pluginRepo: pluginRepo as any
      });

      const [, err] = await manager.register(weatherUniqueId);
      expect(err).toBeNull();
      expect(serviceMockState.instances).toHaveLength(1);
      expect(serviceMockState.instances[0].config).toMatchObject({
        nodeOptions: '--no-network-family-autoselection --dns-result-order=ipv4first'
      });
    } finally {
      await manager?.shutdown();
      if (previousNodeOptions === undefined) {
        delete process.env.POOL_SERVICE_POD_NODE_OPTIONS;
      } else {
        process.env.POOL_SERVICE_POD_NODE_OPTIONS = previousNodeOptions;
      }
      vi.resetModules();
    }
  });
});
