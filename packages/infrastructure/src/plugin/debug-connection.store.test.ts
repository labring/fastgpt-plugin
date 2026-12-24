import { describe, expect, it } from 'vitest';

import { PluginTypeEnum } from '@domain/entities/plugin.entity';

import { InMemoryPluginDebugConnectionStore } from './debug-connection.store';

describe('PluginDebugConnectionStore', () => {
  it('handles pending registration, activation, eviction tracking, metadata updates, and CAS disconnect', async () => {
    const store = new InMemoryPluginDebugConnectionStore();
    const source = 'debug:tmbId:tmb-1';

    await store.registerPending({
      connId: 'conn-1',
      tmbId: 'tmb-1',
      source,
      ttlMs: 60_000,
      now: 1000
    });

    const first = await store.activate({ connId: 'conn-1', now: 1100 });
    expect(first?.active.connId).toBe('conn-1');
    expect(first?.previousConnId).toBeUndefined();

    const updated = await store.updateMetadata({
      connId: 'conn-1',
      metadata: {
        targets: [
          {
            source,
            pluginId: 'demoTool',
            version: '0.1.0',
            type: PluginTypeEnum.tool,
            name: 'Demo',
            description: 'Demo tool',
            isToolSet: false,
            tools: [
              {
                id: 'demoTool',
                name: 'Demo',
                description: 'Demo tool',
                inputSchema: {},
                outputSchema: {}
              }
            ]
          }
        ]
      },
      now: 1200
    });
    expect(updated).toBe(true);
    expect((await store.getActiveBySource(source))?.metadata?.targets).toHaveLength(1);

    // Reconnect replaces conn-1 with conn-2
    await store.registerPending({
      connId: 'conn-2',
      tmbId: 'tmb-1',
      source,
      ttlMs: 60_000,
      now: 2000
    });
    const second = await store.activate({ connId: 'conn-2', now: 2100 });
    expect(second?.active.connId).toBe('conn-2');
    expect(second?.previousConnId).toBe('conn-1');

    // Stale disconnect from conn-1 MUST NOT clear conn-2
    expect(await store.deactivate({ connId: 'conn-1' })).toBe(false);
    expect((await store.getActiveBySource(source))?.connId).toBe('conn-2');

    // Stale metadata update from conn-1 is rejected
    expect(await store.updateMetadata({ connId: 'conn-1', metadata: { targets: [] } })).toBe(false);

    // Active disconnect clears conn-2
    expect(await store.deactivate({ connId: 'conn-2' })).toBe(true);
    expect(await store.getActiveBySource(source)).toBeNull();
  });

  it('rejects activating expired or unknown pending connections', async () => {
    const store = new InMemoryPluginDebugConnectionStore();
    await store.registerPending({
      connId: 'conn-exp',
      tmbId: 'tmb-1',
      source: 'debug:tmbId:tmb-1',
      ttlMs: 1000,
      now: 1000
    });

    expect(await store.activate({ connId: 'unknown', now: 1500 })).toBeNull();
    expect(await store.activate({ connId: 'conn-exp', now: 2500 })).toBeNull();
  });

  it('invalidates prior pending tokens on clearBySource and newer registerPending for the same source', async () => {
    const store = new InMemoryPluginDebugConnectionStore();
    const source = 'debug:tmbId:tmb-race';

    await store.registerPending({
      connId: 'conn-p1',
      tmbId: 'tmb-race',
      source,
      keyId: 'k1',
      ttlMs: 60_000,
      now: 1000
    });
    expect((await store.getPending('conn-p1', 1000))?.keyId).toBe('k1');

    // Concurrent second exchange invalidates conn-p1
    await store.registerPending({
      connId: 'conn-p2',
      tmbId: 'tmb-race',
      source,
      keyId: 'k1',
      ttlMs: 60_000,
      now: 1100
    });
    expect(await store.getPending('conn-p1', 1100)).toBeNull();
    expect(await store.activate({ connId: 'conn-p1', now: 1200 })).toBeNull();

    // clearBySource (revoke / refresh) invalidates conn-p2 as well
    await store.clearBySource(source);
    expect(await store.getPending('conn-p2', 1200)).toBeNull();
    expect(await store.activate({ connId: 'conn-p2', now: 1300 })).toBeNull();
  });
});
