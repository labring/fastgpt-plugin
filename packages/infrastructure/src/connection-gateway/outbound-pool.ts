import { randomUUID } from 'node:crypto';

import type {
  OutboundEndpointRecord,
  OutboundEndpointState
} from '@fastgpt-plugin/connection-gateway-protocol';

import { normalizeError } from './gateway-error';
import type { InMemoryConnectionGatewayMetrics } from './metrics';
import type {
  OutboundDriver,
  OutboundDriverConnection,
  OutboundIncomingFrame
} from './outbound-driver.port';
import type { UplinkSinkRegistry } from './uplink-sink.registry';

export type OutboundLocalRuntimeState = {
  state: OutboundEndpointState;
  lastConnectedAt: number | null;
  lastError: string | null;
};

type EndpointRunner = {
  record: OutboundEndpointRecord;
  abortController: AbortController;
  connection: OutboundDriverConnection | null;
  connectPromise: Promise<void> | null;
  closingPromises: Set<Promise<void>>;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  attempt: number;
  connectionGen: number;
  stopped: boolean;
  runtime: OutboundLocalRuntimeState;
};

export type OutboundPoolManagerOptions = {
  nodeId: string;
  uplinkSinks: UplinkSinkRegistry;
  metrics: InMemoryConnectionGatewayMetrics;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  onError?: (error: Error, context?: Record<string, unknown>) => void;
};

/**
 * 出向长连接池管理器（负责 Driver 生命周期、退避重连、凭据热重建、先投递后 ACK 闭环）。
 */
export class OutboundPoolManager {
  private readonly drivers = new Map<string, OutboundDriver>();
  private readonly runners = new Map<string, EndpointRunner>();
  private readonly releasing = new Map<string, Promise<void>>();
  private readonly endpointOpGen = new Map<string, number>();
  private stopped = false;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;

  constructor(private readonly options: OutboundPoolManagerOptions) {
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 1_000;
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? 30_000;
  }

  registerDriver(driver: OutboundDriver): void {
    this.drivers.set(driver.name, driver);
  }

  getLocalStatus(endpointId: string): OutboundLocalRuntimeState | null {
    const runner = this.runners.get(endpointId);
    return runner ? { ...runner.runtime } : null;
  }

  async acquireEndpoint(record: OutboundEndpointRecord): Promise<void> {
    if (this.stopped) {
      return;
    }

    const opGen = this.bumpEndpointOpGen(record.endpointId);
    if (this.runners.has(record.endpointId) || this.releasing.has(record.endpointId)) {
      await this.releaseEndpointInternal(record.endpointId);
    }

    // 释放旧连接期间若并发触发了停机、releaseEndpoint 或更新的 acquire/update，立即中止建连防脑裂与死锁。
    if (this.stopped || this.endpointOpGen.get(record.endpointId) !== opGen) {
      return;
    }

    const runner: EndpointRunner = {
      record,
      abortController: new AbortController(),
      connection: null,
      connectPromise: null,
      closingPromises: new Set(),
      reconnectTimer: null,
      attempt: 0,
      connectionGen: 0,
      stopped: false,
      runtime: {
        state: 'connecting',
        lastConnectedAt: null,
        lastError: null
      }
    };
    this.runners.set(record.endpointId, runner);
    this.updateMetrics();
    await this.connectRunner(runner);
  }

  async updateEndpoint(record: OutboundEndpointRecord): Promise<void> {
    await this.acquireEndpoint(record);
  }

  /**
   * 立即向全部在途建连发送中止信号（不等待清理完成），供停机阶段打破调度等待避免死锁。
   */
  abortAll(): void {
    this.stopped = true;
    for (const runner of this.runners.values()) {
      runner.stopped = true;
      runner.abortController.abort('shutdown');
      if (runner.reconnectTimer) {
        clearTimeout(runner.reconnectTimer);
        runner.reconnectTimer = null;
      }
    }
  }

  async releaseEndpoint(endpointId: string): Promise<void> {
    this.bumpEndpointOpGen(endpointId);
    await this.releaseEndpointInternal(endpointId);
  }

  private async releaseEndpointInternal(endpointId: string): Promise<void> {
    const inFlightRelease = this.releasing.get(endpointId);
    if (inFlightRelease) {
      await inFlightRelease;
      // 若释放期间又注册了新 runner，继续一并释放。
      if (!this.runners.has(endpointId)) {
        return;
      }
    }

    const runner = this.runners.get(endpointId);
    if (!runner) {
      return;
    }

    this.runners.delete(endpointId);
    runner.stopped = true;
    runner.connectionGen += 1;
    runner.abortController.abort('released');
    if (runner.reconnectTimer) {
      clearTimeout(runner.reconnectTimer);
      runner.reconnectTimer = null;
    }

    const releasePromise = (async () => {
      // 必须等待在途 driver.connect() 与断连回调中的 staleConn.close() 收尾，再允许释放 Redis 租约。
      if (runner.connectPromise) {
        await runner.connectPromise.catch(() => {});
      }
      if (runner.connection) {
        const conn = runner.connection;
        runner.connection = null;
        await conn.close().catch(() => {});
      }
      if (runner.closingPromises.size > 0) {
        await Promise.allSettled([...runner.closingPromises]);
      }
      this.updateMetrics();
    })();

    this.releasing.set(endpointId, releasePromise);
    try {
      await releasePromise;
    } finally {
      if (this.releasing.get(endpointId) === releasePromise) {
        this.releasing.delete(endpointId);
      }
    }
  }

  async stop(): Promise<void> {
    this.abortAll();
    const ids = new Set<string>([...this.runners.keys(), ...this.releasing.keys()]);
    await Promise.all([...ids].map((id) => this.releaseEndpoint(id)));
  }

  private bumpEndpointOpGen(endpointId: string): number {
    const next = (this.endpointOpGen.get(endpointId) ?? 0) + 1;
    this.endpointOpGen.set(endpointId, next);
    return next;
  }

  private async connectRunner(runner: EndpointRunner): Promise<void> {
    if (runner.stopped) {
      return;
    }

    const driver = this.drivers.get(runner.record.driver);
    if (!driver) {
      runner.runtime.state = 'error';
      runner.runtime.lastError = `Unknown outbound driver: ${runner.record.driver}`;
      this.updateMetrics();
      return;
    }

    const gen = ++runner.connectionGen;
    const isStale = () => runner.stopped || runner.connectionGen !== gen;

    runner.runtime.state = runner.attempt === 0 ? 'connecting' : 'reconnecting';
    this.updateMetrics();

    let attemptPromise: Promise<void> | null = null;
    attemptPromise = (async () => {
      try {
        const conn = await driver.connect({
          record: runner.record,
          signal: runner.abortController.signal,
          onConnected: () => {
            if (isStale()) return;
            runner.attempt = 0;
            runner.runtime.state = 'connected';
            runner.runtime.lastConnectedAt = Date.now();
            runner.runtime.lastError = null;
            this.updateMetrics();
            void this.options.uplinkSinks
              .deliver(
                {
                  id: randomUUID(),
                  kind: 'outbound.connected',
                  namespace: runner.record.namespace,
                  connectionId: runner.record.endpointId,
                  nodeId: this.options.nodeId,
                  timestamp: Date.now()
                },
                { ignoreMissing: true }
              )
              .catch(() => {});
          },
          onFrame: (frame) => this.handleIncomingFrame(runner, gen, frame),
          onError: (error) => {
            if (isStale()) return;
            runner.runtime.lastError = error.message;
            this.options.onError?.(error, {
              endpointId: runner.record.endpointId,
              driver: runner.record.driver
            });
          },
          onDisconnected: (reason) => {
            if (isStale()) return;
            // 立即推进代际号，防止同一连接重复或迟到的 onDisconnected 误清后续新连接或触发双连。
            runner.connectionGen += 1;
            const staleConn = runner.connection;
            runner.connection = null;
            if (staleConn) {
              const closeTask = staleConn.close().catch(() => {});
              runner.closingPromises.add(closeTask);
              void closeTask.finally(() => {
                runner.closingPromises.delete(closeTask);
              });
            }
            runner.runtime.state = 'reconnecting';
            if (reason) {
              runner.runtime.lastError = reason;
            }
            this.updateMetrics();
            void this.options.uplinkSinks
              .deliver(
                {
                  id: randomUUID(),
                  kind: 'outbound.disconnected',
                  namespace: runner.record.namespace,
                  connectionId: runner.record.endpointId,
                  nodeId: this.options.nodeId,
                  timestamp: Date.now(),
                  ...(reason ? { meta: { reason } } : {})
                },
                { ignoreMissing: true }
              )
              .catch(() => {});
            this.scheduleReconnect(runner);
          }
        });

        if (isStale()) {
          await conn.close().catch(() => {});
          return;
        }

        runner.connection = conn;
      } catch (error) {
        if (isStale()) {
          return;
        }
        const normalized = normalizeError(error);
        runner.runtime.state = 'reconnecting';
        runner.runtime.lastError = normalized.message;
        this.updateMetrics();
        this.options.onError?.(normalized, {
          endpointId: runner.record.endpointId,
          driver: runner.record.driver,
          attempt: runner.attempt
        });
        this.scheduleReconnect(runner);
      } finally {
        if (runner.connectPromise === attemptPromise) {
          runner.connectPromise = null;
        }
      }
    })();

    runner.connectPromise = attemptPromise;
    await attemptPromise;
  }

  private async handleIncomingFrame(
    runner: EndpointRunner,
    gen: number,
    frame: OutboundIncomingFrame
  ): Promise<void> {
    if (runner.stopped || runner.connectionGen !== gen) {
      return;
    }
    try {
      // 关键不变量：必须先确认上行 Sink 投递成功，再回平台 ACK，保障 at-least-once。
      await this.options.uplinkSinks.deliver({
        id: frame.eventId ?? randomUUID(),
        kind: 'outbound.frame',
        namespace: runner.record.namespace,
        connectionId: runner.record.endpointId,
        nodeId: this.options.nodeId,
        timestamp: Date.now(),
        payload: frame.payload,
        ...(frame.meta ? { meta: frame.meta } : {})
      });
      if (runner.stopped || runner.connectionGen !== gen) {
        return;
      }
      await frame.ack();
    } catch (error) {
      this.options.metrics.recordOutboundDeliveryFailure();
      const normalized = normalizeError(error);
      this.options.onError?.(normalized, {
        endpointId: runner.record.endpointId,
        eventId: frame.eventId,
        phase: 'outbound.frame'
      });
    }
  }

  private scheduleReconnect(runner: EndpointRunner): void {
    if (runner.stopped || runner.reconnectTimer) {
      return;
    }

    const delayMs = Math.min(
      this.reconnectMaxDelayMs,
      this.reconnectBaseDelayMs * 2 ** runner.attempt
    );
    runner.attempt += 1;
    runner.reconnectTimer = setTimeout(() => {
      runner.reconnectTimer = null;
      void this.connectRunner(runner);
    }, delayMs);
    if (typeof runner.reconnectTimer === 'object' && 'unref' in runner.reconnectTimer) {
      runner.reconnectTimer.unref();
    }
  }

  private updateMetrics(): void {
    let connectedEndpoints = 0;
    for (const runner of this.runners.values()) {
      if (runner.runtime.state === 'connected') {
        connectedEndpoints += 1;
      }
    }
    this.options.metrics.setOutboundCounts({
      ownedEndpoints: this.runners.size,
      connectedEndpoints
    });
  }
}
