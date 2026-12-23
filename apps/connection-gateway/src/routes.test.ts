import http from 'node:http';

import {
  ConnectionGatewayClient,
  GATEWAY_FORWARDED_HEADER,
  GATEWAY_TARGET_NODE_HEADER,
  GATEWAY_WS_PROTOCOL,
  HmacGatewayConnectToken
} from '@fastgpt-plugin/connection-gateway-protocol';
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket as WsClient } from 'ws';

import { InMemoryClusterState } from '@infrastructure/connection-gateway/memory-cluster-state';
import { UplinkSinkRegistry } from '@infrastructure/connection-gateway/uplink-sink.registry';

import { makeConnectionGatewayDeps } from './deps';
import { createConnectionGatewayApp } from './routes';

const AUTH_TOKEN = 'test-gateway-auth-token-32-chars-min';
const JWT_SECRET = 'test-gateway-jwt-secret-32-chars-min';

async function startGatewayInstance(options: {
  nodeId: string;
  clusterState: InMemoryClusterState;
  uplinkSinks?: UplinkSinkRegistry;
}) {
  const httpServerPlaceholder = http.createServer();
  await new Promise<void>((resolve) => httpServerPlaceholder.listen(0, '127.0.0.1', resolve));
  const httpAddr = httpServerPlaceholder.address();
  if (!httpAddr || typeof httpAddr === 'string') {
    throw new Error('Failed to bind ephemeral port');
  }
  const httpPort = httpAddr.port;
  await new Promise<void>((resolve) => httpServerPlaceholder.close(() => resolve()));

  const podAddr = `http://127.0.0.1:${httpPort}`;
  const deps = makeConnectionGatewayDeps({
    nodeId: options.nodeId,
    podAddr,
    roles: ['inbound'],
    authToken: AUTH_TOKEN,
    jwtSecret: JWT_SECRET,
    clusterState: options.clusterState,
    uplinkSinks: options.uplinkSinks ?? new UplinkSinkRegistry(),
    wsPath: '/connection-gateway/v1'
  });

  const app = createConnectionGatewayApp(deps);
  const httpServer = await new Promise<ReturnType<typeof serve>>((resolve) => {
    const server = serve({ fetch: app.fetch, port: httpPort, hostname: '127.0.0.1' }, () => {
      resolve(server);
    });
  });
  const wsServer = http.createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  wsServer.on('upgrade', (req, socket, head) => {
    deps.websocketTransport?.handleUpgrade(req, socket, head);
  });

  await new Promise<void>((resolve) => wsServer.listen(0, '127.0.0.1', resolve));
  const wsAddr = wsServer.address();
  if (!wsAddr || typeof wsAddr === 'string') {
    throw new Error('Failed to bind ws port');
  }
  await deps.startClusterHeartbeat();

  return {
    deps,
    podAddr,
    wsUrl: `ws://127.0.0.1:${wsAddr.port}/connection-gateway/v1`,
    close: async () => {
      await deps.stop();
      await new Promise<void>((resolve) => wsServer.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  };
}

describe('connection-gateway HTTP routes + cross-pod forwarding', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('forwards status, send, stream, abort cancel, and close across pods via podAddr', async () => {
    const clusterState = new InMemoryClusterState();
    const podA = await startGatewayInstance({ nodeId: 'pod-a', clusterState });
    const podB = await startGatewayInstance({ nodeId: 'pod-b', clusterState });
    cleanups.push(podA.close, podB.close);

    const tokenSigner = new HmacGatewayConnectToken(JWT_SECRET);
    const now = Date.now();
    const token = tokenSigner.sign({
      connId: 'conn-cross-pod',
      namespace: 'plugin-debug',
      issuedAt: now,
      expiresAt: now + 60_000
    });

    // Client connects to Pod A
    const ws = new WsClient(podA.wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    const receivedFrames: unknown[] = [];
    const authed = new Promise<void>((resolve, reject) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg.type === 'authed') {
          resolve();
        } else if (msg.type === 'error') {
          reject(new Error(msg.message));
        } else if (msg.type === 'frame') {
          receivedFrames.push(msg.payload);
        } else if (msg.type === 'stream.open') {
          ws.send(
            JSON.stringify({
              protocol: GATEWAY_WS_PROTOCOL,
              type: 'stream.data',
              streamId: msg.streamId,
              payload: { echo: msg.payload, step: 1 }
            })
          );
          ws.send(
            JSON.stringify({
              protocol: GATEWAY_WS_PROTOCOL,
              type: 'stream.end',
              streamId: msg.streamId
            })
          );
        }
      });
    });

    ws.send(
      JSON.stringify({
        protocol: GATEWAY_WS_PROTOCOL,
        type: 'auth',
        requestId: 'auth-1',
        token
      })
    );
    await authed;

    // Business client hits Pod B (non-owner)
    const clientViaPodB = new ConnectionGatewayClient({
      baseUrl: podB.podAddr,
      authToken: AUTH_TOKEN
    });

    const status = await clientViaPodB.getConnection('conn-cross-pod');
    expect(status?.nodeId).toBe('pod-a');
    expect(status?.connected).toBe(true);

    await clientViaPodB.send('conn-cross-pod', { payload: { hello: 'via-pod-b' } });
    await vi.waitFor(() => {
      expect(receivedFrames).toEqual([{ hello: 'via-pod-b' }]);
    });

    const chunks = [];
    for await (const chunk of clientViaPodB.stream('conn-cross-pod', {
      streamId: 'stream-cross-1',
      payload: { task: 'ping' }
    })) {
      chunks.push(chunk);
    }
    expect(chunks).toEqual([
      { type: 'data', streamId: 'stream-cross-1', payload: { echo: { task: 'ping' }, step: 1 } },
      { type: 'end', streamId: 'stream-cross-1' }
    ]);

    // Target-node mismatch guard prevents stale-IP misrouting
    const mismatchRes = await fetch(`${podA.podAddr}/internal/connections/conn-cross-pod`, {
      headers: {
        Authorization: `Bearer ${AUTH_TOKEN}`,
        [GATEWAY_FORWARDED_HEADER]: '1',
        [GATEWAY_TARGET_NODE_HEADER]: 'wrong-node'
      }
    });
    expect(mismatchRes.status).toBe(404);

    // Cross-pod close via Pod B closes the actual WebSocket on Pod A
    const wsClosed = new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
    });
    const closeResult = await clientViaPodB.close('conn-cross-pod', 'replaced');
    expect(closeResult).toEqual({ closed: true });
    await wsClosed;

    expect(podB.deps.metrics.snapshot().forwardedRequests).toBeGreaterThanOrEqual(4);
  });

  it('cleans up stale cluster routes when send or stream peer forwarding receives 404', async () => {
    const clusterState = new InMemoryClusterState();
    const podA = await startGatewayInstance({ nodeId: 'pod-stale-a', clusterState });
    const podB = await startGatewayInstance({ nodeId: 'pod-stale-b', clusterState });
    cleanups.push(podA.close, podB.close);

    const now = Date.now();
    // Inject a stale route pointing to pod-stale-a (which has no local WS for it)
    await clusterState.setConnectionRoute(
      {
        connId: 'conn-stale-send',
        namespace: 'plugin-debug',
        nodeId: 'pod-stale-a',
        podAddr: podA.podAddr,
        connectedAt: now,
        lastSeenAt: now,
        expiresAt: now + 60_000
      },
      60_000
    );
    await clusterState.setConnectionRoute(
      {
        connId: 'conn-stale-stream',
        namespace: 'plugin-debug',
        nodeId: 'pod-stale-a',
        podAddr: podA.podAddr,
        connectedAt: now,
        lastSeenAt: now,
        expiresAt: now + 60_000
      },
      60_000
    );

    const clientViaPodB = new ConnectionGatewayClient({
      baseUrl: podB.podAddr,
      authToken: AUTH_TOKEN
    });

    await expect(
      clientViaPodB.send('conn-stale-send', { payload: { ping: 1 } })
    ).rejects.toMatchObject({ status: 404 });
    expect(await clusterState.getConnectionRoute('conn-stale-send')).toBeNull();

    const consumeStream = async () => {
      const received: unknown[] = [];
      for await (const chunk of clientViaPodB.stream('conn-stale-stream', {
        payload: { ping: 2 }
      })) {
        received.push(chunk);
      }
      return received;
    };
    await expect(consumeStream()).rejects.toMatchObject({ status: 404 });
    expect(await clusterState.getConnectionRoute('conn-stale-stream')).toBeNull();
  });
});
