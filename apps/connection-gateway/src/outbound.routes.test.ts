import { describe, expect, it } from 'vitest';

import { InMemoryClusterState } from '@infrastructure/connection-gateway/memory-cluster-state';
import { InMemoryOutboundEndpointStore } from '@infrastructure/connection-gateway/outbound-endpoint.store';

import { makeConnectionGatewayDeps } from './deps';
import { createConnectionGatewayApp } from './routes';

const AUTH_TOKEN = 'test-outbound-auth-token-32-chars-min';

describe('outbound endpoint declarative routes', () => {
  it('upserts, redacts config secrets in status, increments version, and deletes endpoints', async () => {
    const clusterState = new InMemoryClusterState();
    const outboundEndpointStore = new InMemoryOutboundEndpointStore();
    const deps = makeConnectionGatewayDeps({
      nodeId: 'outbound-node-1',
      podAddr: 'http://127.0.0.1:3010',
      roles: ['outbound'],
      authToken: AUTH_TOKEN,
      clusterState,
      outboundEndpointStore,
      outboundReconcileIntervalMs: 60_000
    });
    expect(deps.websocketTransport).toBeUndefined();
    expect(deps.outboundPool).toBeDefined();

    await deps.startClusterHeartbeat();
    const app = createConnectionGatewayApp(deps);

    const putRes = await app.request('/internal/outbound/endpoints/feishu-bot-1', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${AUTH_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        namespace: 'im-feishu',
        driver: 'mock',
        enabled: true,
        config: { appId: 'cli_xxx', appSecret: 'SUPER_SECRET_VALUE' }
      })
    });
    expect(putRes.status).toBe(200);
    const putBody = await putRes.json();
    expect(JSON.stringify(putBody)).not.toContain('SUPER_SECRET_VALUE');
    expect(putBody.data).toMatchObject({
      endpointId: 'feishu-bot-1',
      namespace: 'im-feishu',
      driver: 'mock',
      version: 1,
      enabled: true
    });

    await deps.outboundScheduler!.reconcile();

    const statusRes = await app.request('/internal/outbound/endpoints/feishu-bot-1/status', {
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` }
    });
    expect(statusRes.status).toBe(200);
    const statusBody = await statusRes.json();
    expect(statusBody.data).toMatchObject({
      endpointId: 'feishu-bot-1',
      ownerNodeId: 'outbound-node-1',
      state: 'connected'
    });
    expect(JSON.stringify(statusBody)).not.toContain('SUPER_SECRET_VALUE');

    const delRes = await app.request('/internal/outbound/endpoints/feishu-bot-1', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` }
    });
    expect(delRes.status).toBe(200);
    expect((await delRes.json()).data).toEqual({ deleted: true });

    await deps.stop();
  });
});
