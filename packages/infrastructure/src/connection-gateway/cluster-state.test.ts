import type Redis from 'ioredis';
import { describe, expect, it, vi } from 'vitest';

import { InMemoryClusterState } from './memory-cluster-state';
import { RedisClusterState } from './redis-cluster-state';

describe('InMemoryClusterState', () => {
  it('tracks node heartbeats, filters by role, and drops expired nodes', async () => {
    const state = new InMemoryClusterState();
    const now = 100_000;

    await state.upsertNodeHeartbeat(
      { nodeId: 'node-b', podAddr: 'http://10.0.0.2:3010', roles: ['inbound'], startedAt: now },
      15_000,
      now
    );
    await state.upsertNodeHeartbeat(
      {
        nodeId: 'node-a',
        podAddr: 'http://10.0.0.1:3010',
        roles: ['inbound', 'outbound'],
        startedAt: now
      },
      15_000,
      now
    );

    const all = await state.listAliveNodes(undefined, now + 5_000);
    expect(all.map((n) => n.nodeId)).toEqual(['node-a', 'node-b']);

    const outbound = await state.listAliveNodes('outbound', now + 5_000);
    expect(outbound.map((n) => n.nodeId)).toEqual(['node-a']);

    const afterExpiry = await state.listAliveNodes(undefined, now + 15_001);
    expect(afterExpiry).toEqual([]);
  });

  it('enforces nodeId ownership on connection route renew and delete', async () => {
    const state = new InMemoryClusterState();
    const now = 200_000;

    await state.setConnectionRoute(
      {
        connId: 'conn-1',
        namespace: 'plugin-debug',
        nodeId: 'node-a',
        podAddr: 'http://10.0.0.1:3010',
        connectedAt: now,
        lastSeenAt: now,
        expiresAt: now + 15_000
      },
      15_000
    );

    expect(await state.renewConnectionRoute('conn-1', 'node-b', 15_000, now + 5_000)).toBe(false);
    expect(await state.renewConnectionRoute('conn-1', 'node-a', 15_000, now + 5_000)).toBe(true);
    expect(await state.deleteConnectionRoute('conn-1', 'node-b')).toBe(false);
    expect(await state.deleteConnectionRoute('conn-1', 'node-a')).toBe(true);
    expect(await state.getConnectionRoute('conn-1', now + 6_000)).toBeNull();
  });

  it('prevents split-brain with exclusive leases and supports broadcast pub/sub', async () => {
    const state = new InMemoryClusterState();
    const now = 300_000;

    expect(await state.acquireLease('ep-1', 'node-a', 10_000, now)).toBe(true);
    expect(await state.acquireLease('ep-1', 'node-b', 10_000, now + 1_000)).toBe(false);
    expect(await state.renewLease('ep-1', 'node-b', 10_000, now + 2_000)).toBe(false);
    expect(await state.renewLease('ep-1', 'node-a', 10_000, now + 2_000)).toBe(true);
    expect(await state.releaseLease('ep-1', 'node-b')).toBe(false);
    expect(await state.releaseLease('ep-1', 'node-a')).toBe(true);
    expect(await state.acquireLease('ep-1', 'node-b', 10_000, now + 3_000)).toBe(true);

    const received: string[] = [];
    const unsubscribe = await state.subscribeBroadcast('outbound', (msg) => received.push(msg));
    await state.publishBroadcast('outbound', 'sync-v2');
    expect(received).toEqual(['sync-v2']);
    await unsubscribe();
    await state.publishBroadcast('outbound', 'sync-v3');
    expect(received).toEqual(['sync-v2']);
  });
});

describe('RedisClusterState', () => {
  it('uses ZSET + MGET without KEYS and reuses a single Pub/Sub subscriber per instance', async () => {
    const store = new Map<string, string>();
    const zset = new Map<string, Map<string, number>>();
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();

    const subscriberMock = {
      on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
        const list = listeners.get(event) ?? [];
        list.push(cb);
        listeners.set(event, list);
      }),
      subscribe: vi.fn(async () => 1),
      unsubscribe: vi.fn(async () => 0),
      quit: vi.fn(async () => 'OK')
    };

    const redisMock = {
      multi: vi.fn(() => {
        const ops: Array<() => void> = [];
        const chain = {
          set: (key: string, val: string) => {
            ops.push(() => store.set(key, val));
            return chain;
          },
          del: (key: string) => {
            ops.push(() => store.delete(key));
            return chain;
          },
          zadd: (key: string, score: number, member: string) => {
            ops.push(() => {
              const map = zset.get(key) ?? new Map<string, number>();
              map.set(member, score);
              zset.set(key, map);
            });
            return chain;
          },
          zrem: (key: string, member: string) => {
            ops.push(() => zset.get(key)?.delete(member));
            return chain;
          },
          zremrangebyscore: (key: string, _min: string, max: number) => {
            ops.push(() => {
              const map = zset.get(key);
              if (!map) return;
              for (const [m, s] of map.entries()) {
                if (s <= max) map.delete(m);
              }
            });
            return chain;
          },
          exec: async () => {
            ops.forEach((op) => op());
            return [];
          }
        };
        return chain;
      }),
      zrangebyscore: vi.fn(async (key: string, min: number) => {
        const map = zset.get(key);
        if (!map) return [];
        return [...map.entries()].filter(([, score]) => score >= min).map(([member]) => member);
      }),
      mget: vi.fn(async (...keys: string[]) => keys.map((key) => store.get(key) ?? null)),
      zrem: vi.fn(async () => 0),
      set: vi.fn(async (key: string, value: string, ...args: unknown[]) => {
        if (args.includes('NX') && store.has(key)) {
          return null;
        }
        store.set(key, value);
        return 'OK';
      }),
      get: vi.fn(async (key: string) => store.get(key) ?? null),
      del: vi.fn(async (key: string) => (store.delete(key) ? 1 : 0)),
      eval: vi.fn(async (script: string, _numKeys: number, key: string, owner: string) => {
        if (script.includes('PEXPIRE')) {
          return store.get(key) === owner ? 1 : 0;
        }
        if (script.includes("redis.call('DEL'") && !script.includes('cjson')) {
          if (store.get(key) === owner) {
            store.delete(key);
            return 1;
          }
          return 0;
        }
        return 1;
      }),
      publish: vi.fn(async (channel: string, message: string) => {
        for (const cb of listeners.get('message') ?? []) {
          cb(channel, message);
        }
        return 1;
      }),
      duplicate: vi.fn(() => subscriberMock)
    } as unknown as Redis;

    const rttSamples: number[] = [];
    const subErrors: Error[] = [];
    const state = new RedisClusterState(redisMock, {
      prefix: 'custom:',
      onRoundTrip: (ms) => rttSamples.push(ms),
      onError: (err) => subErrors.push(err)
    });

    await state.upsertNodeHeartbeat(
      { nodeId: 'pod-1', podAddr: 'http://100.64.0.1:3010', roles: ['inbound'], startedAt: 1000 },
      15_000,
      1000
    );
    const nodes = await state.listAliveNodes('inbound', 2000);
    expect(nodes).toHaveLength(1);
    expect(nodes[0]?.podAddr).toBe('http://100.64.0.1:3010');

    expect(await state.acquireLease('bot-1', 'pod-1', 15_000)).toBe(true);
    expect(await state.acquireLease('bot-1', 'pod-2', 15_000)).toBe(false);
    expect(await state.releaseLease('bot-1', 'pod-1')).toBe(true);

    const msgsA: string[] = [];
    const msgsB: string[] = [];
    await state.subscribeBroadcast('ch-a', (msg) => msgsA.push(msg));
    await state.subscribeBroadcast('ch-b', (msg) => msgsB.push(msg));
    // 多个频道只复用 1 条独立订阅连接
    expect(redisMock.duplicate).toHaveBeenCalledTimes(1);

    await state.publishBroadcast('ch-a', 'hello-a');
    expect(msgsA).toEqual(['hello-a']);
    expect(msgsB).toEqual([]);
    expect(rttSamples.length).toBeGreaterThan(0);

    // Subscriber must attach an error listener so disconnects never crash the process
    const errorListeners = listeners.get('error') ?? [];
    expect(errorListeners.length).toBeGreaterThan(0);
    errorListeners[0]?.(new Error('redis sub disconnect'));
    expect(subErrors).toHaveLength(1);
    expect(subErrors[0]?.message).toBe('redis sub disconnect');

    await state.close();
    expect(subscriberMock.quit).toHaveBeenCalledTimes(1);

    // Corrupted JSON or invalid schema at Redis boundary must be discarded safely
    store.set('custom:conn:bad-json', '{not-json');
    expect(await state.getConnectionRoute('bad-json')).toBeNull();
    store.set('custom:conn:bad-schema', JSON.stringify({ connId: 'bad-schema' }));
    expect(await state.getConnectionRoute('bad-schema')).toBeNull();

    // Valid route with older expiresAt (clock skew) must NOT be deleted by getConnectionRoute
    const skewedRoute = {
      connId: 'conn-skew',
      namespace: 'plugin-debug',
      nodeId: 'pod-2',
      podAddr: 'http://100.64.0.2:3010',
      connectedAt: 100,
      lastSeenAt: 200,
      expiresAt: 300
    };
    expect(await state.setConnectionRouteIfAbsent(skewedRoute, 15_000)).toBe(true);
    expect(await state.setConnectionRouteIfAbsent(skewedRoute, 15_000)).toBe(false);
    expect(await state.getConnectionRoute('conn-skew')).toEqual(skewedRoute);
    expect(store.has('custom:conn:conn-skew')).toBe(true);
  });

  it('rolls back channelHandlers on subscribe failure and isolates throwing message handlers', async () => {
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    let failFirstSubscribe = true;
    const subscriberMock = {
      on: vi.fn((event: string, cb: (...args: unknown[]) => void) => {
        const list = listeners.get(event) ?? [];
        list.push(cb);
        listeners.set(event, list);
      }),
      subscribe: vi.fn(async () => {
        if (failFirstSubscribe) {
          failFirstSubscribe = false;
          throw new Error('redis subscribe failed');
        }
        return 1;
      }),
      unsubscribe: vi.fn(async () => 0),
      quit: vi.fn(async () => 'OK')
    };

    const redisMock = {
      duplicate: vi.fn(() => subscriberMock),
      publish: vi.fn(async (channel: string, message: string) => {
        for (const cb of listeners.get('message') ?? []) {
          cb(channel, message);
        }
        return 1;
      })
    } as unknown as Redis;

    const errors: Error[] = [];
    const state = new RedisClusterState(redisMock, {
      prefix: 'rb:',
      onError: (err) => errors.push(err)
    });

    await expect(state.subscribeBroadcast('sync', () => {})).rejects.toThrow(
      'redis subscribe failed'
    );

    // Retry must actually re-subscribe (not silently skip because of stale channelHandlers entry)
    const received: string[] = [];
    await state.subscribeBroadcast('sync', () => {
      throw new Error('boom-handler');
    });
    await state.subscribeBroadcast('sync', (msg) => received.push(msg));
    expect(subscriberMock.subscribe).toHaveBeenCalledTimes(2);

    await state.publishBroadcast('sync', 'payload-1');
    expect(received).toEqual(['payload-1']);
    expect(errors.map((e) => e.message)).toContain('boom-handler');
    await state.close();
  });
});
