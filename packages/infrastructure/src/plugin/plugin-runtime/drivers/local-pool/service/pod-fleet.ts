import { randomUUID } from 'node:crypto';

import { isPodStartupTimeoutError, PluginPod } from '../pod';
import type { PodStats } from '../types';

import type { ServiceRuntimeOptions } from './types';

const MAX_CONSECUTIVE_POD_STARTUP_FAILURES = 3;

export class PodFleet {
  private pods = new Map<string, PluginPod>();
  private retiringPods = new Set<string>();
  private pendingPods = 0;
  private consecutivePodStartupFailures = 0;
  private consecutivePodStartupTimeouts = 0;
  private podStartupDisabledError: Error | null = null;
  private podStartupRetryAfter = 0;

  constructor(private readonly options: ServiceRuntimeOptions) {}

  get size(): number {
    return this.pods.size;
  }

  get pending(): number {
    return this.pendingPods;
  }

  get hasConsecutiveStartupFailures(): boolean {
    return this.consecutivePodStartupFailures > 0;
  }

  get totalIncludingPending(): number {
    return this.pods.size + this.pendingPods;
  }

  values(): PluginPod[] {
    return [...this.pods.values()];
  }

  hasPod(podId: string): boolean {
    return this.pods.has(podId);
  }

  isRetiring(podId: string): boolean {
    return this.retiringPods.has(podId);
  }

  async ensureMinPods(): Promise<void> {
    const config = this.options.getConfig();
    const target = Math.min(config.minPods, config.maxPods);
    const creates: Promise<PluginPod>[] = [];

    // pendingPods 也计入容量，避免并发预热时超过 min/max 约束。
    while (this.totalIncludingPending < target && this.canScaleUp()) {
      creates.push(this.createPod());
    }

    await Promise.allSettled(creates);
    this.options.onPodStartupBlocked();
  }

  canScaleUp(): boolean {
    const config = this.options.getConfig();
    return (
      !this.podStartupDisabledError &&
      Date.now() >= this.podStartupRetryAfter &&
      this.totalIncludingPending < config.maxPods
    );
  }

  async createPod(): Promise<PluginPod> {
    if (this.podStartupDisabledError) {
      throw this.podStartupDisabledError;
    }
    if (!this.canScaleUp()) {
      throw new Error('Pod capacity reached');
    }

    const podId = randomUUID();
    const config = this.options.getConfig();
    const pod = new PluginPod(podId, {
      pluginPath: this.options.pluginPath,
      podTimeout: config.podTimeout,
      maxRequests: config.maxRequestsPerPod,
      maxOldSpaceSizeMb: config.maxOldSpaceSizeMb,
      nodeOptions: config.nodeOptions,
      terminationGracePeriod: config.terminationGracePeriod,
      startupTimeoutMs: config.startupTimeoutMs,
      maxConcurrentRequests: config.maxConcurrentRequestsPerPod,
      pluginPermissions: this.options.pluginPermissions,
      getInvokeSession: this.options.getInvokeSession,
      callbacks: {
        onError: (error: Error) => {
          this.handlePodError(pod, error);
        },
        onExit: ({ code, signal, wasRunning }) => {
          this.handlePodExit(pod, code, signal, wasRunning);
        },
        onTimeout: ({ requestId, method }) => {
          this.handlePodTimeout(pod, requestId, method);
        },
        onStdout: (line: string) => {
          this.options.callbacks.onPodLog?.({ podId, stream: 'stdout', message: line });
        },
        onStderr: (line: string) => {
          this.options.callbacks.onPodLog?.({ podId, stream: 'stderr', message: line });
        }
      }
    });

    // start() 完成前先占住 pending 额度，防止多个请求同时冷启动时冲破 maxPods。
    this.pendingPods++;
    try {
      await pod.start();
      this.recordPodStartupSuccess();
      this.pods.set(podId, pod);
      this.options.callbacks.onPodCreated?.();
      this.options.callbacks.onPodStartup?.({ outcome: 'success' });
      return pod;
    } catch (error) {
      const startupError = toError(error);
      this.recordPodStartupError(startupError);
      throw this.podStartupDisabledError ?? startupError;
    } finally {
      this.pendingPods--;
    }
  }

  selectAvailablePod(): PluginPod | null {
    const candidates = this.values().filter(
      (pod) => !this.retiringPods.has(pod.podId) && pod.isAvailable()
    );

    // 负载最轻、执行次数更少、更久未活跃的 Pod 优先，减少热点和寿命倾斜。
    candidates.sort(comparePodLoad);
    return candidates[0] ?? null;
  }

  shouldRecycle(pod: PluginPod): boolean {
    const info = pod.getInfo();
    const maxRequests = this.options.getConfig().maxRequestsPerPod;

    return (
      this.retiringPods.has(pod.podId) ||
      info.status === 'failed' ||
      info.status === 'terminating' ||
      (maxRequests > 0 && info.requestsExecuted >= maxRequests)
    );
  }

  recyclePod(pod: PluginPod): void {
    this.destroyPod(pod.podId);
  }

  destroyPod(podId: string, signal: NodeJS.Signals = 'SIGTERM'): void {
    const pod = this.pods.get(podId);
    if (!pod) {
      return;
    }

    this.retiringPods.delete(podId);
    pod.kill(signal);
    this.pods.delete(podId);
  }

  updateMaxConcurrentRequests(maxConcurrentRequests: number): void {
    for (const pod of this.pods.values()) {
      pod.updateMaxConcurrentRequests(maxConcurrentRequests);
    }
  }

  trimIdlePods(): void {
    const config = this.options.getConfig();
    const idlePods = this.values()
      .filter((pod) => pod.isIdle() && pod.getIdleTime() > config.idleTimeout)
      .sort(comparePodRetirementPriority);

    for (const pod of idlePods) {
      if (this.pods.size <= config.minPods) {
        break;
      }
      this.destroyPod(pod.podId);
    }
  }

  enforceMaxPods(): void {
    const config = this.options.getConfig();
    if (this.pods.size <= config.maxPods) {
      return;
    }

    const overflow = this.pods.size - config.maxPods;
    const candidates = this.values().sort(comparePodRetirementPriority).slice(0, overflow);

    for (const pod of candidates) {
      this.retiringPods.add(pod.podId);
      if (pod.isIdle()) {
        this.destroyPod(pod.podId);
      }
    }
  }

  async rollPods(): Promise<void> {
    const rollingPods = this.values();

    for (const pod of rollingPods) {
      if (!this.pods.has(pod.podId) || this.options.isDestroyed()) {
        continue;
      }

      this.retiringPods.add(pod.podId);

      // 先补后退，尽量让 podTimeout/maxRequestsPerPod 等配置变更不降低服务容量。
      if (this.canScaleUp()) {
        try {
          await this.createPod();
        } catch (error) {
          console.error(
            `[${this.options.serviceName}] Failed to create rolling replacement:`,
            error
          );
          this.options.onPodStartupBlocked();
          continue;
        }
      }

      if (pod.isIdle()) {
        this.destroyPod(pod.podId);
        continue;
      }

      if (this.totalIncludingPending < this.options.getConfig().minPods) {
        await this.ensureMinPods();
      }
    }
  }

  getStartupBlockedError(): Error | null {
    if (!this.podStartupDisabledError) {
      return null;
    }
    // 仍有存量或正在启动的 Pod 时，队列还有可能被处理；只在完全无 Pod 时对外暴露熔断错误。
    if (this.pods.size > 0 || this.pendingPods > 0) {
      return null;
    }
    return this.podStartupDisabledError;
  }

  getStats(): PodStats {
    let running = 0;
    let busy = 0;
    let idle = 0;

    for (const pod of this.pods.values()) {
      const info = pod.getInfo();
      if (info.status === 'running' || info.status === 'idle') {
        running++;
      }
      if (info.activeRequests > 0) {
        busy++;
      }
      if (info.status === 'idle' && info.activeRequests === 0) {
        idle++;
      }
    }

    return {
      total: this.pods.size,
      running,
      busy,
      idle,
      pending: this.pendingPods
    };
  }

  async destroy(options?: { force?: boolean; timeout?: number }): Promise<void> {
    this.retiringPods.clear();

    if (options?.force) {
      for (const pod of this.pods.values()) {
        pod.kill('SIGKILL');
      }
      this.pods.clear();
      return;
    }

    const timeout = options?.timeout ?? 30_000;
    const startedAt = Date.now();

    while (this.pods.size > 0) {
      if (Date.now() - startedAt > timeout) {
        for (const pod of this.pods.values()) {
          pod.kill('SIGKILL');
        }
        this.pods.clear();
        return;
      }

      const pods = this.values();
      if (pods.every((pod) => pod.isIdle())) {
        for (const pod of pods) {
          this.destroyPod(pod.podId);
        }
        return;
      }

      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  private async replaceIdlePod(pod: PluginPod): Promise<void> {
    if (!this.pods.has(pod.podId)) {
      return;
    }

    if (this.canScaleUp()) {
      try {
        await this.createPod();
        this.destroyPod(pod.podId);
        return;
      } catch (error) {
        console.error(`[${this.options.serviceName}] Failed to create rolling replacement:`, error);
        this.options.onPodStartupBlocked();
        return;
      }
    }

    this.destroyPod(pod.podId);
    await this.ensureMinPods();
  }

  private handlePodError(pod: PluginPod, error: Error): void {
    console.error(`Pod ${pod.podId} error:`, error);
  }

  private handlePodExit(
    pod: PluginPod,
    _code: number | null,
    _signal: string | null,
    wasRunning: boolean
  ): void {
    const wasTracked = this.pods.delete(pod.podId);
    this.retiringPods.delete(pod.podId);

    if (wasRunning) {
      this.options.onPodCrashed();
      this.options.callbacks.onPodCrashed?.();
    }

    // 尚未入池（启动阶段失败或已被主动销毁移除）且未处于运行态的退出，
    // 不再重复触发 ensureMinPods/onPodChanged，避免放大启动重试或并发扩容。
    if (!wasTracked && !wasRunning) {
      return;
    }

    if (!this.options.isDestroyed()) {
      void this.ensureMinPods().finally(() => {
        this.options.onPodChanged();
      });
    }

    this.options.onPodChanged();
  }

  private handlePodTimeout(pod: PluginPod, _requestId: string, method: string): void {
    console.error(`Pod ${pod.podId} request timeout: ${method}`);
  }

  private recordPodStartupSuccess(): void {
    this.consecutivePodStartupFailures = 0;
    this.consecutivePodStartupTimeouts = 0;
    this.podStartupDisabledError = null;
    this.podStartupRetryAfter = 0;
  }

  private recordPodStartupError(error: Error): void {
    if (isPodStartupTimeoutError(error)) {
      this.recordPodStartupTimeout(error);
      return;
    }

    this.recordPodStartupFailure(error);
  }

  private recordPodStartupTimeout(error: Error): void {
    this.consecutivePodStartupTimeouts++;
    this.consecutivePodStartupFailures = 0;
    const delayMs = getStartupRetryDelayMs({
      consecutiveTimeouts: this.consecutivePodStartupTimeouts,
      baseDelayMs: this.options.getConfig().startupRetryBaseDelay,
      maxDelayMs: this.options.getConfig().startupRetryMaxDelay
    });
    this.podStartupRetryAfter = Date.now() + delayMs;

    console.error(
      `[${this.options.serviceName}] Pod startup timed out; retrying after ${delayMs}ms`,
      error
    );
    this.options.callbacks.onPodStartup?.({ outcome: 'timeout' });
    this.options.onPodStartupRetryable(delayMs);
  }

  private recordPodStartupFailure(error: Error): void {
    this.consecutivePodStartupFailures++;
    this.consecutivePodStartupTimeouts = 0;
    this.podStartupRetryAfter = 0;
    console.error(
      `[${this.options.serviceName}] Pod startup failed (${this.consecutivePodStartupFailures}/${MAX_CONSECUTIVE_POD_STARTUP_FAILURES})`,
      error
    );
    this.options.callbacks.onPodStartup?.({ outcome: 'failure' });

    if (this.consecutivePodStartupFailures < MAX_CONSECUTIVE_POD_STARTUP_FAILURES) {
      return;
    }

    // 连续失败通常是插件入口或依赖损坏；禁用继续拉起，避免请求无限排队和刷屏重试。
    if (!this.podStartupDisabledError) {
      this.podStartupDisabledError = new Error(
        `[${this.options.serviceName}] Pod startup failed ${MAX_CONSECUTIVE_POD_STARTUP_FAILURES} times consecutively; pod creation has been disabled`
      );
      console.error(this.podStartupDisabledError);
    }
  }
}

function getStartupRetryDelayMs({
  consecutiveTimeouts,
  baseDelayMs,
  maxDelayMs
}: {
  consecutiveTimeouts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}): number {
  const exponentialDelayMs = baseDelayMs * 2 ** Math.max(0, consecutiveTimeouts - 1);
  return Math.min(maxDelayMs, exponentialDelayMs);
}

function comparePodLoad(a: PluginPod, b: PluginPod): number {
  const aInfo = a.getInfo();
  const bInfo = b.getInfo();

  return (
    aInfo.activeRequests - bInfo.activeRequests ||
    aInfo.requestsExecuted - bInfo.requestsExecuted ||
    aInfo.lastActiveAt - bInfo.lastActiveAt ||
    aInfo.createdAt - bInfo.createdAt ||
    aInfo.podId.localeCompare(bInfo.podId)
  );
}

function comparePodRetirementPriority(a: PluginPod, b: PluginPod): number {
  const aInfo = a.getInfo();
  const bInfo = b.getInfo();

  return (
    Number(b.isIdle()) - Number(a.isIdle()) ||
    bInfo.requestsExecuted - aInfo.requestsExecuted ||
    aInfo.lastActiveAt - bInfo.lastActiveAt
  );
}

function toError(error: unknown): Error {
  if (error instanceof Error) {
    return error;
  }
  return new Error(String(error));
}
