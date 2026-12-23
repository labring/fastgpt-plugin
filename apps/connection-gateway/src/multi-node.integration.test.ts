import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import http from 'node:http';

import {
  ConnectionGatewayClient,
  GATEWAY_WS_PROTOCOL,
  HmacGatewayConnectToken
} from '@fastgpt-plugin/connection-gateway-protocol';
import { serve } from '@hono/node-server';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket as WsClient } from 'ws';

import { InMemoryClusterState } from '@infrastructure/connection-gateway/memory-cluster-state';
import { RedisOutboundEndpointStore } from '@infrastructure/connection-gateway/outbound-endpoint.store';
import {
  createGatewayRedisClient,
  RedisClusterState
} from '@infrastructure/connection-gateway/redis-cluster-state';
import { RedisPluginDebugConnectionStore } from '@infrastructure/plugin/debug-connection.store';

import { makeConnectionGatewayDeps } from './deps';
import { createConnectionGatewayApp } from './routes';

const AUTH_TOKEN = 'multi-node-integration-auth-token-32-chars';
const JWT_SECRET = 'multi-node-integration-jwt-secret-32-chars';

function detectRedisBinary(): string | null {
  try {
    const out = execFileSync('which', ['redis-server'], { encoding: 'utf8' }).trim();
    return out || null;
  } catch {
    return null;
  }
}

async function getFreePort(): Promise<number> {
  const srv = http.createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Unable to acquire ephemeral port');
  }
  const port = addr.port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

async function startEphemeralRedis(binary: string): Promise<{
  redisUrl: string;
  stop: () => Promise<void>;
}> {
  const port = await getFreePort();
  const proc: ChildProcess = spawn(
    binary,
    ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'],
    { stdio: 'ignore' }
  );

  const redisUrl = `redis://127.0.0.1:${port}/0`;
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const probe = createGatewayRedisClient(redisUrl, { onError: () => {} });
    try {
      await probe.ping();
      await probe.quit();
      return {
        redisUrl,
        stop: async () => {
          proc.kill('SIGTERM');
          await new Promise<void>((resolve) => {
            proc.once('exit', () => resolve());
            setTimeout(() => {
              proc.kill('SIGKILL');
              resolve();
            }, 2_000);
          });
        }
      };
    } catch {
      probe.disconnect();
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  proc.kill('SIGKILL');
  throw new Error(`Failed to start ephemeral redis-server on port ${port}`);
}

async function startGatewayPod(options: {
  nodeId: string;
  clusterState: RedisClusterState | InMemoryClusterState;
  outboundEndpointStore?: RedisOutboundEndpointStore;
}) {
  const httpPort = await getFreePort();
  const podAddr = `http://127.0.0.1:${httpPort}`;

  const deps = makeConnectionGatewayDeps({
    nodeId: options.nodeId,
    podAddr,
    roles: ['inbound', 'outbound'],
    authToken: AUTH_TOKEN,
    jwtSecret: JWT_SECRET,
    clusterState: options.clusterState,
    ...(options.outboundEndpointStore
      ? { outboundEndpointStore: options.outboundEndpointStore }
      : {}),
    wsPath: '/connection-gateway/v1',
    outboundReconcileIntervalMs: 60_000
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
    throw new Error('Failed to acquire ws port');
  }

  await deps.startClusterHeartbeat();

  return {
    deps,
    podAddr,
    wsUrl: `ws://127.0.0.1:${wsAddr.port}/connection-gateway/v1`,
    close: async () => {
      await deps.drainConnections();
      await new Promise<void>((resolve) => wsServer.close(() => resolve()));
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await deps.closeInfra();
    }
  };
}

async function connectAndAuthWs(
  wsUrl: string,
  token: string,
  onStreamOpen?: (ws: WsClient, streamId: string, payload: unknown) => void
): Promise<WsClient> {
  const ws = new WsClient(wsUrl);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });

  await new Promise<void>((resolve, reject) => {
    const onMessage = (raw: Buffer) => {
      const msg = JSON.parse(raw.toString('utf8')) as {
        type: string;
        streamId?: string;
        payload?: unknown;
        message?: string;
      };
      if (msg.type === 'authed') {
        resolve();
      } else if (msg.type === 'error') {
        reject(new Error(msg.message ?? 'auth failed'));
      } else if (msg.type === 'stream.open' && msg.streamId) {
        onStreamOpen?.(ws, msg.streamId, msg.payload);
      }
    };
    ws.on('message', onMessage);
    ws.once('error', reject);
    ws.send(
      JSON.stringify({
        protocol: GATEWAY_WS_PROTOCOL,
        type: 'auth',
        requestId: 'req-auth',
        token
      })
    );
  });

  return ws;
}

const REDIS_BINARY = process.env.REDIS_URL ? null : detectRedisBinary();
const HAS_REAL_REDIS = Boolean(process.env.REDIS_URL || REDIS_BINARY);

describe.skipIf(!HAS_REAL_REDIS)(
  'Multi-pod Connection Gateway real Redis integration & O(Pod) connection count',
  () => {
    let redisUrl = process.env.REDIS_URL ?? '';
    let stopRedis: (() => Promise<void>) | null = null;
    const cleanups: Array<() => Promise<void>> = [];

    beforeAll(async () => {
      if (!redisUrl && REDIS_BINARY) {
        const started = await startEphemeralRedis(REDIS_BINARY);
        redisUrl = started.redisUrl;
        stopRedis = started.stop;
      }
    });

    afterEach(async () => {
      while (cleanups.length > 0) {
        await cleanups.pop()?.();
      }
    });

    afterAll(async () => {
      await stopRedis?.();
    });

    it('keeps Redis client connections O(Pod) constant under 200 concurrent idle WebSockets and supports cross-pod streaming', async () => {
      const prefix = `gw-test-${Date.now()}:`;
      const redisA = createGatewayRedisClient(redisUrl);
      const redisB = createGatewayRedisClient(redisUrl);
      const inspector = createGatewayRedisClient(redisUrl);
      cleanups.push(async () => {
        await redisA.quit().catch(() => {});
        await redisB.quit().catch(() => {});
        await inspector.quit().catch(() => {});
      });

      const stateA = new RedisClusterState(redisA, { prefix });
      const stateB = new RedisClusterState(redisB, { prefix });
      const storeA = new RedisOutboundEndpointStore(redisA, prefix);
      const storeB = new RedisOutboundEndpointStore(redisB, prefix);

      const podA = await startGatewayPod({
        nodeId: 'redis-pod-a',
        clusterState: stateA,
        outboundEndpointStore: storeA
      });
      const podB = await startGatewayPod({
        nodeId: 'redis-pod-b',
        clusterState: stateB,
        outboundEndpointStore: storeB
      });
      cleanups.push(podA.close, podB.close);

      // Baseline Redis CLIENT LIST count before any WebSocket clients connect
      const baselineClients = String(await inspector.call('CLIENT', 'LIST'))
        .trim()
        .split('\n')
        .filter(Boolean).length;

      const signer = new HmacGatewayConnectToken(JWT_SECRET);
      const now = Date.now();
      const totalConnections = 200;
      const sockets: WsClient[] = [];
      cleanups.push(async () => {
        for (const ws of sockets) {
          ws.terminate();
        }
      });

      // Open 200 concurrent WebSocket connections distributed across Pod A and Pod B
      const batchSize = 25;
      for (let start = 0; start < totalConnections; start += batchSize) {
        const batch = Array.from({ length: batchSize }, (_, offset) => {
          const idx = start + offset;
          const targetPod = idx % 2 === 0 ? podA : podB;
          const connId = `conn-scale-${idx}`;
          const token = signer.sign({
            connId,
            namespace: 'plugin-debug',
            issuedAt: now,
            expiresAt: now + 120_000
          });
          return connectAndAuthWs(targetPod.wsUrl, token, (ws, streamId, payload) => {
            ws.send(
              JSON.stringify({
                protocol: GATEWAY_WS_PROTOCOL,
                type: 'stream.data',
                streamId,
                payload: { connId, echo: payload }
              })
            );
            ws.send(
              JSON.stringify({
                protocol: GATEWAY_WS_PROTOCOL,
                type: 'stream.end',
                streamId
              })
            );
          });
        });
        sockets.push(...(await Promise.all(batch)));
      }

      expect(sockets).toHaveLength(totalConnections);

      // Key invariant: 200 concurrent WS connections must NOT increase Redis client count beyond O(Pod)
      const activeClients = String(await inspector.call('CLIENT', 'LIST'))
        .trim()
        .split('\n')
        .filter(Boolean).length;
      expect(activeClients).toBe(baselineClients);
      expect(activeClients).toBeLessThanOrEqual(8);

      // Cross-pod stream: conn-scale-0 lives on Pod A, invoked via Pod B
      const clientViaPodB = new ConnectionGatewayClient({
        baseUrl: podB.podAddr,
        authToken: AUTH_TOKEN
      });
      const chunks = [];
      for await (const chunk of clientViaPodB.stream('conn-scale-0', {
        streamId: 'redis-stream-1',
        payload: { hello: 'redis-multi-pod' }
      })) {
        chunks.push(chunk);
      }
      expect(chunks).toEqual([
        {
          type: 'data',
          streamId: 'redis-stream-1',
          payload: { connId: 'conn-scale-0', echo: { hello: 'redis-multi-pod' } }
        },
        { type: 'end', streamId: 'redis-stream-1' }
      ]);

      // Verify Redis-backed node discovery saw both pods without KEYS
      const aliveNodes = await stateA.listAliveNodes('inbound');
      expect(aliveNodes.map((n) => n.nodeId)).toEqual(['redis-pod-a', 'redis-pod-b']);
    });

    it('enforces atomic Lua CAS and preserves empty arrays in RedisPluginDebugConnectionStore', async () => {
      const redis = createGatewayRedisClient(redisUrl);
      cleanups.push(async () => {
        await redis.quit().catch(() => {});
      });

      const store = new RedisPluginDebugConnectionStore(redis, 60_000);
      const source = `debug:tmbId:cas-${Date.now()}`;

      await store.registerPending({ connId: 'c-1', tmbId: 't1', source, ttlMs: 60_000 });
      const first = await store.activate({ connId: 'c-1' });
      expect(first?.active.connId).toBe('c-1');
      // Double-activating the same pending connId is rejected atomically
      expect(await store.activate({ connId: 'c-1' })).toBeNull();

      // Empty targets array must survive Lua CAS update without cjson turning [] into {}
      expect(await store.updateMetadata({ connId: 'c-1', metadata: { targets: [] } })).toBe(true);
      const loaded = await store.getActiveBySource(source);
      expect(loaded?.metadata).toEqual({ targets: [] });

      // Replace c-1 with c-2
      await store.registerPending({ connId: 'c-2', tmbId: 't1', source, ttlMs: 60_000 });
      const second = await store.activate({ connId: 'c-2' });
      expect(second?.previousConnId).toBe('c-1');

      // Late stale deactivate & metadata update from c-1 MUST NOT clobber c-2
      expect(await store.deactivate({ connId: 'c-1' })).toBe(false);
      expect(await store.updateMetadata({ connId: 'c-1', metadata: { targets: [] } })).toBe(false);
      expect((await store.getActiveBySource(source))?.connId).toBe('c-2');

      // Active c-2 deactivate cleans up cleanly
      expect(await store.deactivate({ connId: 'c-2' })).toBe(true);
      expect(await store.getActiveBySource(source)).toBeNull();
    });
  }
);
