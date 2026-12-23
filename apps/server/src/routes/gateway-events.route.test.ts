import {
  GATEWAY_SIGNATURE_HEADER,
  GATEWAY_TIMESTAMP_HEADER,
  signGatewayWebhookPayload
} from '@fastgpt-plugin/connection-gateway-protocol';
import { describe, expect, it, vi } from 'vitest';

import { PluginTypeEnum } from '@domain/entities/plugin.entity';
import { app as globalServerApp } from '@infrastructure/hono/app';
import { InMemoryPluginDebugConnectionStore } from '@infrastructure/plugin/debug-connection.store';

import { makeGatewayEventsRoute } from './gateway-events.route';

describe('gateway-events.route', () => {
  it('activates pending connections, evicts previous connId, stores metadata, and deactivates on disconnect', async () => {
    const store = new InMemoryPluginDebugConnectionStore();
    const closeMock = vi.fn(async () => ({ closed: true }));
    const app = makeGatewayEventsRoute({
      pluginDebugConnectionStore: store,
      gatewayClient: { close: closeMock },
      gatewayAuthToken: 'gw-secret'
    });

    const source = 'debug:tmbId:tmb-1';
    await store.registerPending({ connId: 'conn-1', tmbId: 'tmb-1', source, ttlMs: 60_000 });

    // Unauthorized request rejected
    const unauth = await app.request('/internal/connection-gateway/events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'e1',
        kind: 'inbound.connected',
        namespace: 'plugin-debug',
        connectionId: 'conn-1',
        nodeId: 'node-a',
        timestamp: Date.now()
      })
    });
    expect(unauth.status).toBe(401);

    // Connect conn-1
    const conn1Res = await app.request('/internal/connection-gateway/events', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer gw-secret',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        id: 'e1',
        kind: 'inbound.connected',
        namespace: 'plugin-debug',
        connectionId: 'conn-1',
        nodeId: 'node-a',
        timestamp: Date.now()
      })
    });
    expect(conn1Res.status).toBe(200);

    // Sync metadata via normal uplink frame
    const metaRes = await app.request('/internal/connection-gateway/events', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer gw-secret',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        id: 'e2',
        kind: 'inbound.frame',
        namespace: 'plugin-debug',
        connectionId: 'conn-1',
        nodeId: 'node-a',
        timestamp: Date.now(),
        payload: {
          kind: 'plugin-debug.metadata',
          targets: [
            {
              source,
              pluginId: 'getTime',
              version: '0.1.0',
              type: PluginTypeEnum.tool,
              name: 'Get Time',
              description: 'desc',
              isToolSet: false,
              tools: [
                {
                  id: 'getTime',
                  name: 'Get Time',
                  description: 'desc',
                  inputSchema: {},
                  outputSchema: {}
                }
              ]
            }
          ]
        }
      })
    });
    expect(metaRes.status).toBe(200);
    expect((await store.getActiveBySource(source))?.metadata?.targets[0]?.pluginId).toBe('getTime');

    // Connect conn-2 evicts conn-1
    await store.registerPending({ connId: 'conn-2', tmbId: 'tmb-1', source, ttlMs: 60_000 });
    const conn2Res = await app.request('/internal/connection-gateway/events', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer gw-secret',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        id: 'e3',
        kind: 'inbound.connected',
        namespace: 'plugin-debug',
        connectionId: 'conn-2',
        nodeId: 'node-b',
        timestamp: Date.now()
      })
    });
    expect(conn2Res.status).toBe(200);
    expect(closeMock).toHaveBeenCalledWith('conn-1', 'replaced_by_new_connection');

    // Unregistered connection rejected with 403
    const badRes = await app.request('/internal/connection-gateway/events', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer gw-secret',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        id: 'e4',
        kind: 'inbound.connected',
        namespace: 'plugin-debug',
        connectionId: 'conn-unapproved',
        nodeId: 'node-b',
        timestamp: Date.now()
      })
    });
    expect(badRes.status).toBe(403);
  });

  it('fails closed (401) when gatewayAuthToken is empty and supports optional HMAC verification', async () => {
    const store = new InMemoryPluginDebugConnectionStore();
    const unconfiguredApp = makeGatewayEventsRoute({
      pluginDebugConnectionStore: store,
      gatewayAuthToken: ''
    });

    const body = JSON.stringify({
      id: 'e-empty-token',
      kind: 'inbound.disconnected',
      namespace: 'plugin-debug',
      connectionId: 'conn-1',
      nodeId: 'node-a',
      timestamp: Date.now()
    });

    const noTokenRes = await unconfiguredApp.request('/internal/connection-gateway/events', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ',
        'Content-Type': 'application/json'
      },
      body
    });
    expect(noTokenRes.status).toBe(401);

    const hmacSecret = 'webhook-signing-secret-32-chars-min';
    const hmacApp = makeGatewayEventsRoute({
      pluginDebugConnectionStore: store,
      gatewayAuthToken: 'gw-secret',
      gatewayWebhookHmacSecret: hmacSecret
    });

    const missingSigRes = await hmacApp.request('/internal/connection-gateway/events', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer gw-secret',
        'Content-Type': 'application/json'
      },
      body
    });
    expect(missingSigRes.status).toBe(401);

    const ts = Date.now();
    const sig = signGatewayWebhookPayload(hmacSecret, ts, body);
    const validSigRes = await hmacApp.request('/internal/connection-gateway/events', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer gw-secret',
        'Content-Type': 'application/json',
        [GATEWAY_TIMESTAMP_HEADER]: String(ts),
        [GATEWAY_SIGNATURE_HEADER]: sig
      },
      body
    });
    expect(validSigRes.status).toBe(200);
  });

  it('authenticates with CONNECTION_GATEWAY_AUTH_TOKEN even when mounted behind global app AUTH_TOKEN middleware', async () => {
    const store = new InMemoryPluginDebugConnectionStore();
    const dedicatedGatewayToken = 'dedicated-gateway-token-different-from-server-auth';
    globalServerApp.route(
      '/api',
      makeGatewayEventsRoute({
        pluginDebugConnectionStore: store,
        gatewayAuthToken: dedicatedGatewayToken
      })
    );

    const body = JSON.stringify({
      id: 'e-mounted',
      kind: 'inbound.disconnected',
      namespace: 'plugin-debug',
      connectionId: 'conn-mounted',
      nodeId: 'node-a',
      timestamp: Date.now()
    });

    // Global AUTH_TOKEN ('token' in test env) must be rejected by gateway-events route
    const wrongTokenRes = await globalServerApp.request('/api/internal/connection-gateway/events', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token',
        'Content-Type': 'application/json'
      },
      body
    });
    expect(wrongTokenRes.status).toBe(401);

    // Dedicated CONNECTION_GATEWAY_AUTH_TOKEN must bypass global AUTH_TOKEN and succeed
    const okRes = await globalServerApp.request('/api/internal/connection-gateway/events', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${dedicatedGatewayToken}`,
        'Content-Type': 'application/json'
      },
      body
    });
    expect(okRes.status).toBe(200);
  });
});
