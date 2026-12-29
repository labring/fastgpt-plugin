import { describe, expect, it, vi } from 'vitest';

import { InMemoryClusterState } from './memory-cluster-state';
import { InMemoryOutboundEndpointStore } from './outbound-endpoint.store';
import {
  makeOutboundLeaseKey,
  OUTBOUND_SYNC_BROADCAST_CHANNEL,
  OutboundShardScheduler
} from './outbound-scheduler';
import { pickRendezvousOwner, selectOwnedEndpoints } from './rendezvous-hash';

describe('Rendezvous Hashing & OutboundShardScheduler', () => {
  it('distributes endpoints uniformly across nodes and minimizes migration on scale-up/scale-down', () => {
    const endpointIds = Array.from({ length: 1_000 }, (_, i) => `feishu-bot-${i}`);
    const threeNodes = ['gw-outbound-1', 'gw-outbound-2', 'gw-outbound-3'];
    const fourNodes = [...threeNodes, 'gw-outbound-4'];

    // 1. Uniformity across 3 nodes: each node should receive ~333 ± 60 endpoints
    const counts3 = new Map<string, number>();
    const assignment3 = new Map<string, string>();
    for (const id of endpointIds) {
      const owner = pickRendezvousOwner(id, threeNodes)!;
      assignment3.set(id, owner);
      counts3.set(owner, (counts3.get(owner) ?? 0) + 1);
    }

    for (const node of threeNodes) {
      const count = counts3.get(node) ?? 0;
      expect(count).toBeGreaterThan(270);
      expect(count).toBeLessThan(400);
    }

    // 2. Scale-up (3 -> 4 nodes): minimal migration (~1/4 = 25%), and moved keys only go to the new node
    let migratedOnScaleUp = 0;
    const assignment4 = new Map<string, string>();
    for (const id of endpointIds) {
      const nextOwner = pickRendezvousOwner(id, fourNodes)!;
      assignment4.set(id, nextOwner);
      if (nextOwner !== assignment3.get(id)) {
        migratedOnScaleUp += 1;
        expect(nextOwner).toBe('gw-outbound-4');
      }
    }
    expect(migratedOnScaleUp).toBeGreaterThan(180);
    expect(migratedOnScaleUp).toBeLessThan(320);

    // 3. Scale-down (4 -> 3 nodes): zero unnecessary churn among surviving nodes
    for (const id of endpointIds) {
      const prevOwner = assignment4.get(id)!;
      const afterDrop = pickRendezvousOwner(id, threeNodes)!;
      if (prevOwner !== 'gw-outbound-4') {
        expect(afterDrop).toBe(prevOwner);
      }
    }

    // 4. selectOwnedEndpoints partitions all endpoints disjointly and exhaustively
    const ownedSets = fourNodes.map((node) => selectOwnedEndpoints(endpointIds, node, fourNodes));
    const totalOwned = ownedSets.reduce((sum, set) => sum + set.size, 0);
    expect(totalOwned).toBe(endpointIds.length);
  });

  it('reconciles on broadcast, hot-updates on version bump, and releases locally if lease is lost', async () => {
    const clusterState = new InMemoryClusterState();
    const store = new InMemoryOutboundEndpointStore();
    await clusterState.upsertNodeHeartbeat(
      {
        nodeId: 'node-a',
        podAddr: 'http://10.0.0.1:3010',
        roles: ['outbound'],
        startedAt: Date.now()
      },
      60_000
    );

    const onAcquire = vi.fn(async () => {});
    const onUpdate = vi.fn(async () => {});
    const onRelease = vi.fn(async () => {});

    const scheduler = new OutboundShardScheduler({
      nodeId: 'node-a',
      clusterState,
      endpointStore: store,
      leaseTtlMs: 30_000,
      reconcileIntervalMs: 60_000,
      onAcquire,
      onUpdate,
      onRelease
    });

    await scheduler.start();
    expect(onAcquire).not.toHaveBeenCalled();

    // Upsert + broadcast triggers immediate reconcile without waiting for interval
    await store.upsert('ep-1', {
      namespace: 'im-feishu',
      driver: 'mock',
      enabled: true,
      config: { secret: 'v1' }
    });
    await clusterState.publishBroadcast(OUTBOUND_SYNC_BROADCAST_CHANNEL, 'upsert:ep-1:1');

    await vi.waitFor(() => {
      expect(onAcquire).toHaveBeenCalledTimes(1);
    });
    expect(scheduler.getOwnedEndpointIds()).toEqual(['ep-1']);

    // Version bump triggers hot update
    await store.upsert('ep-1', {
      namespace: 'im-feishu',
      driver: 'mock',
      enabled: true,
      config: { secret: 'v2' }
    });
    await scheduler.reconcile();
    expect(onUpdate).toHaveBeenCalledTimes(1);

    // Simulate lease hijacked/lost externally -> scheduler must release locally to prevent split-brain
    await clusterState.releaseLease(makeOutboundLeaseKey('ep-1'), 'node-a');
    await clusterState.acquireLease(makeOutboundLeaseKey('ep-1'), 'node-b', 30_000);
    await scheduler.reconcile();

    expect(onRelease).toHaveBeenCalledWith('ep-1');
    expect(scheduler.getOwnedEndpointIds()).toEqual([]);

    await scheduler.stop();
  });

  it('awaits in-flight reconcile during stop() and releases any lease acquired mid-stop without calling onAcquire', async () => {
    const clusterState = new InMemoryClusterState();
    const store = new InMemoryOutboundEndpointStore();
    await clusterState.upsertNodeHeartbeat(
      {
        nodeId: 'node-stop',
        podAddr: 'http://10.0.0.9:3010',
        roles: ['outbound'],
        startedAt: Date.now()
      },
      60_000
    );
    await store.upsert('ep-race', {
      namespace: 'im-feishu',
      driver: 'mock',
      enabled: true,
      config: {}
    });

    let releaseAcquireGate!: () => void;
    const acquireGate = new Promise<void>((resolve) => {
      releaseAcquireGate = resolve;
    });
    const origAcquire = clusterState.acquireLease.bind(clusterState);
    vi.spyOn(clusterState, 'acquireLease').mockImplementation(async (key, owner, ttl) => {
      await acquireGate;
      return origAcquire(key, owner, ttl);
    });

    const onAcquire = vi.fn(async () => {});
    const onRelease = vi.fn(async () => {});
    const scheduler = new OutboundShardScheduler({
      nodeId: 'node-stop',
      clusterState,
      endpointStore: store,
      leaseTtlMs: 30_000,
      reconcileIntervalMs: 60_000,
      onAcquire,
      onUpdate: vi.fn(async () => {}),
      onRelease
    });

    const reconcilePromise = scheduler.reconcile();
    await vi.waitFor(() => {
      expect(clusterState.acquireLease).toHaveBeenCalledTimes(1);
    });

    const stopPromise = scheduler.stop();
    releaseAcquireGate();
    await Promise.all([reconcilePromise, stopPromise]);

    // Stopped mid-acquire: must NOT open driver connection and MUST release Redis lease
    expect(onAcquire).not.toHaveBeenCalled();
    expect(await clusterState.getLeaseOwner(makeOutboundLeaseKey('ep-race'))).toBeNull();
  });

  it('serializes reconcile onUpdate and renewOwnedLeases to prevent split-brain orphan connections', async () => {
    const clusterState = new InMemoryClusterState();
    const store = new InMemoryOutboundEndpointStore();
    await clusterState.upsertNodeHeartbeat(
      {
        nodeId: 'node-mutex',
        podAddr: 'http://10.0.0.10:3010',
        roles: ['outbound'],
        startedAt: Date.now()
      },
      60_000
    );
    await store.upsert('ep-mutex', {
      namespace: 'im-feishu',
      driver: 'mock',
      enabled: true,
      config: { v: 1 }
    });

    let activeCount = 0;
    let releaseUpdateGate!: () => void;
    const updateGate = new Promise<void>((resolve) => {
      releaseUpdateGate = resolve;
    });

    const scheduler = new OutboundShardScheduler({
      nodeId: 'node-mutex',
      clusterState,
      endpointStore: store,
      leaseTtlMs: 30_000,
      reconcileIntervalMs: 60_000,
      onAcquire: async () => {
        activeCount += 1;
      },
      onUpdate: async () => {
        activeCount -= 1;
        await updateGate;
        activeCount += 1;
      },
      onRelease: async () => {
        activeCount = Math.max(0, activeCount - 1);
      }
    });

    await scheduler.reconcile();
    expect(activeCount).toBe(1);

    // Bump version and start reconcile; mid-onUpdate, simulate lease lost + trigger renewOwnedLeases
    await store.upsert('ep-mutex', {
      namespace: 'im-feishu',
      driver: 'mock',
      enabled: true,
      config: { v: 2 }
    });

    const reconcilePromise = scheduler.reconcile();
    await vi.waitFor(() => {
      expect(activeCount).toBe(0);
    });

    // Simulate external lease loss while onUpdate is awaiting, and kick off concurrent renew
    await clusterState.releaseLease(makeOutboundLeaseKey('ep-mutex'), 'node-mutex');
    const renewPromise = (scheduler as unknown as { renewOwnedLeases: () => Promise<void> }).renewOwnedLeases();

    releaseUpdateGate();
    await Promise.all([reconcilePromise, renewPromise]);

    // After onUpdate finishes, post-check sees the lost lease and immediately releases the unleased connection
    await vi.waitFor(() => {
      expect(scheduler.getOwnedEndpointIds()).toEqual([]);
      expect(activeCount).toBe(0);
    });
    await scheduler.stop();
  });

  it('auto-recovers endpoint via periodic reconcile after lease expiry when broadcast is lost', async () => {
    const clusterState = new InMemoryClusterState();
    const store = new InMemoryOutboundEndpointStore();
    await clusterState.upsertNodeHeartbeat(
      {
        nodeId: 'node-b',
        podAddr: 'http://10.0.0.11:3010',
        roles: ['outbound'],
        startedAt: Date.now()
      },
      60_000
    );
    await store.upsert('ep-drift', {
      namespace: 'im-feishu',
      driver: 'mock',
      enabled: true,
      config: {}
    });

    // Simulate crashed node-a still holding a short-lived lease (no broadcast, no graceful release)
    await clusterState.acquireLease(makeOutboundLeaseKey('ep-drift'), 'node-a-crashed', 120);

    const onAcquire = vi.fn(async () => {});
    const schedulerB = new OutboundShardScheduler({
      nodeId: 'node-b',
      clusterState,
      endpointStore: store,
      leaseTtlMs: 2_000,
      reconcileIntervalMs: 50,
      onAcquire,
      onUpdate: vi.fn(async () => {}),
      onRelease: vi.fn(async () => {})
    });

    await schedulerB.start();
    // Initially blocked by node-a-crashed's unexpired lease
    expect(onAcquire).not.toHaveBeenCalled();

    // Wait for lease TTL (120ms) to expire and periodic reconcile (50ms) to take over automatically
    await vi.waitFor(
      () => {
        expect(onAcquire).toHaveBeenCalledTimes(1);
        expect(schedulerB.getOwnedEndpointIds()).toEqual(['ep-drift']);
      },
      { timeout: 2_000 }
    );
    expect(await clusterState.getLeaseOwner(makeOutboundLeaseKey('ep-drift'))).toBe('node-b');
    await schedulerB.stop();
  });

  it('does not deadlock stop() or starve lease renewals when an endpoint connect hangs until aborted', async () => {
    const clusterState = new InMemoryClusterState();
    const store = new InMemoryOutboundEndpointStore();
    await clusterState.upsertNodeHeartbeat(
      {
        nodeId: 'node-nonblock',
        podAddr: 'http://10.0.0.12:3010',
        roles: ['outbound'],
        startedAt: Date.now()
      },
      60_000
    );
    await store.upsert('ep-healthy', {
      namespace: 'im-feishu',
      driver: 'mock',
      enabled: true,
      config: {}
    });

    const abortControllers = new Map<string, AbortController>();
    let slowConnectStarted!: () => void;
    const slowConnectStartedPromise = new Promise<void>((resolve) => {
      slowConnectStarted = resolve;
    });

    const scheduler = new OutboundShardScheduler({
      nodeId: 'node-nonblock',
      clusterState,
      endpointStore: store,
      leaseTtlMs: 30_000,
      reconcileIntervalMs: 60_000,
      onAcquire: async (record) => {
        const ac = new AbortController();
        abortControllers.set(record.endpointId, ac);
        if (record.endpointId === 'ep-hanging') {
          slowConnectStarted();
          await new Promise<void>((resolve) => {
            if (ac.signal.aborted) {
              resolve();
              return;
            }
            ac.signal.addEventListener('abort', () => resolve(), { once: true });
          });
        }
      },
      onUpdate: async () => {},
      onRelease: async (endpointId) => {
        abortControllers.get(endpointId)?.abort('released');
      }
    });

    await scheduler.reconcile();
    expect(scheduler.getOwnedEndpointIds()).toEqual(['ep-healthy']);

    // Add a hanging endpoint and trigger reconcile: reconcile() itself must NOT hang behind ep-hanging!
    await store.upsert('ep-hanging', {
      namespace: 'im-feishu',
      driver: 'mock',
      enabled: true,
      config: {}
    });
    await scheduler.reconcile();
    await slowConnectStartedPromise;

    // While ep-hanging is still stuck in onAcquire, another endpoint can be added and acquired immediately
    await store.upsert('ep-fast', {
      namespace: 'im-feishu',
      driver: 'mock',
      enabled: true,
      config: {}
    });
    await scheduler.reconcile();
    expect(scheduler.getOwnedEndpointIds()).toContain('ep-fast');

    // renewOwnedLeases MUST NOT block behind ep-hanging's slow connect
    const renewSpy = vi.spyOn(clusterState, 'renewLease');
    await (scheduler as unknown as { renewOwnedLeases: () => Promise<void> }).renewOwnedLeases();
    expect(renewSpy).toHaveBeenCalledWith(
      makeOutboundLeaseKey('ep-healthy'),
      'node-nonblock',
      30_000
    );

    // Deleting ep-hanging while its connect is still stuck MUST immediately cancel and release its lease
    await store.remove('ep-hanging');
    await scheduler.reconcile();
    expect(abortControllers.get('ep-hanging')?.signal.aborted).toBe(true);
    expect(await clusterState.getLeaseOwner(makeOutboundLeaseKey('ep-hanging'))).toBeNull();

    // stop() MUST cleanly release remaining leases without deadlocking
    await scheduler.stop();
    expect(await clusterState.getLeaseOwner(makeOutboundLeaseKey('ep-healthy'))).toBeNull();
    expect(await clusterState.getLeaseOwner(makeOutboundLeaseKey('ep-fast'))).toBeNull();
  });

  it('unsubscribes and avoids leaking timers if stop() is called while start() is awaiting subscribeBroadcast', async () => {
    const clusterState = new InMemoryClusterState();
    const store = new InMemoryOutboundEndpointStore();
    const unsubSpy = vi.fn(async () => {});
    let releaseSub!: () => void;
    const subGate = new Promise<void>((resolve) => {
      releaseSub = resolve;
    });
    vi.spyOn(clusterState, 'subscribeBroadcast').mockImplementation(async () => {
      await subGate;
      return unsubSpy;
    });

    const scheduler = new OutboundShardScheduler({
      nodeId: 'node-stop-start',
      clusterState,
      endpointStore: store,
      leaseTtlMs: 30_000,
      reconcileIntervalMs: 60_000,
      onAcquire: vi.fn(async () => {}),
      onUpdate: vi.fn(async () => {}),
      onRelease: vi.fn(async () => {})
    });

    const startPromise = scheduler.start();
    const stopPromise = scheduler.stop();
    releaseSub();
    await Promise.all([startPromise, stopPromise]);

    expect(unsubSpy).toHaveBeenCalledTimes(1);
    expect(
      (scheduler as unknown as { reconcileTimer: unknown; leaseRenewTimer: unknown }).reconcileTimer
    ).toBeNull();
    expect(
      (scheduler as unknown as { reconcileTimer: unknown; leaseRenewTimer: unknown }).leaseRenewTimer
    ).toBeNull();
  });

  it('does not call onRelease when a stale onAcquire resolves after the endpoint was re-acquired under a new lease', async () => {
    const clusterState = new InMemoryClusterState();
    const store = new InMemoryOutboundEndpointStore();
    await clusterState.upsertNodeHeartbeat(
      {
        nodeId: 'node-reacquire',
        podAddr: 'http://10.0.0.10:3010',
        roles: ['outbound'],
        startedAt: Date.now()
      },
      60_000
    );
    await store.upsert('ep-reacquire', {
      namespace: 'im-feishu',
      driver: 'mock',
      enabled: true,
      config: {}
    });

    let releaseFirstAcquire!: () => void;
    const firstAcquireGate = new Promise<void>((resolve) => {
      releaseFirstAcquire = resolve;
    });
    let acquireCalls = 0;
    const onAcquire = vi.fn(async () => {
      acquireCalls += 1;
      if (acquireCalls === 1) {
        await firstAcquireGate;
      }
    });
    const onRelease = vi.fn(async () => {});

    const scheduler = new OutboundShardScheduler({
      nodeId: 'node-reacquire',
      clusterState,
      endpointStore: store,
      leaseTtlMs: 30_000,
      reconcileIntervalMs: 60_000,
      onAcquire,
      onUpdate: vi.fn(async () => {}),
      onRelease
    });

    // 1. Start first reconcile; first onAcquire blocks on firstAcquireGate
    await scheduler.reconcile();
    expect(onAcquire).toHaveBeenCalledTimes(1);
    expect(scheduler.getOwnedEndpointIds()).toEqual(['ep-reacquire']);

    // 2. Simulate lease hijacked externally -> reconcile releases old lease state
    await clusterState.releaseLease(makeOutboundLeaseKey('ep-reacquire'), 'node-reacquire');
    await clusterState.acquireLease(makeOutboundLeaseKey('ep-reacquire'), 'node-other', 30_000);
    await scheduler.reconcile();
    expect(onRelease).toHaveBeenCalledTimes(1);
    expect(scheduler.getOwnedEndpointIds()).toEqual([]);

    // 3. Lease becomes available again -> re-acquire under a brand-new LeasedEndpointState
    await clusterState.releaseLease(makeOutboundLeaseKey('ep-reacquire'), 'node-other');
    await scheduler.reconcile();
    expect(onAcquire).toHaveBeenCalledTimes(2);
    expect(scheduler.getOwnedEndpointIds()).toEqual(['ep-reacquire']);

    // 4. Stale first onAcquire finishes now -> must NOT invoke onRelease again or evict new lease
    releaseFirstAcquire();
    await new Promise((r) => setTimeout(r, 20));
    expect(onRelease).toHaveBeenCalledTimes(1);
    expect(scheduler.getOwnedEndpointIds()).toEqual(['ep-reacquire']);

    await scheduler.stop();
  });
});
