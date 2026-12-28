import type Redis from 'ioredis';
import { describe, expect, it, vi } from 'vitest';

import {
  InMemoryOutboundEndpointStore,
  RedisOutboundEndpointStore
} from './outbound-endpoint.store';

describe('OutboundEndpointStore', () => {
  it('supports upsert with monotonic version, get, sorted list, and remove in memory', async () => {
    const store = new InMemoryOutboundEndpointStore();

    const v1 = await store.upsert(
      'ep-b',
      {
        namespace: 'im-feishu',
        driver: 'mock',
        enabled: true,
        config: { appId: 'b1' },
        meta: { tenant: 't1' }
      },
      1000
    );
    expect(v1.version).toBe(1);
    expect(v1.meta).toEqual({ tenant: 't1' });

    const v2 = await store.upsert(
      'ep-b',
      {
        namespace: 'im-feishu',
        driver: 'mock',
        enabled: true,
        config: { appId: 'b2' }
      },
      2000
    );
    expect(v2.version).toBe(2);
    expect(v2.updatedAt).toBe(2000);

    await store.upsert(
      'ep-a',
      {
        namespace: 'im-wecom',
        driver: 'mock',
        enabled: false,
        config: { secret: 's1' }
      },
      3000
    );

    const listed = await store.list();
    expect(listed.map((r) => r.endpointId)).toEqual(['ep-a', 'ep-b']);
    expect((await store.get('ep-b'))?.version).toBe(2);
    expect(await store.remove('ep-b')).toBe(true);
    expect(await store.remove('ep-b')).toBe(false);
    expect(await store.get('ep-b')).toBeNull();

    // Deleting and recreating the same endpointId keeps version strictly monotonic (never resets to 1)
    const v3 = await store.upsert(
      'ep-b',
      {
        namespace: 'im-feishu',
        driver: 'mock',
        enabled: true,
        config: { appId: 'b3' }
      },
      4000
    );
    expect(v3.version).toBe(3);

    // Overlong endpointId (>128 chars) is rejected at store boundary
    await expect(
      store.upsert('x'.repeat(129), {
        namespace: 'im-feishu',
        driver: 'mock',
        enabled: true,
        config: {}
      })
    ).rejects.toThrow();
  });

  it('uses atomic Lua upsert in RedisOutboundEndpointStore and skips corrupted entries on read', async () => {
    const hash = new Map<string, string>();
    const versions = new Map<string, number>();
    const redisMock = {
      eval: vi.fn(
        async (
          _script: string,
          _numKeys: number,
          _hashKey: string,
          _versionHashKey: string,
          endpointId: string,
          namespace: string,
          driver: string,
          enabledFlag: string,
          configJson: string,
          metaJson: string,
          nowStr: string
        ) => {
          const existingRaw = hash.get(endpointId);
          const existingVersion = existingRaw
            ? ((JSON.parse(existingRaw) as { version?: number }).version ?? 0)
            : 0;
          const prevVersion = Math.max(existingVersion, versions.get(endpointId) ?? 0);
          const nextVersion = prevVersion + 1;
          versions.set(endpointId, nextVersion);
          const payload = {
            endpointId,
            namespace,
            driver,
            version: nextVersion,
            enabled: enabledFlag === '1',
            config: JSON.parse(configJson) as Record<string, unknown>,
            ...(metaJson ? { meta: JSON.parse(metaJson) as Record<string, string> } : {}),
            updatedAt: Number(nowStr)
          };
          hash.set(endpointId, JSON.stringify(payload));
          return nextVersion;
        }
      ),
      hget: vi.fn(async (_hashKey: string, field: string) => hash.get(field) ?? null),
      hdel: vi.fn(async (_hashKey: string, field: string) => (hash.delete(field) ? 1 : 0)),
      hgetall: vi.fn(async () => Object.fromEntries(hash.entries()))
    } as unknown as Redis;

    const store = new RedisOutboundEndpointStore(redisMock, 'test-gw');

    const first = await store.upsert(
      'ep-1',
      {
        namespace: 'im-feishu',
        driver: 'mock',
        enabled: true,
        config: { tags: [] }
      },
      100
    );
    const second = await store.upsert(
      'ep-1',
      {
        namespace: 'im-feishu',
        driver: 'mock',
        enabled: true,
        config: { tags: ['a'] },
        meta: { env: 'prod' }
      },
      200
    );

    expect(first.version).toBe(1);
    expect(second.version).toBe(2);
    expect(redisMock.eval).toHaveBeenCalledTimes(2);

    // Corrupted entries are safely ignored instead of failing list() or get()
    hash.set('ep-corrupt-json', '{broken');
    hash.set('ep-corrupt-schema', JSON.stringify({ endpointId: 'ep-corrupt-schema' }));

    expect(await store.get('ep-corrupt-json')).toBeNull();
    expect(await store.get('ep-corrupt-schema')).toBeNull();
    const listed = await store.list();
    expect(listed.map((r) => r.endpointId)).toEqual(['ep-1']);
    expect(listed[0]?.meta).toEqual({ env: 'prod' });

    expect(await store.remove('ep-1')).toBe(true);
    expect(await store.get('ep-1')).toBeNull();

    // Recreating after remove keeps version strictly monotonic (3, not 1)
    const recreated = await store.upsert(
      'ep-1',
      {
        namespace: 'im-feishu',
        driver: 'mock',
        enabled: true,
        config: { recreated: true }
      },
      300
    );
    expect(recreated.version).toBe(3);
  });
});
