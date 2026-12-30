import http from 'node:http';

import {
  ConnectionGatewayClient,
  GATEWAY_FORWARDED_HEADER,
  GATEWAY_TARGET_NODE_HEADER,
  GATEWAY_WS_PROTOCOL,
  GatewayProtocolErrorCode,
  GatewayWsCloseCode,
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

    // Invalid closeCode is rejected with HTTP 400
    const badCloseRes = await fetch(`${podB.podAddr}/internal/connections/conn-cross-pod`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${AUTH_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ reason: 'bad_code', closeCode: 1006 })
    });
    expect(badCloseRes.status).toBe(400);

    // Cross-pod close via Pod B closes the actual WebSocket on Pod A with mapped closeCode 4001
    const wsClosed = new Promise<{ code: number; reason: string }>((resolve) => {
      ws.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
    });
    const closeResult = await clientViaPodB.close('conn-cross-pod', 'replaced_by_new_connection');
    expect(closeResult).toEqual({ closed: true });
    expect(await wsClosed).toEqual({
      code: GatewayWsCloseCode.replacedByNewConnection,
      reason: 'replaced_by_new_connection'
    });

    // Explicit closeCode also forwards across pods
    const wsExplicit = new WsClient(podA.wsUrl);
    await new Promise<void>((resolve, reject) => {
      wsExplicit.once('open', () => resolve());
      wsExplicit.once('error', reject);
    });
    const explicitToken = tokenSigner.sign({
      connId: 'conn-cross-pod-explicit-code',
      namespace: 'plugin-debug',
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000
    });
    const explicitAuthed = new Promise<void>((resolve) => {
      wsExplicit.on('message', (raw) => {
        if ((JSON.parse(raw.toString('utf8')) as { type?: string }).type === 'authed') {
          resolve();
        }
      });
    });
    wsExplicit.send(
      JSON.stringify({
        protocol: GATEWAY_WS_PROTOCOL,
        type: 'auth',
        requestId: 'auth-explicit',
        token: explicitToken
      })
    );
    await explicitAuthed;
    const wsExplicitClosed = new Promise<{ code: number; reason: string }>((resolve) => {
      wsExplicit.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
    });
    expect(
      await clientViaPodB.close('conn-cross-pod-explicit-code', 'slow_consumer_kick', undefined, {
        closeCode: GatewayWsCloseCode.slowConsumer
      })
    ).toEqual({ closed: true });
    expect(await wsExplicitClosed).toEqual({
      code: GatewayWsCloseCode.slowConsumer,
      reason: 'slow_consumer_kick'
    });

    expect(podB.deps.metrics.snapshot().forwardedRequests).toBeGreaterThanOrEqual(5);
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

  it('emits structured NDJSON error chunks on mid-stream timeout and mid-stream WS disconnect', async () => {
    const clusterState = new InMemoryClusterState();
    const podA = await startGatewayInstance({ nodeId: 'pod-err-a', clusterState });
    const podB = await startGatewayInstance({ nodeId: 'pod-err-b', clusterState });
    cleanups.push(podA.close, podB.close);

    const tokenSigner = new HmacGatewayConnectToken(JWT_SECRET);
    const openAuthedWs = async (connId: string) => {
      const ws = new WsClient(podA.wsUrl);
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve());
        ws.once('error', reject);
      });
      const now = Date.now();
      const token = tokenSigner.sign({
        connId,
        namespace: 'plugin-debug',
        issuedAt: now,
        expiresAt: now + 60_000
      });
      const authed = new Promise<void>((resolve, reject) => {
        const onMsg = (raw: Buffer) => {
          const msg = JSON.parse(raw.toString('utf8')) as { type: string; message?: string };
          if (msg.type === 'authed') {
            ws.off('message', onMsg);
            resolve();
          } else if (msg.type === 'error') {
            ws.off('message', onMsg);
            reject(new Error(msg.message ?? 'auth failed'));
          }
        };
        ws.on('message', onMsg);
      });
      ws.send(
        JSON.stringify({ protocol: GATEWAY_WS_PROTOCOL, type: 'auth', requestId: 'a1', token })
      );
      await authed;
      return ws;
    };

    // 1. Mid-stream timeout (tested across Pod B -> Pod A peer forwarding)
    const wsTimeout = await openAuthedWs('conn-stream-timeout');
    wsTimeout.on('message', (raw: Buffer) => {
      const msg = JSON.parse(raw.toString('utf8')) as { type: string; streamId?: string };
      if (msg.type === 'stream.open' && msg.streamId) {
        // Send one data chunk, then never send stream.end so timeout fires mid-stream
        wsTimeout.send(
          JSON.stringify({
            protocol: GATEWAY_WS_PROTOCOL,
            type: 'stream.data',
            streamId: msg.streamId,
            payload: { partial: true }
          })
        );
      }
    });

    const clientB = new ConnectionGatewayClient({ baseUrl: podB.podAddr, authToken: AUTH_TOKEN });
    const timeoutChunks = [];
    for await (const chunk of clientB.stream('conn-stream-timeout', {
      streamId: 's-timeout-1',
      payload: { wait: true },
      timeoutMs: 80
    })) {
      timeoutChunks.push(chunk);
    }
    expect(timeoutChunks).toEqual([
      { type: 'data', streamId: 's-timeout-1', payload: { partial: true } },
      expect.objectContaining({
        type: 'error',
        streamId: 's-timeout-1',
        code: GatewayProtocolErrorCode.streamTimeout
      })
    ]);
    wsTimeout.close();

    // 2. Mid-stream WS disconnect
    const wsDrop = await openAuthedWs('conn-stream-drop');
    wsDrop.on('message', (raw: Buffer) => {
      const msg = JSON.parse(raw.toString('utf8')) as { type: string; streamId?: string };
      if (msg.type === 'stream.open' && msg.streamId) {
        wsDrop.send(
          JSON.stringify({
            protocol: GATEWAY_WS_PROTOCOL,
            type: 'stream.data',
            streamId: msg.streamId,
            payload: { step: 1 }
          })
        );
        setTimeout(() => wsDrop.terminate(), 20);
      }
    });

    const dropChunks = [];
    for await (const chunk of clientB.stream('conn-stream-drop', {
      streamId: 's-drop-1',
      payload: { run: true },
      timeoutMs: 5_000
    })) {
      dropChunks.push(chunk);
    }
    expect(dropChunks).toEqual([
      { type: 'data', streamId: 's-drop-1', payload: { step: 1 } },
      expect.objectContaining({
        type: 'error',
        streamId: 's-drop-1',
        code: GatewayProtocolErrorCode.connectionClosed
      })
    ]);
  });

  it('handles resolveConnectionTarget auth-completion race without deleting route and revokes authenticating connections via DELETE', async () => {
    const clusterState = new InMemoryClusterState();
    let releaseConnectGate!: () => void;
    const connectGate = new Promise<void>((resolve) => {
      releaseConnectGate = resolve;
    });
    let holdConnect = false;
    const uplinkSinks = new UplinkSinkRegistry();
    uplinkSinks.register('plugin-debug', {
      type: 'gate',
      deliver: async (event) => {
        if (event.kind === 'inbound.connected' && holdConnect) {
          holdConnect = false;
          await connectGate;
        }
      }
    });

    const podA = await startGatewayInstance({ nodeId: 'pod-race-a', clusterState, uplinkSinks });
    cleanups.push(podA.close);

    const tokenSigner = new HmacGatewayConnectToken(JWT_SECRET);
    const client = new ConnectionGatewayClient({ baseUrl: podA.podAddr, authToken: AUTH_TOKEN });

    // 1. DELETE while auth is in flight intercepts auth and returns { closed: true }
    holdConnect = true;
    const ws1 = new WsClient(podA.wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws1.once('open', () => resolve());
      ws1.once('error', reject);
    });
    let gotAuthed = false;
    ws1.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8')) as { type?: string };
      if (msg.type === 'authed') gotAuthed = true;
    });
    const ws1Closed = new Promise<void>((resolve) => ws1.once('close', () => resolve()));

    const now = Date.now();
    const token1 = tokenSigner.sign({
      connId: 'conn-revoke-route',
      namespace: 'plugin-debug',
      issuedAt: now,
      expiresAt: now + 60_000
    });
    ws1.send(
      JSON.stringify({ protocol: GATEWAY_WS_PROTOCOL, type: 'auth', requestId: 'a-rev', token: token1 })
    );

    await vi.waitFor(() => {
      expect(podA.deps.inboundPool?.isAuthenticating('conn-revoke-route')).toBe(true);
    });
    const closeRes = await client.close('conn-revoke-route', 'revoked_during_auth');
    expect(closeRes).toEqual({ closed: true });
    releaseConnectGate();
    await ws1Closed;
    expect(gotAuthed).toBe(false);
    expect(await clusterState.getConnectionRoute('conn-revoke-route')).toBeNull();

    // 2. Race where handleAuth finishes while resolveConnectionTarget is awaiting getConnectionRoute
    const ws2 = new WsClient(podA.wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws2.once('open', () => resolve());
      ws2.once('error', reject);
    });
    const token2 = tokenSigner.sign({
      connId: 'conn-finish-race',
      namespace: 'plugin-debug',
      issuedAt: now,
      expiresAt: now + 60_000
    });
    const ws2Authed = new Promise<void>((resolve) => {
      ws2.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as { type?: string };
        if (msg.type === 'authed') resolve();
      });
    });

    const origGetRoute = clusterState.getConnectionRoute.bind(clusterState);
    let intercepted = false;
    vi.spyOn(clusterState, 'getConnectionRoute').mockImplementation(async (connId, ts) => {
      if (!intercepted && connId === 'conn-finish-race') {
        intercepted = true;
        // Simulate auth completing while getConnectionRoute is in flight
        ws2.send(
          JSON.stringify({
            protocol: GATEWAY_WS_PROTOCOL,
            type: 'auth',
            requestId: 'a-race',
            token: token2
          })
        );
        await ws2Authed;
      }
      return origGetRoute(connId, ts);
    });

    const status = await client.getConnection('conn-finish-race');
    expect(status?.connId).toBe('conn-finish-race');
    expect(status?.connected).toBe(true);
    expect((await origGetRoute('conn-finish-race'))?.nodeId).toBe('pod-race-a');
    ws2.close();
  });
});
