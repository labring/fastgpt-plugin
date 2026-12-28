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

type LeasedEndpointState = {
  version: number;
  active: boolean;
};

/**
 * 出向连接池分布式分片与租约调度器：
 * - 通过 Rendezvous Hashing 按存活 outbound 节点集合计算本机归属子集；
 * - 建连前强制抢占 Redis 租约（SET NX PX），失去归属或关闭时先断外连再释放租约防脑裂；
 * - 租约续期与停机不阻塞在单端点的慢建连上，避免续租饿死与优雅停机死锁。
 */
export class OutboundShardScheduler {
  private readonly leasedEndpoints = new Map<string, LeasedEndpointState>();
  private readonly inFlightEndpointIds = new Set<string>();
  private reconcileTimer: ReturnType<typeof setInterval> | null = null;
  private leaseRenewTimer: ReturnType<typeof setInterval> | null = null;
  private unsubscribeBroadcast: (() => Promise<void>) | null = null;
  private reconcilePromise: Promise<void> | null = null;
  private renewPromise: Promise<void> | null = null;
  private reconcilePending = false;
  private stopped = false;

  constructor(private readonly options: OutboundShardSchedulerOptions) {}

  getOwnedEndpointIds(): string[] {
    return [...this.leasedEndpoints.keys()];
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
    run = (async () => {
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
    })();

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

    // 先触发所有在途与已持有端点的断连中止（暂不释放 Redis 租约），打破慢建连导致的停机死锁。
    const ownedBeforeStop = new Set<string>([
      ...this.leasedEndpoints.keys(),
      ...this.inFlightEndpointIds
    ]);
    for (const state of this.leasedEndpoints.values()) {
      state.active = false;
    }
    await Promise.all(
      [...ownedBeforeStop].map((endpointId) =>
        this.options.onRelease(endpointId).catch((error) => {
          this.options.onError?.(normalizeError(error), {
            endpointId,
            phase: 'onRelease'
          });
        })
      )
    );

    // 等待在途对账与续租收尾（此时 driver.connect() 已被中止，不会阻塞）。
    await Promise.all([
      this.reconcilePromise?.catch(() => {}),
      this.renewPromise?.catch(() => {})
    ]);

    // 优雅退出：确保所有剩余外连已彻底断开后，再统一释放 Redis 租约，防止 peer 节点在旧连接未关时双连。
    const allToDrain = new Set<string>([...ownedBeforeStop, ...this.leasedEndpoints.keys()]);
    for (const endpointId of allToDrain) {
      await this.releaseOwnedEndpoint(endpointId, true);
    }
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
    const releaseTasks: Array<Promise<void>> = [];
    for (const endpointId of [...this.leasedEndpoints.keys()]) {
      if (!desiredIds.has(endpointId)) {
        releaseTasks.push(this.releaseOwnedEndpoint(endpointId));
      }
    }
    if (releaseTasks.length > 0) {
      await Promise.allSettled(releaseTasks);
    }

    // 2. 并发接管新归属的 endpoint 或热更新版本变更的 endpoint，避免单个慢建连阻塞同 Pod 其他端点。
    const desiredTasks = [...desiredIds].map((endpointId) =>
      this.reconcileDesiredEndpoint(endpointId, recordById.get(endpointId))
    );
    await Promise.allSettled(desiredTasks);
  }

  private async reconcileDesiredEndpoint(
    endpointId: string,
    record: OutboundEndpointRecord | undefined
  ): Promise<void> {
    if (this.stopped || !record) {
      return;
    }

    const currentState = this.leasedEndpoints.get(endpointId);
    if (currentState) {
      const renewed = await this.options.clusterState.renewLease(
        makeOutboundLeaseKey(endpointId),
        this.options.nodeId,
        this.options.leaseTtlMs
      );
      if (!renewed) {
        // 租约丢失（如网络分区后被其他节点接管），立刻停止本地外连防脑裂。
        await this.releaseOwnedEndpoint(endpointId, false, currentState);
        return;
      }
      if (this.stopped || !currentState.active || this.leasedEndpoints.get(endpointId) !== currentState) {
        return;
      }
      if (currentState.version !== record.version) {
        currentState.version = record.version;
        this.inFlightEndpointIds.add(endpointId);
        try {
          await this.options.onUpdate(record);
        } catch (error) {
          this.options.onError?.(normalizeError(error), {
            endpointId,
            phase: 'onUpdate'
          });
          await this.releaseOwnedEndpoint(endpointId, currentState.active, currentState);
          return;
        } finally {
          this.inFlightEndpointIds.delete(endpointId);
        }

        // 若 onUpdate 期间并发触发了丢租约或停机，立即补调 onRelease 清理可能已新建的无租约连接。
        if (this.stopped || !currentState.active || this.leasedEndpoints.get(endpointId) !== currentState) {
          await this.options.onRelease(endpointId).catch(() => {});
        }
      }
      return;
    }

    const acquired = await this.options.clusterState.acquireLease(
      makeOutboundLeaseKey(endpointId),
      this.options.nodeId,
      this.options.leaseTtlMs
    );
    if (!acquired) {
      return;
    }

    // 若在等待抢占租约期间触发了 stop()，立刻归还租约且不再建连。
    if (this.stopped) {
      await this.options.clusterState
        .releaseLease(makeOutboundLeaseKey(endpointId), this.options.nodeId)
        .catch(() => {});
      return;
    }

    const nextState: LeasedEndpointState = {
      version: record.version,
      active: true
    };
    this.leasedEndpoints.set(endpointId, nextState);
    this.inFlightEndpointIds.add(endpointId);
    try {
      await this.options.onAcquire(record);
    } catch (error) {
      this.options.onError?.(normalizeError(error), {
        endpointId,
        phase: 'onAcquire'
      });
      await this.releaseOwnedEndpoint(endpointId, nextState.active, nextState);
      return;
    } finally {
      this.inFlightEndpointIds.delete(endpointId);
    }

    if (this.stopped || !nextState.active || this.leasedEndpoints.get(endpointId) !== nextState) {
      await this.options.onRelease(endpointId).catch(() => {});
    }
  }

  private async renewOwnedLeases(): Promise<void> {
    if (this.stopped || this.renewPromise) {
      return;
    }

    let run: Promise<void> | null = null;
    // 独立于 reconcile 并发执行租约续期，避免慢建连饿死其他健康端点的租约。
    run = (async () => {
      try {
        const entries = [...this.leasedEndpoints.entries()];
        await Promise.allSettled(
          entries.map(async ([endpointId, state]) => {
            if (this.stopped || !state.active) {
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
              await this.releaseOwnedEndpoint(endpointId, false, state);
            }
          })
        );
      } finally {
        if (this.renewPromise === run) {
          this.renewPromise = null;
        }
      }
    })();

    this.renewPromise = run;
    await run;
  }

  private async releaseOwnedEndpoint(
    endpointId: string,
    releaseRedisLease = true,
    expectedState?: LeasedEndpointState
  ): Promise<void> {
    const current = this.leasedEndpoints.get(endpointId);
    if (expectedState && current && current !== expectedState) {
      return;
    }
    if (expectedState) {
      expectedState.active = false;
    }
    if (current) {
      current.active = false;
      this.leasedEndpoints.delete(endpointId);
    }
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
