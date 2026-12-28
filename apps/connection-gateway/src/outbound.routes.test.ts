import http from 'node:http';

import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it } from 'vitest';

import { InMemoryClusterState } from '@infrastructure/connection-gateway/memory-cluster-state';
import type { OutboundDriver } from '@infrastructure/connection-gateway/outbound-driver.port';
import { InMemoryOutboundEndpointStore } from '@infrastructure/connection-gateway/outbound-endpoint.store';

import { makeConnectionGatewayDeps } from './deps';
import { createConnectionGatewayApp } from './routes';

const AUTH_TOKEN = 'test-outbound-auth-token-32-chars-min';

async function getFreePort(): Promise<number> {
  const srv = http.createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to acquire free port');
  }
  const port = addr.port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

describe('outbound endpoint declarative routes', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });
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

  it('forwards status query from non-owner pod to owner pod and reports actual error/reconnecting state', async () => {
    const clusterState = new InMemoryClusterState();
    const outboundEndpointStore = new InMemoryOutboundEndpointStore();
    const failingDriver: OutboundDriver = {
      name: 'failing-driver',
      async connect() {
        throw new Error('upstream handshake refused');
      }
    };

    const portA = await getFreePort();
    const podAAddr = `http://127.0.0.1:${portA}`;
    const depsA = makeConnectionGatewayDeps({
      nodeId: 'outbound-pod-a',
      podAddr: podAAddr,
      roles: ['outbound'],
      authToken: AUTH_TOKEN,
      clusterState,
      outboundEndpointStore,
      outboundDrivers: [failingDriver],
      outboundReconcileIntervalMs: 60_000
    });
    const appA = createConnectionGatewayApp(depsA);
    const serverA = await new Promise<ReturnType<typeof serve>>((resolve) => {
      const server = serve({ fetch: appA.fetch, port: portA, hostname: '127.0.0.1' }, () => {
        resolve(server);
      });
    });
    cleanups.push(async () => {
      await depsA.stop();
      await new Promise<void>((resolve) => serverA.close(() => resolve()));
    });

    await depsA.startClusterHeartbeat();

    // Upsert endpoint while only pod A is alive so pod A acquires the lease
    await outboundEndpointStore.upsert('bot-failing', {
      namespace: 'im-feishu',
      driver: 'failing-driver',
      enabled: true,
      config: { secret: 'do-not-leak' }
    });
    await depsA.outboundScheduler!.reconcile();

    // Start non-owner pod B (inbound-only or secondary pod that does NOT own the lease)
    const depsB = makeConnectionGatewayDeps({
      nodeId: 'outbound-pod-b',
      podAddr: 'http://127.0.0.1:39999',
      roles: ['inbound'],
      authToken: AUTH_TOKEN,
      clusterState,
      outboundEndpointStore,
      outboundReconcileIntervalMs: 60_000
    });
    cleanups.push(() => depsB.stop());
    const appB = createConnectionGatewayApp(depsB);

    const statusRes = await appB.request('/internal/outbound/endpoints/bot-failing/status', {
      headers: { Authorization: `Bearer ${AUTH_TOKEN}` }
    });
    expect(statusRes.status).toBe(200);
    const body = await statusRes.json();
    expect(body.data).toMatchObject({
      endpointId: 'bot-failing',
      ownerNodeId: 'outbound-pod-a',
      state: 'reconnecting',
      lastError: 'upstream handshake refused'
    });
    expect(JSON.stringify(body)).not.toContain('do-not-leak');

    // Overlong endpointId (>128 chars) is rejected with 400
    const badIdRes = await appB.request(`/internal/outbound/endpoints/${'x'.repeat(129)}`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${AUTH_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        namespace: 'im-feishu',
        driver: 'mock',
        enabled: true,
        config: {}
      })
    });
    expect(badIdRes.status).toBe(400);
  });
});
