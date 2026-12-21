import { randomUUID } from 'node:crypto';

import type { InvokePort } from '@domain/ports/invoke.port';
import type { PluginInvokeEventNameType } from '@domain/ports/plugin/plugin-runtime-manager.port';
import type { PluginPermissionEnumType } from '@domain/value-objects/permission.vo';
import { StreamData } from '@domain/value-objects/stream.vo';
import { getRuntimeMetrics, type RuntimeFailureKind } from '@infrastructure/metrics';
import { bindAbortListener, createAbortError, isAbortError, raceWithAbort } from '@shared/utils/abort';

import type { PluginPod } from '../pod';
import type {
  DestroyOptions,
  InvokeOptions,
  LocalPoolServiceConfigType as ServiceConfig,
  PluginServiceCallbacks,
  ServiceMetrics
} from '../types';
import { LocalPoolServiceConfigSchema } from '../types';

import { PodFleet } from './pod-fleet';
import { createServiceRequest, isQueueFullError } from './request';
import { RequestQueue } from './request-queue';
import { ServiceStats } from './stats';
import type { ServiceRequest } from './types';

export class PluginService {
  private config: ServiceConfig;
  private readonly fleet: PodFleet;
  private readonly queue: RequestQueue;
  private readonly stats = new ServiceStats();
  // 流式调用期间，子进程可能反向请求宿主能力；这里用 invocationId 把两端会话绑定起来。
  private readonly activeInvokeSessions = new Map<string, InvokePort>();
  private initialized = false;
  private destroyed = false;
  private drainingTo: PluginService | null = null;
  private idleCheckTimer: NodeJS.Timeout | null = null;
  private startupRetryTimer: NodeJS.Timeout | null = null;

  constructor(
    public readonly serviceName: string,
    private readonly pluginPath: string,
    config: ServiceConfig,
    private readonly callbacks: PluginServiceCallbacks = {},
    private readonly pluginPermissions: PluginPermissionEnumType[] = []
  ) {
    this.config = this.validateConfig(config);
    this.fleet = new PodFleet({
      serviceName,
      pluginPath,
      getConfig: () => this.config,
      callbacks,
      pluginPermissions,
      getInvokeSession: (invocationId?: string) =>
        invocationId ? this.activeInvokeSessions.get(invocationId) : undefined,
      isDestroyed: () => this.destroyed,
      onPodCrashed: () => {
        this.stats.recordCrash();
        getRuntimeMetrics().recordPodCrash(this.getRuntimeMetricAttributes());
      },
      onPodChanged: () => {
        this.processQueue();
      },
      onPodStartupBlocked: () => {
        this.rejectQueuedRequestsIfPodStartupDisabled();
      },
      onPodStartupRetryable: (delayMs) => {
        this.scheduleStartupRetry(delayMs);
      }
    });
    this.queue = new RequestQueue({
      maxSize: () => this.config.maxQueueSize,
      timeoutMs: () => this.config.queueTimeout,
      onTimeout: (request, error) => {
        this.recordRequestFailed(request, error, 'queue_timeout');
        this.cleanupInvokeSession(request.options?.invocationId);
      },
      onAbort: (request, error) => {
        this.recordRequestFailed(request, error);
        this.cleanupInvokeSession(request.options?.invocationId);
      }
    });
  }

  async initialize(): Promise<void> {
    if (this.initialized) {
      throw new Error('Service already initialized');
    }
    if (this.destroyed) {
      throw new Error('Service already destroyed');
    }

    await this.fleet.ensureMinPods();
    this.startIdleCheck();
    this.initialized = true;
  }

  async invoke<P, R, S extends boolean>({
    eventName,
    payload,
    returnStream,
    options
  }: {
    eventName: PluginInvokeEventNameType;
    payload: P;
    returnStream: S;
    options?: InvokeOptions;
  }): Promise<S extends true ? StreamData<R> : R> {
    if (this.drainingTo) {
      return this.drainingTo.invoke({
        eventName,
        payload,
        returnStream,
        options
      });
    }

    this.assertReady();
    if (options?.signal?.aborted) {
      throw createAbortError(options.signal.reason);
    }

    this.stats.recordRequest();

    const startedAt = Date.now();
    const resolvedOptions = this.resolveInvokeOptions(options);
    getRuntimeMetrics().recordInvocationStarted(this.getRuntimeMetricAttributes());
    const availablePod = this.fleet.selectAvailablePod();

    // 快路径：已有可用 Pod 时立即派发，并同步把 Pod 标记为忙碌。
    if (availablePod) {
      const { request, promise } = createServiceRequest({
        eventName,
        payload,
        returnStream,
        options: resolvedOptions,
        startedAt
      });
      this.executeRequest(request, availablePod);
      return promise as Promise<S extends true ? StreamData<R> : R>;
    }

    const createdPod = await this.createPodForImmediateInvoke(resolvedOptions?.signal);
    if (resolvedOptions?.signal?.aborted) {
      const abortError = createAbortError(resolvedOptions.signal.reason);
      this.recordPreRequestFailure(abortError, resolvedOptions.invocationId);
      if (createdPod) {
        this.processQueue();
      }
      throw abortError;
    }
    if (createdPod) {
      // 冷启动成功后直接派发，避免进入队列增加一次调度延迟。
      const { request, promise } = createServiceRequest({
        eventName,
        payload,
        returnStream,
        options: resolvedOptions,
        startedAt
      });
      this.executeRequest(request, createdPod);
      return promise as Promise<S extends true ? StreamData<R> : R>;
    }

    // Pod 连续启动失败后会触发启动熔断；当没有存量 Pod 可兜底时，新请求直接失败。
    const startupBlockedError = this.fleet.getStartupBlockedError();
    if (startupBlockedError) {
      this.recordPreRequestFailure(
        startupBlockedError,
        resolvedOptions?.invocationId,
        'startup_blocked'
      );
      throw startupBlockedError;
    }

    return this.queueAndWait({
      eventName,
      payload,
      returnStream,
      options: resolvedOptions,
      startedAt
    }) as Promise<S extends true ? StreamData<R> : R>;
  }

  getMetrics(): ServiceMetrics {
    return this.stats.toMetrics(this.fleet.getStats(), this.queue.length, this.config);
  }

  async updateConfig(partial: Partial<ServiceConfig>): Promise<void> {
    const previous = this.config;
    const next = this.validateConfig({
      ...this.config,
      ...partial
    });

    this.config = next;

    if (previous.maxConcurrentRequestsPerPod !== next.maxConcurrentRequestsPerPod) {
      this.fleet.updateMaxConcurrentRequests(next.maxConcurrentRequestsPerPod);
    }

    await this.fleet.ensureMinPods();

    if (shouldRollPods(previous, next)) {
      await this.fleet.rollPods();
    }

    this.fleet.enforceMaxPods();
    this.fleet.trimIdlePods();
    this.processQueue();
  }

  async destroy(options?: DestroyOptions): Promise<void> {
    if (this.destroyed) {
      return;
    }

    this.destroyed = true;

    if (this.idleCheckTimer) {
      clearInterval(this.idleCheckTimer);
      this.idleCheckTimer = null;
    }
    if (this.startupRetryTimer) {
      clearTimeout(this.startupRetryTimer);
      this.startupRetryTimer = null;
    }

    this.queue.rejectAll(new Error('Service closed'), (request) => {
      this.cleanupInvokeSession(request.options?.invocationId);
    });
    this.activeInvokeSessions.clear();

    await this.fleet.destroy(options);
  }

  async drainTo(replacement: PluginService, options?: DestroyOptions): Promise<void> {
    if (replacement === this) {
      throw new Error('Cannot drain service to itself');
    }
    if (this.destroyed) {
      return;
    }

    this.drainingTo = replacement;

    const queuedRequests = this.queue.drain();
    this.moveInvokeSessionsTo(replacement, queuedRequests);
    replacement.acceptTransferredRequests(queuedRequests);

    await this.destroyWhenDrained(options);
  }

  private validateConfig(config: ServiceConfig): ServiceConfig {
    return LocalPoolServiceConfigSchema.parse(config);
  }

  private assertReady(): void {
    if (!this.initialized) {
      throw new Error('Service not initialized');
    }
    if (this.destroyed) {
      throw new Error('Service already closed');
    }
  }

  private acceptTransferredRequests(requests: ServiceRequest[]): void {
    this.assertReady();
    for (const request of requests) {
      try {
        this.stats.recordRequest();
        this.queue.append(request);
      } catch (error) {
        const normalizedError = toError(error);
        this.recordRequestFailed(request, normalizedError);
        this.cleanupInvokeSession(request.options?.invocationId);
        request.reject(normalizedError);
      }
    }
    this.processQueue();
  }

  private moveInvokeSessionsTo(replacement: PluginService, requests: ServiceRequest[]): void {
    for (const request of requests) {
      const invocationId = request.options?.invocationId;
      if (!invocationId) {
        continue;
      }

      const invokeSession = this.activeInvokeSessions.get(invocationId);
      if (!invokeSession) {
        continue;
      }

      replacement.activeInvokeSessions.set(invocationId, invokeSession);
      this.activeInvokeSessions.delete(invocationId);
    }
  }

  private async destroyWhenDrained(options?: DestroyOptions): Promise<void> {
    this.destroyed = true;

    if (this.idleCheckTimer) {
      clearInterval(this.idleCheckTimer);
      this.idleCheckTimer = null;
    }
    if (this.startupRetryTimer) {
      clearTimeout(this.startupRetryTimer);
      this.startupRetryTimer = null;
    }

    this.queue.rejectAll(new Error('Service closed'), (request) => {
      this.cleanupInvokeSession(request.options?.invocationId);
    });

    await this.fleet.destroy(options);
    this.activeInvokeSessions.clear();
  }

  private async createPodForImmediateInvoke(signal?: AbortSignal): Promise<PluginPod | null> {
    if (!this.fleet.canScaleUp()) {
      return null;
    }
    // 刚经历过启动失败且已有探测 Pod 正在拉起时，不再并发拉起额外 Pod，转由队列等待本次探测结果。
    if (this.fleet.hasConsecutiveStartupFailures && this.fleet.pending > 0) {
      return null;
    }

    const createPromise = this.fleet.createPod().catch((error) => {
      console.error(`[${this.serviceName}] Failed to create pod, queuing request:`, error);
      this.rejectQueuedRequestsIfPodStartupDisabled();
      return null;
    });

    return raceWithAbort(createPromise, signal, () => {
      // 仅唤醒已中止的调用方；后台仍在启动的 Pod 完成后仍归入池中并尝试消费队列。
      void createPromise.then((pod) => {
        if (pod) {
          this.processQueue();
        }
      });
    });
  }

  private queueAndWait(input: Parameters<typeof createServiceRequest>[0]): Promise<unknown> {
    try {
      const promise = this.queue.enqueue(input);
      this.processQueue();
      return promise;
    } catch (error) {
      this.recordPreRequestFailure(error, input.options?.invocationId);
      return Promise.reject(error);
    }
  }

  private processQueue(): void {
    if (this.destroyed) {
      return;
    }

    // 队列由 Pod 创建、释放、配置更新和崩溃恢复等事件驱动；只要有容量就持续 drain。
    while (this.queue.length > 0) {
      const pod = this.fleet.selectAvailablePod();
      if (!pod) {
        this.rejectQueuedRequestsIfPodStartupDisabled();
        this.scaleUpForQueuedWork();
        return;
      }

      const request = this.queue.shift();
      if (!request) {
        return;
      }

      this.executeRequest(request, pod);
    }
  }

  private scaleUpForQueuedWork(): void {
    if (!this.fleet.canScaleUp()) {
      return;
    }

    // 正在拉起的 Pod 容量已足以覆盖当前排队请求时，不再重复扩容。
    const pendingCapacity = this.fleet.pending * this.config.maxConcurrentRequestsPerPod;
    if (pendingCapacity >= this.queue.length) {
      return;
    }
    // 连续启动失败恢复期间串行探测，避免单次排队请求把失败重试放大到 maxPods。
    if (this.fleet.hasConsecutiveStartupFailures && this.fleet.pending > 0) {
      return;
    }

    // 扩容是异步补容量：成功后继续消费队列，失败后重新检查启动熔断并尝试用存量 Pod 处理。
    void this.fleet
      .createPod()
      .then(() => {
        this.processQueue();
      })
      .catch(() => {
        this.rejectQueuedRequestsIfPodStartupDisabled();
        this.processQueue();
      });
  }

  private executeRequest(request: ServiceRequest, pod: PluginPod): void {
    void this.runRequest(request, pod);
  }

  private async runRequest(request: ServiceRequest, pod: PluginPod): Promise<void> {
    const executionStartedAt = Date.now();
    const signal = request.options?.signal;
    const invocationId = request.options?.invocationId;

    const handlePreStreamAbort = () => {
      this.cleanupInvokeSession(invocationId);
    };

    const failRequest = (error: Error) => {
      this.recordRequestFailed(request, error);
      this.cleanupInvokeSession(invocationId);
      this.releasePod(pod);
      request.reject(error);
    };

    if (signal?.aborted) {
      failRequest(createAbortError(signal.reason));
      return;
    }

    const cleanupPreStreamAbort = bindAbortListener(signal, handlePreStreamAbort);

    try {
      const result = await pod.invoke({
        eventName: request.eventName,
        payload: request.payload,
        returnStream: request.returnStream,
        options: request.options
      });

      cleanupPreStreamAbort();

      if (signal?.aborted) {
        if (result instanceof StreamData) {
          result.close();
          pod.completeStreamRequest();
        }
        failRequest(createAbortError(signal.reason));
        return;
      }

      // 普通结果可立即释放资源；流式结果需要等 stream end/error/close/abort 后再释放。
      if (result instanceof StreamData) {
        this.bindStreamLifecycle({
          request,
          pod,
          result,
          executionStartedAt
        });
        request.resolve(result);
        return;
      }

      this.recordRequestCompleted(request);
      this.cleanupInvokeSession(invocationId);
      this.releasePod(pod);
      request.resolve(result);
    } catch (error) {
      cleanupPreStreamAbort();
      failRequest(toError(error));
    }
  }

  private recordRequestCompleted(request: ServiceRequest): void {
    const duration = Date.now() - request.startedAt;
    this.stats.recordCompleted(duration);
    getRuntimeMetrics().recordInvocationCompleted({
      ...this.getRuntimeMetricAttributes(),
      durationMs: duration
    });
    this.callbacks.onRequestCompleted?.({ requestId: request.requestId, duration });
  }

  private recordFailureMetrics(failureKind: RuntimeFailureKind): void {
    if (failureKind !== 'request_aborted') {
      this.stats.recordFailed();
    }
    getRuntimeMetrics().recordInvocationFailed({
      ...this.getRuntimeMetricAttributes(),
      failureKind
    });
  }

  private recordPreRequestFailure(
    error: unknown,
    invocationId?: string,
    failureKind: RuntimeFailureKind = getRuntimeFailureKind(error)
  ): void {
    this.recordFailureMetrics(failureKind);
    this.cleanupInvokeSession(invocationId);
  }

  private recordRequestFailed(
    request: ServiceRequest,
    error: unknown,
    failureKind: RuntimeFailureKind = getRuntimeFailureKind(error)
  ): void {
    this.recordFailureMetrics(failureKind);
    this.callbacks.onRequestFailed?.({ requestId: request.requestId, error, failureKind });
  }

  private releasePod(pod: PluginPod): void {
    if (this.destroyed) {
      return;
    }

    if (this.fleet.hasPod(pod.podId) && this.fleet.shouldRecycle(pod)) {
      this.fleet.recyclePod(pod);
      void this.fleet.ensureMinPods().finally(() => {
        this.processQueue();
      });
      return;
    }

    this.processQueue();
  }

  private rejectQueuedRequestsIfPodStartupDisabled(): void {
    const error = this.fleet.getStartupBlockedError();
    if (!error) {
      return;
    }

    this.queue.rejectAll(error, (request) => {
      this.recordRequestFailed(request, error, 'startup_blocked');
      this.cleanupInvokeSession(request.options?.invocationId);
    });
  }

  private getRuntimeMetricAttributes() {
    const [, pluginId, pluginVersion, pluginEtag] = this.serviceName.split('@');

    return {
      runtimeMode: 'localPool' as const,
      pluginId,
      pluginVersion,
      pluginEtag
    };
  }

  private resolveInvokeOptions(options?: InvokeOptions): InvokeOptions | undefined {
    if (!options?.invoke) {
      return options;
    }

    const invocationId = options.invocationId ?? randomUUID();
    this.activeInvokeSessions.set(invocationId, options.invoke);

    return {
      ...options,
      invocationId
    };
  }

  private bindStreamLifecycle({
    request,
    pod,
    result,
    executionStartedAt
  }: {
    request: ServiceRequest;
    pod: PluginPod;
    result: StreamData<unknown>;
    executionStartedAt: number;
  }): void {
    let released = false;
    let timeout: NodeJS.Timeout | undefined;
    let cleanupAbortListener: () => void = () => {};
    const signal = request.options?.signal;
    const invocationId = request.options?.invocationId;

    const handleAbort = () => {
      result.close();
    };

    const cleanup = () => {
      if (released) {
        return false;
      }

      released = true;
      cleanupAbortListener();
      if (timeout) {
        clearTimeout(timeout);
        timeout = undefined;
      }
      this.cleanupInvokeSession(invocationId);
      pod.completeStreamRequest();
      this.releasePod(pod);
      return true;
    };

    result
      .onEnd(() => {
        if (!cleanup()) {
          return;
        }
        this.recordRequestCompleted(request);
      })
      .onError((error) => {
        if (!cleanup()) {
          return;
        }
        this.recordRequestFailed(request, error);
      });

    result.onClose(() => {
      if (!cleanup()) {
        return;
      }
      if (signal?.aborted) {
        this.recordRequestFailed(request, createAbortError(signal.reason));
        return;
      }
      this.recordRequestCompleted(request);
    });

    cleanupAbortListener = bindAbortListener(signal, handleAbort);

    if (released) {
      return;
    }

    const timeoutMs = request.options?.timeout ?? this.config.podTimeout;
    const elapsedMs = Date.now() - executionStartedAt;
    const remainingMs = Math.max(1, timeoutMs - elapsedMs);

    timeout = setTimeout(() => {
      const error = createPluginInvokeTimeoutError({
        request,
        timeoutMs
      });

      pod.kill();
      result.fail(error);
    }, remainingMs);
    timeout.unref?.();
  }

  private cleanupInvokeSession(invocationId?: string): void {
    if (!invocationId) {
      return;
    }
    this.activeInvokeSessions.delete(invocationId);
  }

  private startIdleCheck(): void {
    this.idleCheckTimer = setInterval(() => {
      this.fleet.trimIdlePods();
      if (this.fleet.size === 0 && this.fleet.pending === 0 && this.queue.length === 0) {
        this.callbacks.onIdleEmpty?.();
      }
    }, 5000);
    this.idleCheckTimer.unref?.();
  }

  private scheduleStartupRetry(delayMs: number): void {
    if (this.destroyed) {
      return;
    }

    if (this.startupRetryTimer) {
      clearTimeout(this.startupRetryTimer);
    }

    this.startupRetryTimer = setTimeout(() => {
      this.startupRetryTimer = null;
      if (this.destroyed) {
        return;
      }

      void this.fleet.ensureMinPods().finally(() => {
        this.processQueue();
      });
    }, delayMs);
  }
}

function shouldRollPods(previous: ServiceConfig, next: ServiceConfig): boolean {
  return (
    previous.podTimeout !== next.podTimeout || previous.maxRequestsPerPod !== next.maxRequestsPerPod
  );
}

function toError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }
  return new Error(String(error));
}

function getRuntimeFailureKind(error: unknown): RuntimeFailureKind {
  if (!(error instanceof Error)) {
    return 'unknown';
  }

  const code = (error as { code?: unknown }).code;
  if (code === 'REQUEST_TIMEOUT') {
    return 'pod_invoke_error';
  }

  if (isAbortError(error)) {
    return 'request_aborted';
  }

  if (isQueueFullError(error)) {
    return 'queue_overflow';
  }

  return 'pod_invoke_error';
}

function createPluginInvokeTimeoutError({
  request,
  timeoutMs
}: {
  request: ServiceRequest;
  timeoutMs: number;
}): Error & { code: 'REQUEST_TIMEOUT'; requestId: string; method: string; timeoutMs: number } {
  return Object.assign(
    new Error(
      `Plugin invocation timed out after ${timeoutMs}ms while handling event "${request.eventName}"`
    ),
    {
      code: 'REQUEST_TIMEOUT' as const,
      requestId: request.requestId,
      method: request.eventName,
      timeoutMs
    }
  );
}
