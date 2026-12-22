import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StreamData } from '@domain/value-objects/stream.vo';

import { PluginService } from './service/index';
import type { LocalPoolServiceConfigType } from './types';

const podMock = vi.hoisted(() => ({
  startupTimeoutCode: 'POD_STARTUP_TIMEOUT',
  pods: [] as any[],
  startErrors: [] as Error[],
  startHandlers: [] as Array<() => Promise<void>>,
  invokeHandlers: [] as Array<(args: any) => unknown>,
  reset() {
    this.pods.length = 0;
    this.startErrors.length = 0;
    this.startHandlers.length = 0;
    this.invokeHandlers.length = 0;
  }
}));

const runtimeMetricsMock = vi.hoisted(() => ({
  recorder: {
    recordInvocationStarted: vi.fn(),
    recordInvocationCompleted: vi.fn(),
    recordInvocationFailed: vi.fn(),
    recordPodCrash: vi.fn(),
    recordPodStartup: vi.fn()
  }
}));

vi.mock('@infrastructure/metrics', () => ({
  getRuntimeMetrics: () => runtimeMetricsMock.recorder
}));

vi.mock('./pod', () => {
  class PluginPod {
    public status = 'pending';
    public requestsExecuted = 0;
    public activeRequests = 0;
    public createdAt = Date.now();
    public lastActiveAt = Date.now();
    public killedWith: NodeJS.Signals | undefined;
    private maxConcurrentRequests: number;

    constructor(
      public readonly podId: string,
      private readonly options: any
    ) {
      this.maxConcurrentRequests = options.maxConcurrentRequests;
      podMock.pods.push(this);
    }

    async start(): Promise<void> {
      const startHandler = podMock.startHandlers.shift();
      if (startHandler) {
        await startHandler();
      }
      const error = podMock.startErrors.shift();
      if (error) {
        this.status = 'failed';
        throw error;
      }
      this.status = 'idle';
    }

    emitExit(code: number | null = 1, signal: string | null = null, wasRunning = false): void {
      this.options.callbacks?.onExit?.({ code, signal, wasRunning });
    }

    async invoke(args: any): Promise<unknown> {
      if (!this.isAvailable()) {
        throw new Error(`Pod not available: ${this.status}`);
      }

      this.activeRequests++;
      this.status = 'running';
      this.lastActiveAt = Date.now();

      try {
        const handler = podMock.invokeHandlers.shift();
        const result = handler ? await handler({ pod: this, ...args }) : args.payload;
        this.requestsExecuted++;
        return result;
      } catch (error) {
        this.status = 'failed';
        throw error;
      } finally {
        this.activeRequests = Math.max(0, this.activeRequests - 1);
        this.lastActiveAt = Date.now();
        if (this.status === 'running') {
          this.status = this.activeRequests > 0 ? 'running' : 'idle';
        }
      }
    }

    kill(signal: NodeJS.Signals = 'SIGTERM'): void {
      this.killedWith = signal;
      this.status = 'terminating';
    }

    completeStreamRequest(): void {
      this.activeRequests = Math.max(0, this.activeRequests - 1);
      this.lastActiveAt = Date.now();
      if (this.status === 'running') {
        this.status = this.activeRequests > 0 ? 'running' : 'idle';
      }
    }

    getInfo() {
      return {
        podId: this.podId,
        status: this.status,
        requestsExecuted: this.requestsExecuted,
        activeRequests: this.activeRequests,
        createdAt: this.createdAt,
        lastActiveAt: this.lastActiveAt
      };
    }

    isIdle(): boolean {
      return this.status === 'idle' && this.activeRequests === 0;
    }

    isBusy(): boolean {
      return this.activeRequests > 0;
    }

    isAvailable(): boolean {
      return (
        (this.status === 'idle' || this.status === 'running') &&
        this.activeRequests < this.maxConcurrentRequests &&
        this.requestsExecuted < this.options.maxRequests
      );
    }

    getIdleTime(): number {
      return this.isIdle() ? Date.now() - this.lastActiveAt : 0;
    }

    updateMaxConcurrentRequests(n: number): void {
      this.maxConcurrentRequests = n;
    }
  }

  return {
    PluginPod,
    POD_STARTUP_TIMEOUT_CODE: podMock.startupTimeoutCode,
    isPodStartupTimeoutError: (error: unknown) =>
      error instanceof Error &&
      'code' in error &&
      (error as Error & { code?: string }).code === podMock.startupTimeoutCode
  };
});

const baseConfig: LocalPoolServiceConfigType = {
  minPods: 1,
  maxPods: 1,
  idleTimeout: 1000,
  podTimeout: 1000,
  maxRequestsPerPod: 100,
  maxConcurrentRequestsPerPod: 1,
  maxQueueSize: 10,
  queueTimeout: 1000,
  startupRetryBaseDelay: 1000,
  startupRetryMaxDelay: 10000
};

function makeConfig(
  overrides: Partial<LocalPoolServiceConfigType> = {}
): LocalPoolServiceConfigType {
  return {
    ...baseConfig,
    ...overrides
  };
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((innerResolve, innerReject) => {
    resolve = innerResolve;
    reject = innerReject;
  });
  return { promise, resolve, reject };
}

function createStartupTimeoutError(): Error {
  return Object.assign(new Error('Pod startup timeout'), {
    code: podMock.startupTimeoutCode
  });
}

async function waitFor(assertion: () => void, timeoutMs = 1000): Promise<void> {
  const startedAt = Date.now();
  let lastError: unknown;

  while (Date.now() - startedAt < timeoutMs) {
    try {
      assertion();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  if (lastError) {
    throw lastError;
  }
}

const services: PluginService[] = [];

function createService(
  config: LocalPoolServiceConfigType,
  callbacks?: ConstructorParameters<typeof PluginService>[3]
) {
  const service = new PluginService('test-service', '/virtual/plugin.js', config, callbacks);
  services.push(service);
  return service;
}

describe('PluginService', () => {
  beforeEach(() => {
    podMock.reset();
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await Promise.allSettled(services.splice(0).map((service) => service.destroy({ force: true })));
    vi.useRealTimers();
    podMock.reset();
  });

  it('creates minPods on initialize and records a successful invoke', async () => {
    const service = createService(makeConfig({ minPods: 2, maxPods: 2 }));

    await service.initialize();

    const result = await service.invoke({
      eventName: 'run',
      payload: { value: 1 },
      returnStream: false
    });

    expect(result).toEqual({ value: 1 });
    expect(podMock.pods).toHaveLength(2);
    expect(service.getMetrics()).toMatchObject({
      pods: {
        total: 2,
        idle: 2
      },
      totalRequests: 1,
      errorRate: 0
    });
    expect(runtimeMetricsMock.recorder.recordInvocationStarted).toHaveBeenCalledWith({
      runtimeMode: 'localPool',
      pluginId: undefined,
      pluginVersion: undefined,
      pluginEtag: undefined
    });
    expect(runtimeMetricsMock.recorder.recordInvocationCompleted).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeMode: 'localPool',
        pluginId: undefined,
        durationMs: expect.any(Number)
      })
    );
  });

  it('queues requests and drains higher priority work first', async () => {
    const service = createService(makeConfig({ minPods: 1, maxPods: 1, maxQueueSize: 2 }));
    const releaseBusy = createDeferred<string>();
    const executionOrder: string[] = [];

    podMock.invokeHandlers.push(
      ({ payload }) => {
        executionOrder.push(payload.name);
        return releaseBusy.promise;
      },
      ({ payload }) => {
        executionOrder.push(payload.name);
        return payload.name;
      },
      ({ payload }) => {
        executionOrder.push(payload.name);
        return payload.name;
      }
    );

    await service.initialize();

    const busy = service.invoke({
      eventName: 'run',
      payload: { name: 'busy' },
      returnStream: false
    });
    await waitFor(() => expect(service.getMetrics().pods.busy).toBe(1));

    const low = service.invoke({
      eventName: 'run',
      payload: { name: 'low' },
      returnStream: false,
      options: { priority: 0 }
    });
    const high = service.invoke({
      eventName: 'run',
      payload: { name: 'high' },
      returnStream: false,
      options: { priority: 10 }
    });
    await waitFor(() => expect(service.getMetrics().queueLength).toBe(2));

    releaseBusy.resolve('busy-result');

    await expect(busy).resolves.toBe('busy-result');
    await expect(high).resolves.toBe('high');
    await expect(low).resolves.toBe('low');
    expect(executionOrder).toEqual(['busy', 'high', 'low']);
  });

  it('balances work across the least loaded available pods', async () => {
    const service = createService(
      makeConfig({
        minPods: 2,
        maxPods: 2,
        maxConcurrentRequestsPerPod: 2
      })
    );
    const releaseFirst = createDeferred<string>();
    const executionPods: string[] = [];

    podMock.invokeHandlers.push(
      ({ pod }) => {
        executionPods.push(pod.podId);
        return releaseFirst.promise;
      },
      ({ pod, payload }) => {
        executionPods.push(pod.podId);
        return payload.name;
      }
    );

    await service.initialize();

    const first = service.invoke({
      eventName: 'run',
      payload: { name: 'first' },
      returnStream: false
    });
    await waitFor(() => expect(service.getMetrics().pods.busy).toBe(1));

    const second = service.invoke({
      eventName: 'run',
      payload: { name: 'second' },
      returnStream: false
    });

    await expect(second).resolves.toBe('second');
    expect(executionPods[1]).not.toBe(executionPods[0]);

    releaseFirst.resolve('first');
    await expect(first).resolves.toBe('first');
  });

  it('does not assign concurrent requests to a pod before it is marked busy', async () => {
    const service = createService(
      makeConfig({
        minPods: 1,
        maxPods: 50,
        maxQueueSize: 100
      })
    );
    const releaseAll = createDeferred<void>();

    for (let i = 0; i < 50; i++) {
      podMock.invokeHandlers.push(async ({ payload }) => {
        await releaseAll.promise;
        return payload.index;
      });
    }

    await service.initialize();

    const requests = Array.from({ length: 50 }, (_, index) =>
      service.invoke({
        eventName: 'run',
        payload: { index },
        returnStream: false
      })
    );

    await waitFor(() => expect(service.getMetrics().pods.busy).toBe(50));

    releaseAll.resolve();

    await expect(Promise.all(requests)).resolves.toEqual(
      Array.from({ length: 50 }, (_, index) => index)
    );
    expect(service.getMetrics()).toMatchObject({
      pods: {
        total: 50,
        idle: 50
      },
      queueLength: 0,
      errorRate: 0
    });
  });

  it('drains queued work to a replacement service without interrupting running work', async () => {
    const oldService = createService(makeConfig({ minPods: 1, maxPods: 1, maxQueueSize: 10 }));
    const newService = createService(makeConfig({ minPods: 1, maxPods: 1, maxQueueSize: 10 }));
    const releaseOldRunning = createDeferred<string>();
    const executed: string[] = [];

    podMock.invokeHandlers.push(
      ({ payload }) => {
        executed.push(`old:${payload.name}`);
        return releaseOldRunning.promise;
      },
      ({ payload }) => {
        executed.push(`new:${payload.name}`);
        return payload.name;
      },
      ({ payload }) => {
        executed.push(`new:${payload.name}`);
        return payload.name;
      }
    );

    await oldService.initialize();

    const running = oldService.invoke({
      eventName: 'run',
      payload: { name: 'running' },
      returnStream: false
    });
    await waitFor(() => expect(oldService.getMetrics().pods.busy).toBe(1));

    const queued = oldService.invoke({
      eventName: 'run',
      payload: { name: 'queued' },
      returnStream: false
    });
    await waitFor(() => expect(oldService.getMetrics().queueLength).toBe(1));

    await newService.initialize();
    const drain = oldService.drainTo(newService);

    await expect(queued).resolves.toBe('queued');
    await waitFor(() => expect(newService.getMetrics().queueLength).toBe(0));

    const future = oldService.invoke({
      eventName: 'run',
      payload: { name: 'future' },
      returnStream: false
    });

    await expect(future).resolves.toBe('future');
    expect(executed).toEqual(['old:running', 'new:queued', 'new:future']);

    releaseOldRunning.resolve('running');
    await expect(running).resolves.toBe('running');
    await drain;
    expect(oldService.getMetrics().pods.total).toBe(0);
  });

  it('rejects new work when the queue is full', async () => {
    const service = createService(makeConfig({ minPods: 1, maxPods: 1, maxQueueSize: 1 }));
    const releaseBusy = createDeferred<string>();

    podMock.invokeHandlers.push(
      () => releaseBusy.promise,
      ({ payload }) => payload.name
    );

    await service.initialize();

    const busy = service.invoke({
      eventName: 'run',
      payload: { name: 'busy' },
      returnStream: false
    });
    await waitFor(() => expect(service.getMetrics().pods.busy).toBe(1));

    const queued = service.invoke({
      eventName: 'run',
      payload: { name: 'queued' },
      returnStream: false
    });
    await waitFor(() => expect(service.getMetrics().queueLength).toBe(1));

    await expect(
      service.invoke({
        eventName: 'run',
        payload: { name: 'overflow' },
        returnStream: false
      })
    ).rejects.toThrow('Queue is full');
    expect(runtimeMetricsMock.recorder.recordInvocationFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        failureKind: 'queue_overflow'
      })
    );

    releaseBusy.resolve('busy-result');

    await expect(busy).resolves.toBe('busy-result');
    await expect(queued).resolves.toBe('queued');
    expect(service.getMetrics().errorRate).toBe(1 / 3);
  });

  it('records a queue timeout failure without leaking request identity', async () => {
    vi.useFakeTimers();
    const onRequestFailed = vi.fn();
    const service = createService(
      makeConfig({ minPods: 1, maxPods: 1, maxQueueSize: 1, queueTimeout: 20 }),
      {
        onRequestFailed
      }
    );
    const releaseBusy = createDeferred<string>();

    podMock.invokeHandlers.push(() => releaseBusy.promise);

    await service.initialize();
    void service.invoke({
      eventName: 'run',
      payload: { name: 'busy' },
      returnStream: false
    });
    await vi.advanceTimersByTimeAsync(0);
    await waitFor(() => expect(service.getMetrics().pods.busy).toBe(1));

    const queued = service.invoke({
      eventName: 'run',
      payload: { name: 'queued' },
      returnStream: false
    });
    const queuedError = expect(queued).rejects.toThrow(
      'waited more than 20ms for an available local-pool pod'
    );
    const queuedErrorMetadata = expect(queued).rejects.toMatchObject({
      code: 'QUEUE_TIMEOUT',
      method: 'run',
      timeoutMs: 20
    });
    await vi.advanceTimersByTimeAsync(20);

    await queuedError;
    await queuedErrorMetadata;
    expect(runtimeMetricsMock.recorder.recordInvocationFailed).toHaveBeenCalledWith({
      runtimeMode: 'localPool',
      pluginId: undefined,
      pluginVersion: undefined,
      pluginEtag: undefined,
      failureKind: 'queue_timeout'
    });
    expect(onRequestFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        failureKind: 'queue_timeout'
      })
    );

    releaseBusy.resolve('busy-result');
  });

  it('times out a streaming request that does not finish before podTimeout', async () => {
    const onRequestFailed = vi.fn();
    const service = createService(makeConfig({ minPods: 0, maxPods: 1, podTimeout: 20 }), {
      onRequestFailed
    });
    const stream = StreamData.create<string>();

    podMock.invokeHandlers.push(() => stream);

    await service.initialize();

    const result = await service.invoke({
      eventName: 'run',
      payload: { name: 'stream' },
      returnStream: true
    });
    const errorPromise = new Promise<Error>((resolve) => result.onError(resolve));

    await expect(errorPromise).resolves.toMatchObject({
      code: 'REQUEST_TIMEOUT',
      method: 'run',
      message: 'Plugin invocation timed out after 20ms while handling event "run"',
      timeoutMs: 20
    });
    expect(podMock.pods[0].killedWith).toBe('SIGTERM');
    expect(onRequestFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({
          code: 'REQUEST_TIMEOUT',
          method: 'run'
        }),
        failureKind: 'pod_invoke_error'
      })
    );
    expect(runtimeMetricsMock.recorder.recordInvocationFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        failureKind: 'pod_invoke_error'
      })
    );
    expect(service.getMetrics()).toMatchObject({
      pods: {
        total: 0
      },
      totalRequests: 1,
      errorRate: 1
    });
  });

  it('rejects an invoke-triggered startup after pod startup retries are exhausted', async () => {
    const service = createService(
      makeConfig({
        minPods: 0,
        maxPods: 1,
        queueTimeout: 10_000
      })
    );
    podMock.startErrors.push(
      new Error('startup failed 1'),
      new Error('startup failed 2'),
      new Error('startup failed 3')
    );

    await service.initialize();

    await expect(
      service.invoke({
        eventName: 'run',
        payload: { name: 'cold-start' },
        returnStream: false
      })
    ).rejects.toThrow(
      '[test-service] Pod startup failed 3 times consecutively; pod creation has been disabled'
    );
    expect(podMock.pods).toHaveLength(3);
    expect(service.getMetrics()).toMatchObject({
      pods: {
        total: 0,
        pending: 0
      },
      queueLength: 0,
      totalRequests: 1,
      errorRate: 1
    });
    expect(runtimeMetricsMock.recorder.recordInvocationFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        failureKind: 'startup_blocked'
      })
    );
  });

  it('caps failing cold-start retries at 3 pods even when maxPods > 3 and failed pods emit async exit', async () => {
    const service = createService(
      makeConfig({
        minPods: 0,
        maxPods: 5,
        maxConcurrentRequestsPerPod: 10,
        queueTimeout: 10_000
      })
    );

    const makeFailingStart = (attempt: number) => async () => {
      const pod = podMock.pods[podMock.pods.length - 1];
      // 模拟真实子进程：client.fail 拒绝 start() 后，OS 进程紧接着触发 async onExit(wasRunning=false)。
      await new Promise((resolve) => setTimeout(resolve, 10));
      setTimeout(() => {
        pod.emitExit(1, null, false);
      }, 0);
      throw new Error(`boom-startup-${attempt}`);
    };

    for (let i = 1; i <= 5; i++) {
      podMock.startHandlers.push(makeFailingStart(i));
    }

    await service.initialize();

    await expect(
      service.invoke({
        eventName: 'run',
        payload: { name: 'cold-start-maxpods-5' },
        returnStream: false
      })
    ).rejects.toThrow(
      '[test-service] Pod startup failed 3 times consecutively; pod creation has been disabled'
    );

    // 等待最后一次异步 exit 事件 settle，确保没有额外拉起第 4、5 个 Pod。
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(podMock.pods).toHaveLength(3);
    expect(service.getMetrics()).toMatchObject({
      pods: {
        total: 0,
        pending: 0
      },
      queueLength: 0,
      totalRequests: 1
    });

    // 后续调用直接命中已锁定的 3 次熔断错误，不再拉起新 Pod。
    await expect(
      service.invoke({
        eventName: 'run',
        payload: { name: 'after-circuit-break' },
        returnStream: false
      })
    ).rejects.toThrow(
      '[test-service] Pod startup failed 3 times consecutively; pod creation has been disabled'
    );
    expect(podMock.pods).toHaveLength(3);
  });

  it('keeps circuit-breaker message pinned to 3 when concurrent minPods warmups all fail', async () => {
    const service = createService(
      makeConfig({
        minPods: 5,
        maxPods: 5,
        queueTimeout: 10_000
      })
    );

    for (let i = 1; i <= 5; i++) {
      podMock.startErrors.push(new Error(`warmup failed ${i}`));
    }

    await service.initialize();

    await expect(
      service.invoke({
        eventName: 'run',
        payload: { name: 'after-warmup-failure' },
        returnStream: false
      })
    ).rejects.toThrow(
      '[test-service] Pod startup failed 3 times consecutively; pod creation has been disabled'
    );
  });

  it('backs off startup timeouts without disabling pod creation', async () => {
    vi.useFakeTimers();
    const service = createService(
      makeConfig({
        minPods: 0,
        maxPods: 1,
        queueTimeout: 20_000,
        startupRetryBaseDelay: 50,
        startupRetryMaxDelay: 120
      })
    );
    podMock.startErrors.push(
      createStartupTimeoutError(),
      createStartupTimeoutError(),
      createStartupTimeoutError()
    );

    await service.initialize();

    const request = service.invoke({
      eventName: 'run',
      payload: { name: 'cold-start' },
      returnStream: false
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(service.getMetrics().queueLength).toBe(1);
    expect(podMock.pods).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(50);
    expect(service.getMetrics().queueLength).toBe(1);
    expect(podMock.pods).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(100);
    expect(service.getMetrics().queueLength).toBe(1);
    expect(podMock.pods).toHaveLength(3);

    await vi.advanceTimersByTimeAsync(120);

    await expect(request).resolves.toEqual({ name: 'cold-start' });
    expect(podMock.pods).toHaveLength(4);
    expect(service.getMetrics()).toMatchObject({
      pods: {
        total: 1,
        idle: 1,
        pending: 0
      },
      queueLength: 0,
      totalRequests: 1,
      errorRate: 0
    });
  });

  it('resets deterministic startup failure count after a startup timeout', async () => {
    vi.useFakeTimers();
    const service = createService(
      makeConfig({
        minPods: 0,
        maxPods: 1,
        maxRequestsPerPod: 1,
        queueTimeout: 20_000,
        startupRetryBaseDelay: 50,
        startupRetryMaxDelay: 120
      })
    );

    await service.initialize();

    podMock.startErrors.push(new Error('startup failed 1'), createStartupTimeoutError());
    const first = service.invoke({
      eventName: 'run',
      payload: { name: 'first' },
      returnStream: false
    });

    await vi.advanceTimersByTimeAsync(50);
    await expect(first).resolves.toEqual({ name: 'first' });

    podMock.startErrors.push(new Error('startup failed 2'), new Error('startup failed 3'));
    const second = service.invoke({
      eventName: 'run',
      payload: { name: 'second' },
      returnStream: false
    });

    await expect(second).resolves.toEqual({ name: 'second' });
    expect(podMock.pods).toHaveLength(6);
    expect(service.getMetrics()).toMatchObject({
      pods: {
        total: 0,
        idle: 0
      },
      totalRequests: 2,
      errorRate: 0
    });
  });

  it('updates live concurrency and adds pods when minPods increases', async () => {
    const service = createService(makeConfig({ minPods: 1, maxPods: 3 }));

    await service.initialize();
    await service.updateConfig({
      minPods: 3,
      maxPods: 3,
      maxConcurrentRequestsPerPod: 4
    });

    expect(podMock.pods).toHaveLength(3);
    expect(service.getMetrics()).toMatchObject({
      pods: {
        total: 3,
        idle: 3
      },
      minPods: 3,
      maxPods: 3
    });
    expect(podMock.pods.every((pod) => pod.isAvailable())).toBe(true);
  });

  it('rolls idle pods immediately and retires busy pods after release', async () => {
    const service = createService(makeConfig({ minPods: 1, maxPods: 2 }));
    const releaseBusy = createDeferred<string>();

    podMock.invokeHandlers.push(() => releaseBusy.promise);

    await service.initialize();
    const originalPod = podMock.pods[0];
    const busy = service.invoke({
      eventName: 'run',
      payload: { name: 'busy' },
      returnStream: false
    });
    await waitFor(() => expect(originalPod.activeRequests).toBe(1));

    await service.updateConfig({ podTimeout: 2000 });

    expect(podMock.pods).toHaveLength(2);
    expect(originalPod.killedWith).toBeUndefined();
    expect(service.getMetrics().pods.total).toBe(2);

    releaseBusy.resolve('busy-result');
    await expect(busy).resolves.toBe('busy-result');
    await waitFor(() => expect(originalPod.killedWith).toBe('SIGTERM'));
    expect(service.getMetrics().pods.total).toBe(1);
  });

  it('recycles a pod after it reaches maxRequestsPerPod', async () => {
    const service = createService(
      makeConfig({
        minPods: 0,
        maxPods: 1,
        maxRequestsPerPod: 1
      })
    );

    await service.initialize();
    await expect(
      service.invoke({
        eventName: 'run',
        payload: { value: 1 },
        returnStream: false
      })
    ).resolves.toEqual({ value: 1 });

    expect(service.getMetrics().pods.total).toBe(0);
    expect(podMock.pods[0].killedWith).toBe('SIGTERM');
  });

  it('rejects a queued request immediately when its AbortSignal aborts', async () => {
    let releaseBusy!: () => void;
    podMock.invokeHandlers.push(
      () =>
        new Promise((resolve) => {
          releaseBusy = () => resolve({ done: true });
        }),
      (args) => args.payload
    );

    const service = createService(
      makeConfig({
        minPods: 1,
        maxPods: 1,
        maxConcurrentRequestsPerPod: 1
      })
    );

    await service.initialize();
    const busy = service.invoke({
      eventName: 'run',
      payload: { block: true },
      returnStream: false
    });

    const controller = new AbortController();
    const queued = service.invoke({
      eventName: 'run',
      payload: { value: 2 },
      returnStream: false,
      options: {
        signal: controller.signal
      }
    });

    await waitFor(() => expect(service.getMetrics().queueLength).toBe(1));
    controller.abort();

    await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
    expect(service.getMetrics().queueLength).toBe(0);

    releaseBusy();
    await expect(busy).resolves.toEqual({ done: true });
    await service.destroy();
  });

  it('releases the pod and closes the stream when a running stream request is aborted', async () => {
    const activeStream = StreamData.create();
    podMock.invokeHandlers.push(() => activeStream);

    const service = createService(
      makeConfig({
        minPods: 1,
        maxPods: 1,
        maxConcurrentRequestsPerPod: 1
      })
    );

    await service.initialize();

    const controller = new AbortController();
    const stream = await service.invoke<Record<string, never>, unknown, true>({
      eventName: 'run',
      payload: {},
      returnStream: true,
      options: {
        invocationId: 'inv-stream-abort',
        signal: controller.signal
      }
    });

    const onClose = vi.fn();
    stream.onClose(onClose);

    controller.abort();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(podMock.pods[0].activeRequests).toBe(0);
    expect(service.getMetrics().errorRate).toBe(0);
    expect(runtimeMetricsMock.recorder.recordInvocationFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        failureKind: 'request_aborted'
      })
    );
    await service.destroy();
  });

  it('cleans up activeInvokeSessions when a queued request transferred via drainTo is aborted', async () => {
    let releaseBusy!: () => void;
    let releaseReplacementBusy!: () => void;
    podMock.invokeHandlers.push(
      () =>
        new Promise((resolve) => {
          releaseBusy = () => resolve({ done: true });
        }),
      () =>
        new Promise((resolve) => {
          releaseReplacementBusy = () => resolve({ done: true });
        })
    );

    const original = createService(
      makeConfig({
        minPods: 1,
        maxPods: 1,
        maxConcurrentRequestsPerPod: 1
      })
    );
    const replacement = createService(
      makeConfig({
        minPods: 1,
        maxPods: 1,
        maxConcurrentRequestsPerPod: 1
      })
    );

    await original.initialize();
    await replacement.initialize();

    const busyOriginal = original.invoke({
      eventName: 'run',
      payload: { block: true },
      returnStream: false
    });
    const busyReplacement = replacement.invoke({
      eventName: 'run',
      payload: { block: true },
      returnStream: false
    });

    const controller = new AbortController();
    const queued = original.invoke({
      eventName: 'run',
      payload: { value: 2 },
      returnStream: false,
      options: {
        invocationId: 'inv-transferred-abort',
        invoke: {
          uploadFile: vi.fn(),
          userInfo: vi.fn(),
          getWecomCorpToken: vi.fn()
        },
        signal: controller.signal
      }
    });

    await waitFor(() => expect(original.getMetrics().queueLength).toBe(1));
    const drainPromise = original.drainTo(replacement);
    await waitFor(() => expect(replacement.getMetrics().queueLength).toBe(1));

    const replacementSessions = (replacement as unknown as { activeInvokeSessions: Map<string, unknown> })
      .activeInvokeSessions;
    expect(replacementSessions.has('inv-transferred-abort')).toBe(true);

    controller.abort();
    await expect(queued).rejects.toMatchObject({ name: 'AbortError' });
    expect(replacementSessions.has('inv-transferred-abort')).toBe(false);
    expect(replacement.getMetrics().errorRate).toBe(0);

    releaseBusy();
    releaseReplacementBusy();
    await expect(busyOriginal).resolves.toEqual({ done: true });
    await expect(busyReplacement).resolves.toEqual({ done: true });
    await drainPromise;
    await replacement.destroy();
  });

  it('rejects with AbortError and records failure when a non-stream request aborts while pod.invoke is in flight', async () => {
    let releaseInvoke!: () => void;
    podMock.invokeHandlers.push(
      () =>
        new Promise((resolve) => {
          releaseInvoke = () => resolve({ ok: true });
        })
    );

    const service = createService(
      makeConfig({
        minPods: 1,
        maxPods: 1,
        maxConcurrentRequestsPerPod: 1
      })
    );

    await service.initialize();

    const controller = new AbortController();
    const pending = service.invoke({
      eventName: 'run',
      payload: { value: 1 },
      returnStream: false,
      options: {
        invocationId: 'inv-non-stream-abort',
        signal: controller.signal
      }
    });

    await waitFor(() => expect(releaseInvoke).toBeDefined());
    controller.abort();
    releaseInvoke();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(service.getMetrics().errorRate).toBe(0);
    expect(podMock.pods[0].activeRequests).toBe(0);
    await service.destroy();
  });

  it('rejects with AbortError, closes the stream, and releases the pod when a stream request aborts while pod.invoke is in flight', async () => {
    const activeStream = StreamData.create();
    let releaseInvoke!: () => void;
    podMock.invokeHandlers.push(
      () =>
        new Promise((resolve) => {
          releaseInvoke = () => resolve(activeStream);
        })
    );

    const service = createService(
      makeConfig({
        minPods: 1,
        maxPods: 1,
        maxConcurrentRequestsPerPod: 1
      })
    );

    await service.initialize();

    const controller = new AbortController();
    const pending = service.invoke({
      eventName: 'run',
      payload: { value: 1 },
      returnStream: true,
      options: {
        invocationId: 'inv-stream-inflight-abort',
        invoke: {
          uploadFile: vi.fn(),
          userInfo: vi.fn(),
          getWecomCorpToken: vi.fn()
        },
        signal: controller.signal
      }
    });

    await waitFor(() => expect(releaseInvoke).toBeDefined());
    controller.abort();
    releaseInvoke();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(activeStream.isClosed).toBe(true);
    expect(service.getMetrics().errorRate).toBe(0);
    expect(runtimeMetricsMock.recorder.recordInvocationFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        failureKind: 'request_aborted'
      })
    );
    expect(podMock.pods[0].activeRequests).toBe(0);
    expect(
      (service as unknown as { activeInvokeSessions: Map<string, unknown> }).activeInvokeSessions.has(
        'inv-stream-inflight-abort'
      )
    ).toBe(false);
    await service.destroy();
  });

  it('rejects immediately with AbortError during cold-start pod creation and lets the started pod serve queued work', async () => {
    let releaseStart!: () => void;
    podMock.startHandlers.push(
      () =>
        new Promise<void>((resolve) => {
          releaseStart = resolve;
        })
    );

    const service = createService(
      makeConfig({
        minPods: 0,
        maxPods: 1,
        maxConcurrentRequestsPerPod: 1
      })
    );

    await service.initialize();

    const controller = new AbortController();
    const abortedCall = service.invoke({
      eventName: 'run',
      payload: { value: 'aborted' },
      returnStream: false,
      options: {
        invocationId: 'inv-cold-start-abort',
        invoke: {
          uploadFile: vi.fn(),
          userInfo: vi.fn(),
          getWecomCorpToken: vi.fn()
        },
        signal: controller.signal
      }
    });

    await waitFor(() => expect(releaseStart).toBeDefined());

    // 第二个请求排队等待正在冷启动的 Pod
    const queuedCall = service.invoke({
      eventName: 'run',
      payload: { value: 'queued' },
      returnStream: false
    });

    controller.abort();

    // 不必等待 pod.start() 完成，已中止请求应立刻拒绝并记为 request_aborted
    await expect(abortedCall).rejects.toMatchObject({ name: 'AbortError' });
    expect(runtimeMetricsMock.recorder.recordInvocationFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        failureKind: 'request_aborted'
      })
    );
    expect(
      (service as unknown as { activeInvokeSessions: Map<string, unknown> }).activeInvokeSessions.has(
        'inv-cold-start-abort'
      )
    ).toBe(false);

    // 后台冷启动完成后，新 Pod 自动消费排队中的请求
    releaseStart();
    await expect(queuedCall).resolves.toEqual({ value: 'queued' });
    await service.destroy();
  });

  it('expires errorRate samples after the sliding window elapses', async () => {
    vi.useFakeTimers();
    const service = createService(makeConfig({ minPods: 1, maxPods: 1 }));
    podMock.invokeHandlers.push(() => Promise.reject(new Error('boom')));

    await service.initialize();

    await expect(
      service.invoke({
        eventName: 'run',
        payload: {},
        returnStream: false
      })
    ).rejects.toThrow('boom');

    expect(service.getMetrics()).toMatchObject({
      errorRate: 1,
      recentSampleCount: 1
    });

    vi.advanceTimersByTime(5 * 60_000 + 1);

    expect(service.getMetrics()).toMatchObject({
      errorRate: 0,
      recentSampleCount: 0
    });
    await service.destroy();
  });

  it('caps the errorRate sliding window at 200 recent outcomes so older failures are evicted', async () => {
    const service = createService(
      makeConfig({ minPods: 1, maxPods: 1, maxRequestsPerPod: 500 })
    );
    for (let i = 0; i < 10; i++) {
      podMock.invokeHandlers.push(() => Promise.reject(new Error(`fail-${i}`)));
    }

    await service.initialize();

    for (let i = 0; i < 10; i++) {
      await expect(
        service.invoke({
          eventName: 'run',
          payload: {},
          returnStream: false
        })
      ).rejects.toThrow(`fail-${i}`);
    }

    expect(service.getMetrics()).toMatchObject({
      errorRate: 1,
      recentSampleCount: 10
    });

    for (let i = 0; i < 200; i++) {
      await expect(
        service.invoke({
          eventName: 'run',
          payload: { ok: i },
          returnStream: false
        })
      ).resolves.toEqual({ ok: i });
    }

    expect(service.getMetrics()).toMatchObject({
      errorRate: 0,
      recentSampleCount: 200
    });
    await service.destroy();
  });

  it('forwards startupTimeoutMs to created pods and notifies onIdleEmpty when scaled to zero', async () => {
    vi.useFakeTimers();
    try {
      const onIdleEmpty = vi.fn();
      const service = new PluginService(
        'localPool@plugin-a@1.0.0@etag-1@team-1',
        '/fake/plugin.js',
        makeConfig({
          minPods: 0,
          maxPods: 1,
          idleTimeout: 1000,
          startupTimeoutMs: 25_000
        }),
        { onIdleEmpty }
      );
      services.push(service);

      await service.initialize();
      await expect(
        service.invoke({
          eventName: 'run',
          payload: { ok: true },
          returnStream: false
        })
      ).resolves.toEqual({ ok: true });

      expect(podMock.pods[0].options.startupTimeoutMs).toBe(25_000);
      expect(onIdleEmpty).not.toHaveBeenCalled();

      // Advance past idleTimeout + idle check interval (5000ms)
      vi.advanceTimersByTime(6000);

      expect(service.getMetrics().pods.total).toBe(0);
      expect(onIdleEmpty).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('forwards nodeOptions from service config to created pods', async () => {
    const service = createService(
      makeConfig({
        minPods: 1,
        maxPods: 1,
        nodeOptions: '--no-network-family-autoselection --dns-result-order=ipv4first'
      })
    );

    await service.initialize();

    expect(podMock.pods).toHaveLength(1);
    expect(podMock.pods[0].options.nodeOptions).toBe(
      '--no-network-family-autoselection --dns-result-order=ipv4first'
    );
  });
});
