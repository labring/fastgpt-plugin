import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import http from 'node:http';

import {
  ConnectionGatewayClient,
  GATEWAY_WS_PROTOCOL,
  type GatewayResourceLimits,
  GatewayWsCloseCode,
  HmacGatewayConnectToken
} from '@fastgpt-plugin/connection-gateway-protocol';
import { serve } from '@hono/node-server';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket as WsClient } from 'ws';

import { InMemoryClusterState } from '@infrastructure/connection-gateway/memory-cluster-state';
import { MockOutboundDriver } from '@infrastructure/connection-gateway/mock-outbound.driver';
import type { OutboundDriver } from '@infrastructure/connection-gateway/outbound-driver.port';
import { RedisOutboundEndpointStore } from '@infrastructure/connection-gateway/outbound-endpoint.store';
import {
  createGatewayRedisClient,
  RedisClusterState
} from '@infrastructure/connection-gateway/redis-cluster-state';
import { RedisPluginDebugConnectionStore } from '@infrastructure/plugin/debug-connection.store';
import { FASTGPT_REDIS_PREFIX, RedisClient } from '@infrastructure/redis/redis-client';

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
  outboundDrivers?: OutboundDriver[];
  leaseTtlMs?: number;
  outboundReconcileIntervalMs?: number;
  limits?: Partial<GatewayResourceLimits>;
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
    ...(options.outboundDrivers ? { outboundDrivers: options.outboundDrivers } : {}),
    ...(options.leaseTtlMs ? { leaseTtlMs: options.leaseTtlMs } : {}),
    ...(options.limits ? { limits: options.limits } : {}),
    wsPath: '/connection-gateway/v1',
    outboundReconcileIntervalMs: options.outboundReconcileIntervalMs ?? 60_000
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

      // Newer registerPending atomically invalidates prior pending for the same source
      await store.registerPending({
        connId: 'c-p1',
        tmbId: 't1',
        source,
        keyId: 'k1',
        ttlMs: 60_000
      });
      await store.registerPending({
        connId: 'c-p2',
        tmbId: 't1',
        source,
        keyId: 'k1',
        ttlMs: 60_000
      });
      expect(await store.getPending('c-p1')).toBeNull();
      expect(await store.activate({ connId: 'c-p1' })).toBeNull();
      expect((await store.getPending('c-p2'))?.keyId).toBe('k1');

      // clearBySource atomically invalidates unconsumed pending tokens as well
      await store.clearBySource(source);
      expect(await store.getPending('c-p2')).toBeNull();
      expect(await store.activate({ connId: 'c-p2' })).toBeNull();
    });

    it('invalidates prior pending keys when RedisClient uses keyPrefix (fastgpt-plugin:)', async () => {
      const prefixedClient = RedisClient.create({ redisUrl });
      const rawInspector = createGatewayRedisClient(redisUrl);
      cleanups.push(async () => {
        await prefixedClient.disconnect().catch(() => {});
        await rawInspector.quit().catch(() => {});
      });

      const store = new RedisPluginDebugConnectionStore(prefixedClient.getClient, 60_000);
      const source = `debug:tmbId:prefixed-${Date.now()}`;

      await store.registerPending({
        connId: 'pref-p1',
        tmbId: 't-pref',
        source,
        keyId: 'k1',
        ttlMs: 60_000
      });
      expect(
        await rawInspector.get(`${FASTGPT_REDIS_PREFIX}plugin-debug:conn:pending:pref-p1`)
      ).not.toBeNull();

      // Concurrent second exchange with same keyId must delete prefixed pref-p1 immediately
      await store.registerPending({
        connId: 'pref-p2',
        tmbId: 't-pref',
        source,
        keyId: 'k1',
        ttlMs: 60_000
      });
      expect(
        await rawInspector.get(`${FASTGPT_REDIS_PREFIX}plugin-debug:conn:pending:pref-p1`)
      ).toBeNull();
      expect(await store.getPending('pref-p1')).toBeNull();
      expect(await store.activate({ connId: 'pref-p1' })).toBeNull();
      expect(
        await rawInspector.get(`${FASTGPT_REDIS_PREFIX}plugin-debug:conn:pending:pref-p2`)
      ).not.toBeNull();

      // clearBySource (refresh / revoke) must delete prefixed pref-p2 immediately
      await store.clearBySource(source);
      expect(
        await rawInspector.get(`${FASTGPT_REDIS_PREFIX}plugin-debug:conn:pending:pref-p2`)
      ).toBeNull();
      expect(await store.getPending('pref-p2')).toBeNull();
      expect(await store.activate({ connId: 'pref-p2' })).toBeNull();

      // Atomic single-Lua activate + touchActive CAS renewal with keyPrefix
      await store.registerPending({
        connId: 'pref-live',
        tmbId: 't-pref',
        source,
        keyId: 'k2',
        ttlMs: 60_000
      });
      const activated = await store.activate({ connId: 'pref-live' });
      expect(activated?.active.connId).toBe('pref-live');
      expect(await store.touchActive({ connId: 'pref-live' })).toBe(true);
      expect(await store.touchActive({ connId: 'pref-other' })).toBe(false);
      // clearBySource atomically deletes active-by-source and source-by-conn
      const cleared = await store.clearBySource(source);
      expect(cleared.previousConnId).toBe('pref-live');
      expect(
        await rawInspector.get(`${FASTGPT_REDIS_PREFIX}plugin-debug:conn:source-by-conn:pref-live`)
      ).toBeNull();
    });

    it('supports cross-pod stream abort, cross-pod DELETE eviction, and slow-consumer disconnect over real Redis', async () => {
      const prefix = `gw-ops-${Date.now()}:`;
      const redisA = createGatewayRedisClient(redisUrl);
      const redisB = createGatewayRedisClient(redisUrl);
      cleanups.push(async () => {
        await redisA.quit().catch(() => {});
        await redisB.quit().catch(() => {});
      });

      const stateA = new RedisClusterState(redisA, { prefix });
      const stateB = new RedisClusterState(redisB, { prefix });
      const podA = await startGatewayPod({
        nodeId: 'redis-ops-a',
        clusterState: stateA,
        outboundEndpointStore: new RedisOutboundEndpointStore(redisA, prefix),
        limits: {
          slowConsumerBufferBytes: 1_024
        }
      });
      const podB = await startGatewayPod({
        nodeId: 'redis-ops-b',
        clusterState: stateB,
        outboundEndpointStore: new RedisOutboundEndpointStore(redisB, prefix)
      });
      cleanups.push(podA.close, podB.close);

      const signer = new HmacGatewayConnectToken(JWT_SECRET);
      const now = Date.now();
      const cancelReasons: string[] = [];

      // 1. Cross-pod stream abort: WS lives on Pod A, stream opened & aborted via Pod B
      const abortToken = signer.sign({
        connId: 'conn-abort-redis',
        namespace: 'plugin-debug',
        issuedAt: now,
        expiresAt: now + 60_000
      });
      const abortWs = await connectAndAuthWs(podA.wsUrl, abortToken, (ws, streamId) => {
        ws.send(
          JSON.stringify({
            protocol: GATEWAY_WS_PROTOCOL,
            type: 'stream.data',
            streamId,
            payload: { seq: 1 }
          })
        );
      });
      abortWs.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as { type: string; reason?: string };
        if (msg.type === 'stream.cancel') {
          cancelReasons.push(msg.reason ?? '');
        }
      });
      cleanups.push(async () => {
        abortWs.terminate();
      });

      const clientViaPodB = new ConnectionGatewayClient({
        baseUrl: podB.podAddr,
        authToken: AUTH_TOKEN
      });
      const abortController = new AbortController();
      const received: unknown[] = [];
      for await (const chunk of clientViaPodB.stream(
        'conn-abort-redis',
        {
          streamId: 's-redis-abort',
          cancelReason: 'caller_cancelled',
          payload: { work: true }
        },
        abortController.signal
      )) {
        received.push(chunk);
        abortController.abort();
        break;
      }

      expect(received).toHaveLength(1);
      await vi.waitFor(() => {
        expect(cancelReasons).toContain('caller_cancelled');
      });

      // 2. Cross-pod DELETE eviction: close conn on Pod A via Pod B
      const closedPromise = new Promise<number>((resolve) => {
        abortWs.once('close', (code) => resolve(code));
      });
      const closeRes = await clientViaPodB.close('conn-abort-redis', 'kicked_by_admin');
      expect(closeRes).toEqual({ closed: true });
      expect(await closedPromise).toBe(GatewayWsCloseCode.revoked);
      await vi.waitFor(async () => {
        expect(await stateA.getConnectionRoute('conn-abort-redis')).toBeNull();
      });

      // 3. Slow consumer eviction under real Redis (pause client socket & flood via Pod B)
      const slowToken = signer.sign({
        connId: 'conn-slow-redis',
        namespace: 'plugin-debug',
        issuedAt: now,
        expiresAt: now + 60_000
      });
      const slowWs = await connectAndAuthWs(podA.wsUrl, slowToken);
      cleanups.push(async () => {
        slowWs.terminate();
      });

      const slowCloseCode = new Promise<number>((resolve) => {
        slowWs.once('close', (code) => resolve(code));
      });
      // Pause client socket reads to induce TCP backpressure on Pod A's server socket
      (slowWs as unknown as { _socket?: { pause?: () => void } })._socket?.pause?.();

      const bigPayload = 'x'.repeat(256 * 1024);
      for (let i = 0; i < 40; i += 1) {
        const closedAlready = await Promise.race([
          slowCloseCode.then(() => true),
          Promise.resolve(false)
        ]);
        if (closedAlready) {
          break;
        }
        await clientViaPodB.send('conn-slow-redis', { payload: { i, data: bigPayload } }).catch(() => {});
      }

      // 慢消费者保护直接 ws.terminate() 立即释放拥塞缓冲与 TCP 连接（客户端观测到 1006 异常关闭，服务端记录 slowConsumer 指标并清路由）。
      (slowWs as unknown as { _socket?: { resume?: () => void } })._socket?.resume?.();
      expect(await slowCloseCode).toBe(1006);
      expect(podA.deps.metrics.snapshot().slowConsumers).toBeGreaterThanOrEqual(1);
      await vi.waitFor(async () => {
        expect(await stateA.getConnectionRoute('conn-slow-redis')).toBeNull();
      });
    });

    it('increments outbound endpoint versions atomically and fails over outbound leases across pods over real Redis', async () => {
      const prefix = `gw-out-${Date.now()}:`;
      const redisA = createGatewayRedisClient(redisUrl);
      const redisB = createGatewayRedisClient(redisUrl);
      cleanups.push(async () => {
        await redisA.quit().catch(() => {});
        await redisB.quit().catch(() => {});
      });

      const storeA = new RedisOutboundEndpointStore(redisA, prefix);
      const storeB = new RedisOutboundEndpointStore(redisB, prefix);

      // 1. Concurrent atomic Lua version increments + empty array preservation
      const concurrent = await Promise.all(
        Array.from({ length: 8 }, (_, idx) =>
          storeA.upsert('ep-concurrent', {
            namespace: 'im-feishu',
            driver: 'mock',
            enabled: true,
            config: { attempt: idx, emptyList: [] },
            meta: { tag: `v${idx}` }
          })
        )
      );
      const versions = concurrent.map((r) => r.version).sort((a, b) => a - b);
      expect(versions).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      expect((await storeB.get('ep-concurrent'))?.config).toMatchObject({ emptyList: [] });
      await storeA.remove('ep-concurrent');
      // Recreating after delete must continue monotonically at version 9 (never reset to 1)
      const recreated = await storeA.upsert('ep-concurrent', {
        namespace: 'im-feishu',
        driver: 'mock',
        enabled: true,
        config: { recreated: true }
      });
      expect(recreated.version).toBe(9);
      await storeA.remove('ep-concurrent');

      // 2. Dual-pod outbound scheduling + failover drift over real Redis
      const sharedDriver = new MockOutboundDriver();
      const stateA = new RedisClusterState(redisA, { prefix });
      const stateB = new RedisClusterState(redisB, { prefix });

      const podA = await startGatewayPod({
        nodeId: 'redis-out-a',
        clusterState: stateA,
        outboundEndpointStore: storeA,
        outboundDrivers: [sharedDriver],
        leaseTtlMs: 5_000,
        outboundReconcileIntervalMs: 60_000
      });
      const podB = await startGatewayPod({
        nodeId: 'redis-out-b',
        clusterState: stateB,
        outboundEndpointStore: storeB,
        outboundDrivers: [sharedDriver],
        leaseTtlMs: 5_000,
        outboundReconcileIntervalMs: 60_000
      });
      cleanups.push(podB.close);

      const clientA = new ConnectionGatewayClient({ baseUrl: podA.podAddr, authToken: AUTH_TOKEN });
      const endpointIds = Array.from({ length: 6 }, (_, i) => `redis-bot-${i}`);
      for (const id of endpointIds) {
        await clientA.upsertOutboundEndpoint(id, {
          namespace: 'im-feishu',
          driver: 'mock',
          enabled: true,
          config: { appId: id }
        });
      }

      await vi.waitFor(() => {
        expect(sharedDriver.getTotalActiveCount()).toBe(6);
      });
      for (const id of endpointIds) {
        expect(sharedDriver.maxConcurrentByEndpoint.get(id)).toBe(1);
      }

      // Stop Pod A -> Pod A disconnects & releases leases -> Pod B takes over all 6 with zero split-brain
      await podA.close();
      await podB.deps.outboundScheduler?.reconcile();

      await vi.waitFor(() => {
        expect(podB.deps.outboundScheduler?.getOwnedEndpointIds()).toHaveLength(6);
        expect(sharedDriver.getTotalActiveCount()).toBe(6);
      });
      for (const id of endpointIds) {
        expect(sharedDriver.maxConcurrentByEndpoint.get(id)).toBe(1);
      }
    });

    it('auto-recovers outbound endpoint via periodic reconcile after hard crash lease expiry without broadcast', async () => {
      const prefix = `gw:crash:${Date.now()}`;
      const redisB = createGatewayRedisClient(redisUrl);
      cleanups.push(async () => {
        await redisB.quit().catch(() => {});
      });

      const storeB = new RedisOutboundEndpointStore(redisB, prefix);
      const stateB = new RedisClusterState(redisB, { prefix });
      const driver = new MockOutboundDriver();

      // Seed endpoint and simulate a hard-crashed Pod A holding a short-lived Redis lease
      // (no Pub/Sub broadcast, no graceful releaseLease, Pod A node heartbeat absent/expired).
      await storeB.upsert('ep-hard-crash', {
        namespace: 'im-feishu',
        driver: 'mock',
        enabled: true,
        config: { bot: 'hard-crash' }
      });
      const acquired = await stateB.acquireLease('outbound:ep-hard-crash', 'pod-a-crashed', 300);
      expect(acquired).toBe(true);

      const podB = await startGatewayPod({
        nodeId: 'redis-out-survivor',
        clusterState: stateB,
        outboundEndpointStore: storeB,
        outboundDrivers: [driver],
        leaseTtlMs: 3_000,
        outboundReconcileIntervalMs: 80
      });
      cleanups.push(podB.close);

      // Initially Pod B cannot acquire while crashed Pod A's lease has not yet expired
      expect(podB.deps.outboundScheduler?.getOwnedEndpointIds()).toEqual([]);
      expect(driver.getTotalActiveCount()).toBe(0);

      // Without calling reconcile() or publishBroadcast(), Pod B's periodic reconcile takes over after lease TTL expires
      await vi.waitFor(
        () => {
          expect(podB.deps.outboundScheduler?.getOwnedEndpointIds()).toEqual(['ep-hard-crash']);
          expect(driver.getTotalActiveCount()).toBe(1);
        },
        { timeout: 3_000 }
      );
      expect(await stateB.getLeaseOwner('outbound:ep-hard-crash')).toBe('redis-out-survivor');
    });
  }
);
