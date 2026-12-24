import type { OutboundEndpointRecord } from '@fastgpt-plugin/connection-gateway-protocol';

import type { ClusterStatePort } from './cluster-state.port';
import { normalizeError } from './gateway-error';
import type { OutboundEndpointStorePort } from './outbound-endpoint.store';
import { selectOwnedEndpoints } from './rendezvous-hash';

export const OUTBOUND_SYNC_BROADCAST_CHANNEL = 'outbound-sync';

export function makeOutboundLeaseKey(endpointId: string): string {
  return `outbound:${endpointId}`;
}

export type OutboundShardSchedulerOptions = {
  nodeId: string;
  clusterState: ClusterStatePort;
  endpointStore: OutboundEndpointStorePort;
  leaseTtlMs: number;
  reconcileIntervalMs: number;
  onAcquire: (record: OutboundEndpointRecord) => Promise<void>;
  onUpdate: (record: OutboundEndpointRecord) => Promise<void>;
  onRelease: (endpointId: string) => Promise<void>;
  onError?: (error: Error, context?: Record<string, unknown>) => void;
};

/**
 * 出向连接池分布式分片与租约调度器：
 * - 通过 Rendezvous Hashing 按存活 outbound 节点集合计算本机归属子集；
 * - 建连前强制抢占 Redis 租约（SET NX PX），失去归属或关闭时先断外连再释放租约防脑裂；
 * - 支持 Pub/Sub 广播即时触发 + 定时对账兜底。
 */
export class OutboundShardScheduler {
  private readonly leasedVersions = new Map<string, number>();
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private leaseRenewTimer: ReturnType<typeof setInterval> | null = null;
  private unsubscribeBroadcast: (() => Promise<void>) | null = null;
  private reconcilePromise: Promise<void> | null = null;
  private renewPromise: Promise<void> | null = null;
  private lockTail: Promise<void> = Promise.resolve();
  private reconcilePending = false;
  private stopped = false;

  constructor(private readonly options: OutboundShardSchedulerOptions) {}

  getOwnedEndpointIds(): string[] {
    return [...this.leasedVersions.keys()];
  }

  async start(): Promise<void> {
    this.stopped = false;

    this.unsubscribeBroadcast = await this.options.clusterState.subscribeBroadcast(
      OUTBOUND_SYNC_BROADCAST_CHANNEL,
      () => {
        void this.reconcile();
      }
    );

    await this.reconcile();

    const renewIntervalMs = Math.max(500, Math.floor(this.options.leaseTtlMs / 3));
    this.leaseRenewTimer = setInterval(() => {
      void this.renewOwnedLeases();
    }, renewIntervalMs);
    if (typeof this.leaseRenewTimer === 'object' && 'unref' in this.leaseRenewTimer) {
      this.leaseRenewTimer.unref();
    }

    this.reconcileTimer = setInterval(() => {
      void this.reconcile();
    }, this.options.reconcileIntervalMs);
    if (typeof this.reconcileTimer === 'object' && 'unref' in this.reconcileTimer) {
      this.reconcileTimer.unref();
    }
  }

  async reconcile(): Promise<void> {
    if (this.stopped) {
      return;
    }

    if (this.reconcilePromise) {
      this.reconcilePending = true;
      return this.reconcilePromise;
    }

    let run: Promise<void> | null = null;
    run = this.runExclusive(async () => {
      try {
        do {
          this.reconcilePending = false;
          if (this.stopped) {
            return;
          }
          await this.runReconcilePass();
        } while (this.reconcilePending && !this.stopped);
      } catch (error) {
        this.options.onError?.(normalizeError(error), {
          phase: 'reconcile'
        });
      } finally {
        if (this.reconcilePromise === run) {
          this.reconcilePromise = null;
        }
      }
    });

    this.reconcilePromise = run;
    return run;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.reconcilePending = false;
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    if (this.leaseRenewTimer) {
      clearInterval(this.leaseRenewTimer);
      this.leaseRenewTimer = null;
    }
    if (this.unsubscribeBroadcast) {
      const unsub = this.unsubscribeBroadcast;
      this.unsubscribeBroadcast = null;
      await unsub().catch(() => {});
    }

    // 通过互斥队列等待在途对账与续租收尾后再统一释放，消除 stop 与建连/续租的并发窗口。
    await this.runExclusive(async () => {
      // 优雅退出：先断开外部连接，再释放租约，防止 peer 节点在旧连接未关时双连。
      for (const endpointId of [...this.leasedVersions.keys()]) {
        await this.releaseOwnedEndpoint(endpointId);
      }
    });
  }

  private async runReconcilePass(): Promise<void> {
    const aliveNodes = await this.options.clusterState.listAliveNodes('outbound');
    const aliveNodeIds = aliveNodes.map((n) => n.nodeId);
    const records = await this.options.endpointStore.list();
    const enabledRecords = records.filter((record) => record.enabled);
    const recordById = new Map(enabledRecords.map((record) => [record.endpointId, record]));

    const desiredIds = selectOwnedEndpoints(
      enabledRecords.map((r) => r.endpointId),
      this.options.nodeId,
      aliveNodeIds
    );

    // 1. 释放不再归属本机或已禁用/删除的 endpoint
    for (const endpointId of [...this.leasedVersions.keys()]) {
      if (!desiredIds.has(endpointId)) {
        await this.releaseOwnedEndpoint(endpointId);
      }
    }

    // 2. 接管新归属的 endpoint 或热更新版本变更的 endpoint
    for (const endpointId of desiredIds) {
      if (this.stopped) {
        return;
      }
      const record = recordById.get(endpointId);
      if (!record) {
        continue;
      }

      const currentVersion = this.leasedVersions.get(endpointId);
      if (currentVersion !== undefined) {
        const renewed = await this.options.clusterState.renewLease(
          makeOutboundLeaseKey(endpointId),
          this.options.nodeId,
          this.options.leaseTtlMs
        );
        if (!renewed) {
          // 租约丢失（如网络分区后被其他节点接管），立刻停止本地外连防脑裂。
          await this.releaseOwnedEndpoint(endpointId, false);
          continue;
        }
        if (this.stopped) {
          return;
        }
        if (currentVersion !== record.version) {
          this.leasedVersions.set(endpointId, record.version);
          try {
            await this.options.onUpdate(record);
          } catch (error) {
            this.options.onError?.(normalizeError(error), {
              endpointId,
              phase: 'onUpdate'
            });
            await this.releaseOwnedEndpoint(endpointId);
          }
          if (this.stopped) {
            return;
          }
        }
        continue;
      }

      const acquired = await this.options.clusterState.acquireLease(
        makeOutboundLeaseKey(endpointId),
        this.options.nodeId,
        this.options.leaseTtlMs
      );
      if (!acquired) {
        continue;
      }

      // 若在等待抢占租约期间触发了 stop()，立刻归还租约且不再建连。
      if (this.stopped) {
        await this.options.clusterState
          .releaseLease(makeOutboundLeaseKey(endpointId), this.options.nodeId)
          .catch(() => {});
        return;
      }

      this.leasedVersions.set(endpointId, record.version);
      try {
        await this.options.onAcquire(record);
      } catch (error) {
        this.options.onError?.(normalizeError(error), {
          endpointId,
          phase: 'onAcquire'
        });
        await this.releaseOwnedEndpoint(endpointId);
      }
    }
  }

  private async renewOwnedLeases(): Promise<void> {
    if (this.stopped || this.renewPromise) {
      return;
    }

    let run: Promise<void> | null = null;
    // 与 reconcile 共享同一互斥锁，避免 onUpdate 重建连接期间被并发续租失败删表致无租约双活。
    run = this.runExclusive(async () => {
      try {
        for (const endpointId of [...this.leasedVersions.keys()]) {
          if (this.stopped) {
            return;
          }
          const renewed = await this.options.clusterState
            .renewLease(
              makeOutboundLeaseKey(endpointId),
              this.options.nodeId,
              this.options.leaseTtlMs
            )
            .catch(() => false);

          if (!renewed && !this.stopped) {
            await this.releaseOwnedEndpoint(endpointId, false);
          }
        }
      } finally {
        if (this.renewPromise === run) {
          this.renewPromise = null;
        }
      }
    });

    this.renewPromise = run;
    await run;
  }

  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.lockTail;
    let release!: () => void;
    this.lockTail = new Promise<void>((resolve) => {
      release = resolve;
    });

    return prev.then(fn).finally(() => {
      release();
    });
  }

  private async releaseOwnedEndpoint(endpointId: string, releaseRedisLease = true): Promise<void> {
    this.leasedVersions.delete(endpointId);
    await this.options.onRelease(endpointId).catch((error) => {
      this.options.onError?.(normalizeError(error), {
        endpointId,
        phase: 'onRelease'
      });
    });
    if (releaseRedisLease) {
      await this.options.clusterState
        .releaseLease(makeOutboundLeaseKey(endpointId), this.options.nodeId)
        .catch(() => {});
    }
  }
}
