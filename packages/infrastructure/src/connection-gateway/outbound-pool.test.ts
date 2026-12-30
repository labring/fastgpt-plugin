import type { GatewayUplinkEvent } from '@fastgpt-plugin/connection-gateway-protocol';
import { describe, expect, it } from 'vitest';

import { InMemoryClusterState } from './memory-cluster-state';
import { InMemoryConnectionGatewayMetrics } from './metrics';
import { MockOutboundDriver } from './mock-outbound.driver';
import { InMemoryOutboundEndpointStore } from './outbound-endpoint.store';
import { OutboundPoolManager } from './outbound-pool';
import { OutboundShardScheduler } from './outbound-scheduler';
import { pickRendezvousOwner } from './rendezvous-hash';
import { UplinkSinkRegistry } from './uplink-sink.registry';

describe('OutboundShardScheduler & OutboundPoolManager', () => {
  it('distributes endpoints deterministically and fails over with zero split-brain on node stop', async () => {
    const clusterState = new InMemoryClusterState();
    const endpointStore = new InMemoryOutboundEndpointStore();
    const sharedDriver = new MockOutboundDriver();

    const limits = {
      maxConnections: 100,
      maxInFlightPerConnection: 10,
      maxFrameBytes: 64 * 1024,
      slowConsumerBufferBytes: 1024 * 1024
    };
    const sinksA = new UplinkSinkRegistry();
    const sinksB = new UplinkSinkRegistry();
    const metricsA = new InMemoryConnectionGatewayMetrics('node-a', ['outbound'], limits);
    const metricsB = new InMemoryConnectionGatewayMetrics('node-b', ['outbound'], limits);

    const poolA = new OutboundPoolManager({ nodeId: 'node-a', uplinkSinks: sinksA, metrics: metricsA });
    const poolB = new OutboundPoolManager({ nodeId: 'node-b', uplinkSinks: sinksB, metrics: metricsB });
    poolA.registerDriver(sharedDriver);
    poolB.registerDriver(sharedDriver);

    await clusterState.upsertNodeHeartbeat(
      { nodeId: 'node-a', podAddr: 'http://10.0.0.1:3010', roles: ['outbound'], startedAt: Date.now() },
      15_000
    );
    await clusterState.upsertNodeHeartbeat(
      { nodeId: 'node-b', podAddr: 'http://10.0.0.2:3010', roles: ['outbound'], startedAt: Date.now() },
      15_000
    );

    const endpointIds = Array.from({ length: 12 }, (_, i) => `bot-${i}`);
    for (const id of endpointIds) {
      await endpointStore.upsert(id, {
        namespace: 'im-feishu',
        driver: 'mock',
        enabled: true,
        config: { appId: id }
      });
    }

    const schedulerA = new OutboundShardScheduler({
      nodeId: 'node-a',
      clusterState,
      endpointStore,
      leaseTtlMs: 5_000,
      reconcileIntervalMs: 60_000,
      onAcquire: (r) => poolA.acquireEndpoint(r),
      onUpdate: (r) => poolA.updateEndpoint(r),
      onRelease: (id) => poolA.releaseEndpoint(id)
    });
    const schedulerB = new OutboundShardScheduler({
      nodeId: 'node-b',
      clusterState,
      endpointStore,
      leaseTtlMs: 5_000,
      reconcileIntervalMs: 60_000,
      onAcquire: (r) => poolB.acquireEndpoint(r),
      onUpdate: (r) => poolB.updateEndpoint(r),
      onRelease: (id) => poolB.releaseEndpoint(id)
    });

    await schedulerA.start();
    await schedulerB.start();

    const ownedA = schedulerA.getOwnedEndpointIds();
    const ownedB = schedulerB.getOwnedEndpointIds();
    expect(ownedA.length).toBeGreaterThan(0);
    expect(ownedB.length).toBeGreaterThan(0);
    expect(ownedA.length + ownedB.length).toBe(12);
    expect(sharedDriver.getTotalActiveCount()).toBe(12);

    // Every endpoint must have max concurrency === 1 (zero split-brain!)
    for (const id of endpointIds) {
      expect(sharedDriver.maxConcurrentByEndpoint.get(id)).toBe(1);
    }

    // Stop Node A cleanly → Node A closes connections + releases leases → Node B takes over all 12
    await schedulerA.stop();
    await clusterState.removeNode('node-a');
    await schedulerB.reconcile();

    expect(schedulerB.getOwnedEndpointIds()).toHaveLength(12);
    expect(sharedDriver.getTotalActiveCount()).toBe(12);
    for (const id of endpointIds) {
      expect(sharedDriver.maxConcurrentByEndpoint.get(id)).toBe(1);
    }

    await schedulerB.stop();
    await poolA.stop();
    await poolB.stop();
    expect(sharedDriver.getTotalActiveCount()).toBe(0);
  });

  it('acks platform frame ONLY after uplinkSink.deliver() succeeds (at-least-once)', async () => {
    const delivered: GatewayUplinkEvent[] = [];
    let shouldFail = true;

    const sinks = new UplinkSinkRegistry();
    sinks.register('im-wecom', {
      type: 'test',
      deliver: async (event) => {
        if (shouldFail) {
          throw new Error('downstream unavailable');
        }
        delivered.push(event);
      }
    });

    const limits = {
      maxConnections: 10,
      maxInFlightPerConnection: 10,
      maxFrameBytes: 64 * 1024,
      slowConsumerBufferBytes: 1024 * 1024
    };
    const metrics = new InMemoryConnectionGatewayMetrics('node-a', ['outbound'], limits);
    const driver = new MockOutboundDriver();
    const pool = new OutboundPoolManager({
      nodeId: 'node-a',
      uplinkSinks: sinks,
      metrics,
      reconnectBaseDelayMs: 10
    });
    pool.registerDriver(driver);

    await pool.acquireEndpoint({
      endpointId: 'wecom-1',
      namespace: 'im-wecom',
      driver: 'mock',
      version: 1,
      enabled: true,
      config: { secret: 'top-secret' },
      updatedAt: Date.now()
    });

    const handle = driver.getActiveHandles('wecom-1')[0]!;
    // Sink fails → frame is NOT ACKed!
    const failedRes = await handle.emitFrame({ eventId: 'evt-1', payload: { text: 'hi' } });
    expect(failedRes.acked).toBe(false);
    expect(metrics.snapshot().outbound.failedDeliveries).toBe(1);

    // Sink recovers → frame IS delivered and ACKed!
    shouldFail = false;
    const okRes = await handle.emitFrame({ eventId: 'evt-1', payload: { text: 'hi' } });
    expect(okRes.acked).toBe(true);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.id).toBe('evt-1');

    // Rendezvous hash determinism sanity check
    expect(pickRendezvousOwner('bot-1', ['n1', 'n2', 'n3'])).toBe(
      pickRendezvousOwner('bot-1', ['n3', 'n1', 'n2'])
    );

    await pool.stop();
  });

  it('awaits in-flight driver.connect() during releaseEndpoint and closes the connection before returning', async () => {
    const limits = {
      maxConnections: 10,
      maxInFlightPerConnection: 10,
      maxFrameBytes: 64 * 1024,
      slowConsumerBufferBytes: 1024 * 1024
    };
    const metrics = new InMemoryConnectionGatewayMetrics('node-a', ['outbound'], limits);
    const pool = new OutboundPoolManager({
      nodeId: 'node-a',
      uplinkSinks: new UplinkSinkRegistry(),
      metrics
    });

    let finishConnect!: () => void;
    let closed = false;
    const connectStarted = new Promise<void>((resolve) => {
      pool.registerDriver({
        name: 'slow-connect',
        connect: async () => {
          resolve();
          await new Promise<void>((res) => {
            finishConnect = res;
          });
          return {
            close: async () => {
              closed = true;
            }
          };
        }
      });
    });

    const acquirePromise = pool.acquireEndpoint({
      endpointId: 'ep-slow',
      namespace: 'im-feishu',
      driver: 'slow-connect',
      version: 1,
      enabled: true,
      config: {},
      updatedAt: Date.now()
    });
    await connectStarted;

    let releaseResolved = false;
    const releasePromise = pool.releaseEndpoint('ep-slow').then(() => {
      releaseResolved = true;
    });

    // releaseEndpoint must NOT resolve while driver.connect() is still in flight
    await new Promise((r) => setTimeout(r, 20));
    expect(releaseResolved).toBe(false);

    finishConnect();
    await Promise.all([acquirePromise, releasePromise]);
    expect(releaseResolved).toBe(true);
    expect(closed).toBe(true);
  });

  it('ignores stale generation onDisconnected and skips onFrame delivery after release', async () => {
    const delivered: GatewayUplinkEvent[] = [];
    const sinks = new UplinkSinkRegistry();
    sinks.register('im-feishu', {
      type: 'test',
      deliver: async (event) => {
        delivered.push(event);
      }
    });

    const limits = {
      maxConnections: 10,
      maxInFlightPerConnection: 10,
      maxFrameBytes: 64 * 1024,
      slowConsumerBufferBytes: 1024 * 1024
    };
    const metrics = new InMemoryConnectionGatewayMetrics('node-a', ['outbound'], limits);
    const pool = new OutboundPoolManager({
      nodeId: 'node-a',
      uplinkSinks: sinks,
      metrics,
      reconnectBaseDelayMs: 5
    });

    const disconnectCallbacks: Array<(reason?: string) => void> = [];
    const frameCallbacks: Array<(frame: { eventId: string; payload: unknown; ack: () => void }) => Promise<void>> = [];
    let connectCount = 0;

    pool.registerDriver({
      name: 'gen-driver',
      connect: async (ctx) => {
        connectCount += 1;
        disconnectCallbacks.push(ctx.onDisconnected);
        frameCallbacks.push(ctx.onFrame);
        ctx.onConnected();
        return { close: async () => {} };
      }
    });

    await pool.acquireEndpoint({
      endpointId: 'ep-gen',
      namespace: 'im-feishu',
      driver: 'gen-driver',
      version: 1,
      enabled: true,
      config: {},
      updatedAt: Date.now()
    });
    expect(connectCount).toBe(1);

    // Trigger disconnect #1 -> reconnects as generation #2
    disconnectCallbacks[0]!('network_drop');
    await new Promise((r) => setTimeout(r, 30));
    expect(connectCount).toBe(2);
    expect(pool.getLocalStatus('ep-gen')?.state).toBe('connected');

    // Duplicate/late disconnect from generation #1 must NOT clobber generation #2 or trigger reconnect #3
    disconnectCallbacks[0]!('late_duplicate_drop');
    await new Promise((r) => setTimeout(r, 30));
    expect(connectCount).toBe(2);
    expect(pool.getLocalStatus('ep-gen')?.state).toBe('connected');

    // Release endpoint -> subsequent frame from old driver must NOT deliver or ack
    await pool.releaseEndpoint('ep-gen');
    let ackedAfterRelease = false;
    await frameCallbacks[1]!({
      eventId: 'evt-after-release',
      payload: { msg: 'stale' },
      ack: () => {
        ackedAfterRelease = true;
      }
    });
    expect(ackedAfterRelease).toBe(false);
    expect(delivered.filter((e) => e.kind === 'outbound.frame')).toHaveLength(0);
  });

  it('aborts updateEndpoint if stop() or releaseEndpoint runs while releasing old connection, and awaits staleConn.close()', async () => {
    const limits = {
      maxConnections: 10,
      maxInFlightPerConnection: 10,
      maxFrameBytes: 64 * 1024,
      slowConsumerBufferBytes: 1024 * 1024
    };
    const metrics = new InMemoryConnectionGatewayMetrics('node-a', ['outbound'], limits);
    const pool = new OutboundPoolManager({
      nodeId: 'node-a',
      uplinkSinks: new UplinkSinkRegistry(),
      metrics,
      reconnectBaseDelayMs: 60_000
    });

    let finishClose!: () => void;
    let closeFinished = false;
    let triggerDisconnect!: (reason?: string) => void;
    let connectCalls = 0;

    pool.registerDriver({
      name: 'slow-close',
      connect: async (ctx) => {
        connectCalls += 1;
        triggerDisconnect = ctx.onDisconnected;
        ctx.onConnected();
        return {
          close: async () => {
            await new Promise<void>((resolve) => {
              finishClose = resolve;
            });
            closeFinished = true;
          }
        };
      }
    });

    await pool.acquireEndpoint({
      endpointId: 'ep-close-track',
      namespace: 'im-feishu',
      driver: 'slow-close',
      version: 1,
      enabled: true,
      config: {},
      updatedAt: Date.now()
    });
    expect(connectCalls).toBe(1);

    // 1. Trigger onDisconnected -> staleConn.close() is tracked by releaseEndpoint
    triggerDisconnect('drop');
    let releaseDone = false;
    const releasePromise = pool.releaseEndpoint('ep-close-track').then(() => {
      releaseDone = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(releaseDone).toBe(false);

    // 2. Concurrent updateEndpoint aborted by stop() while release is in flight must NOT call driver.connect() again
    const updatePromise = pool.updateEndpoint({
      endpointId: 'ep-close-track',
      namespace: 'im-feishu',
      driver: 'slow-close',
      version: 2,
      enabled: true,
      config: {},
      updatedAt: Date.now()
    });
    const stopPromise = pool.stop();
    finishClose();
    await Promise.all([releasePromise, updatePromise, stopPromise]);

    expect(closeFinished).toBe(true);
    expect(releaseDone).toBe(true);
    expect(connectCalls).toBe(1);
  });
});
