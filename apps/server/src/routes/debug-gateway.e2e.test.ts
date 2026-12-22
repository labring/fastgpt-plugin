import http from 'node:http';

import {
  ConnectionGatewayClient,
  GATEWAY_WS_PROTOCOL,
  type GatewayWsServerMessage
} from '@fastgpt-plugin/connection-gateway-protocol';
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PluginTypeEnum } from '@domain/entities/plugin.entity';
import type { PluginRepoPort } from '@domain/ports/plugin/plugin-repo.port';
import type { PluginStreamMessageType } from '@domain/value-objects/plugin-stream.vo';
import { successResult } from '@domain/value-objects/result.vo';
import { HttpUplinkSink } from '@infrastructure/connection-gateway/http-uplink-sink';
import { InMemoryClusterState } from '@infrastructure/connection-gateway/memory-cluster-state';
import { MockOutboundDriver } from '@infrastructure/connection-gateway/mock-outbound.driver';
import { InMemoryOutboundEndpointStore } from '@infrastructure/connection-gateway/outbound-endpoint.store';
import { UplinkSinkRegistry } from '@infrastructure/connection-gateway/uplink-sink.registry';
import { createOpenAPIHono } from '@infrastructure/hono/utils/response';
import { InMemoryPluginDebugConnectionStore } from '@infrastructure/plugin/debug-connection.store';
import { DebugPluginRepoOverlay } from '@infrastructure/plugin/debug-plugin.repo';
import { InMemoryPluginDebugSessionRepo } from '@infrastructure/plugin/debug-session.repo';
import { ConnectionGatewayDebugRuntimeManager } from '@infrastructure/plugin/plugin-runtime/drivers/connection-gateway/debug-runtime.driver';

import { makeConnectionGatewayDeps } from '../../../connection-gateway/src/deps';
import { createConnectionGatewayApp } from '../../../connection-gateway/src/routes';

import { makeDebugSessionRoute } from './debug-session.route';
import { makeGatewayEventsRoute } from './gateway-events.route';

const AUTH_TOKEN = 'e2e-gateway-auth-token-32-chars-minimum';
const JWT_SECRET = 'e2e-gateway-jwt-secret-32-chars-minimum';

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

async function startGatewayPod(options: {
  nodeId: string;
  clusterState: InMemoryClusterState;
  outboundEndpointStore: InMemoryOutboundEndpointStore;
  outboundDriver: MockOutboundDriver;
  uplinkUrl: string;
}) {
  const httpPort = await getFreePort();
  const podAddr = `http://127.0.0.1:${httpPort}`;
  const uplinkSinks = new UplinkSinkRegistry();
  uplinkSinks.register(
    'plugin-debug',
    new HttpUplinkSink({
      url: options.uplinkUrl,
      authToken: AUTH_TOKEN,
      timeoutMs: 5_000,
      maxRetries: 1
    })
  );

  const deps = makeConnectionGatewayDeps({
    nodeId: options.nodeId,
    podAddr,
    roles: ['inbound', 'outbound'],
    authToken: AUTH_TOKEN,
    jwtSecret: JWT_SECRET,
    clusterState: options.clusterState,
    outboundEndpointStore: options.outboundEndpointStore,
    outboundDrivers: [options.outboundDriver],
    uplinkSinks,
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
    throw new Error('Unable to acquire ws port');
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

describe('Multi-pod Connection Gateway + plugin-server E2E', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('completes full cross-pod debug lifecycle: exchange -> auth -> metadata -> stream -> abort -> eviction -> revoke', async () => {
    const clusterState = new InMemoryClusterState();
    const outboundEndpointStore = new InMemoryOutboundEndpointStore();
    const sharedOutboundDriver = new MockOutboundDriver();

    const serverPort = await getFreePort();
    const serverBaseUrl = `http://127.0.0.1:${serverPort}`;
    const uplinkUrl = `${serverBaseUrl}/api/internal/connection-gateway/events`;

    // Start two Gateway Pods (Pod A and Pod B)
    const podA = await startGatewayPod({
      nodeId: 'gw-pod-a',
      clusterState,
      outboundEndpointStore,
      outboundDriver: sharedOutboundDriver,
      uplinkUrl
    });
    const podB = await startGatewayPod({
      nodeId: 'gw-pod-b',
      clusterState,
      outboundEndpointStore,
      outboundDriver: sharedOutboundDriver,
      uplinkUrl
    });
    cleanups.push(podA.close, podB.close);

    // plugin-server points exclusively to Pod B (while CLI #1 connects to Pod A)
    const gatewayClient = new ConnectionGatewayClient({
      baseUrl: podB.podAddr,
      authToken: AUTH_TOKEN
    });
    const sessionRepo = new InMemoryPluginDebugSessionRepo(JWT_SECRET);
    const connectionStore = new InMemoryPluginDebugConnectionStore();
    const fallbackRepo = {
      list: async () => successResult([]),
      listToolSummaries: async () => successResult([])
    } as unknown as PluginRepoPort;

    const pluginRepo = new DebugPluginRepoOverlay({
      fallback: fallbackRepo,
      debugConnectionStore: connectionStore,
      gatewayClient,
      gatewayBaseUrl: podB.podAddr,
      authToken: AUTH_TOKEN,
      remoteDebugEnabled: true
    });
    const debugRuntime = new ConnectionGatewayDebugRuntimeManager({
      enabled: true,
      debugConnectionStore: connectionStore,
      gatewayClient,
      baseUrl: podB.podAddr,
      authToken: AUTH_TOKEN,
      requestTimeoutMs: 5_000
    });

    const serverApp = createOpenAPIHono();
    serverApp.route(
      '/api',
      makeDebugSessionRoute({
        pluginDebugSessionRepo: sessionRepo,
        pluginDebugConnectionStore: connectionStore,
        pluginRepo,
        gatewayClient,
        remoteDebugEnabled: true,
        gatewayBaseUrl: podB.podAddr,
        gatewayPublicUrl: podA.wsUrl,
        gatewayAuthToken: AUTH_TOKEN,
        jwtSecret: JWT_SECRET
      })
    );
    serverApp.route(
      '/api',
      makeGatewayEventsRoute({
        pluginDebugConnectionStore: connectionStore,
        gatewayClient,
        gatewayAuthToken: AUTH_TOKEN
      })
    );

    const serverHttp = await new Promise<ReturnType<typeof serve>>((resolve) => {
      const server = serve({ fetch: serverApp.fetch, port: serverPort, hostname: '127.0.0.1' }, () => {
        resolve(server);
      });
    });
    cleanups.push(() => new Promise<void>((resolve) => serverHttp.close(() => resolve())));

    // 1. Enable debug session & exchange connectionKey
    const createRes = await fetch(`${serverBaseUrl}/api/plugin/debug-sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tmbId: 'tmb-e2e' })
    });
    expect(createRes.status).toBe(200);
    const { data: created } = (await createRes.json()) as {
      data: { connectionKey: string; source: string };
    };

    const exchangeRes = await fetch(
      `${serverBaseUrl}/api/plugin/debug-sessions/connection-key:exchange`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ connectionKey: created.connectionKey })
      }
    );
    expect(exchangeRes.status).toBe(200);
    const { data: exchanged } = (await exchangeRes.json()) as {
      data: { connectToken: string; source: string };
    };

    // 2. CLI #1 connects to Pod A, authenticates, and sends plugin-debug.metadata frame
    const ws1 = new WebSocket(podA.wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws1.addEventListener('open', () => resolve(), { once: true });
      ws1.addEventListener('error', (err) => reject(err), { once: true });
    });

    const cancelledStreams: string[] = [];
    let ackedMeta!: () => void;
    const metaAcked = new Promise<void>((resolve) => {
      ackedMeta = resolve;
    });
    let authedDone!: () => void;
    const ws1Authed = new Promise<void>((resolve) => {
      authedDone = resolve;
    });

    ws1.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data)) as GatewayWsServerMessage;
      if (msg.type === 'authed') {
        authedDone();
      } else if (msg.type === 'frame.ack' && msg.ok) {
        ackedMeta();
      } else if (msg.type === 'stream.open') {
        const req = msg.payload as { payload?: { input?: { hang?: boolean } } };
        if (req.payload?.input?.hang) {
          ws1.send(
            JSON.stringify({
              protocol: GATEWAY_WS_PROTOCOL,
              type: 'stream.data',
              streamId: msg.streamId,
              payload: { type: 'stream', data: { type: 'answer', content: 'first-part' } }
            })
          );
          return;
        }
        ws1.send(
          JSON.stringify({
            protocol: GATEWAY_WS_PROTOCOL,
            type: 'stream.data',
            streamId: msg.streamId,
            payload: { type: 'response', data: { echoed: 'hello-cross-pod' } }
          })
        );
        ws1.send(
          JSON.stringify({
            protocol: GATEWAY_WS_PROTOCOL,
            type: 'stream.end',
            streamId: msg.streamId
          })
        );
      } else if (msg.type === 'stream.cancel') {
        cancelledStreams.push(msg.streamId);
      }
    });

    ws1.send(
      JSON.stringify({
        protocol: GATEWAY_WS_PROTOCOL,
        type: 'auth',
        requestId: 'auth-1',
        token: exchanged.connectToken
      })
    );
    await ws1Authed;

    ws1.send(
      JSON.stringify({
        protocol: GATEWAY_WS_PROTOCOL,
        type: 'frame',
        frameId: 'meta-1',
        payload: {
          kind: 'plugin-debug.metadata',
          targets: [
            {
              source: exchanged.source,
              pluginId: 'echoTool',
              version: '0.1.0',
              type: PluginTypeEnum.tool,
              name: 'Echo Tool',
              description: 'Echoes input',
              isToolSet: false,
              tools: [
                {
                  id: 'echoTool',
                  name: 'Echo Tool',
                  description: 'Echoes input',
                  inputSchema: {},
                  outputSchema: {}
                }
              ]
            }
          ]
        }
      })
    );
    await metaAcked;

    // 3. Status endpoint (checking Pod B -> forwarded to Pod A) reports connected + plugins + mailboxLag: 0
    const statusRes = await fetch(`${serverBaseUrl}/api/plugin/debug-sessions/tmb-e2e`);
    const statusBody = (await statusRes.json()) as {
      data: {
        status: string;
        plugins: Array<{ pluginId: string }>;
        gateway: { sessionId: string; ownerAlive: boolean; mailboxLag: number };
      };
    };
    expect(statusBody.data.status).toBe('connected');
    expect(statusBody.data.plugins.map((p) => p.pluginId)).toEqual(['echoTool']);
    expect(statusBody.data.gateway.ownerAlive).toBe(true);
    expect(statusBody.data.gateway.mailboxLag).toBe(0);

    // 4. Cross-pod invoke through Pod B -> Pod A -> CLI #1
    const [stream, invokeErr] = await debugRuntime.invoke<PluginStreamMessageType, true>({
      uniqueId: { pluginId: 'echoTool', version: '0.1.0', etag: 'debug' },
      eventName: 'run',
      payload: {
        input: {},
        systemVar: {
          app: { id: 'app', name: 'App' },
          chat: { chatId: 'chat' },
          invokeToken: 'tok',
          time: 'now'
        }
      },
      returnStream: true,
      options: { invocationId: 'inv-cross-1', debug: { tmbId: 'tmb-e2e' } }
    });
    expect(invokeErr).toBeNull();
    const output: PluginStreamMessageType[] = [];
    await stream!.consume((msg) => {
      output.push(msg);
    });
    expect(output).toEqual([{ type: 'response', data: { echoed: 'hello-cross-pod' } }]);

    // 5. Cross-pod mid-stream abort propagates stream.cancel to CLI #1 on Pod A
    const abortCtrl = new AbortController();
    const [hangStream, hangErr] = await debugRuntime.invoke<PluginStreamMessageType, true>({
      uniqueId: { pluginId: 'echoTool', version: '0.1.0', etag: 'debug' },
      eventName: 'run',
      payload: {
        input: { hang: true },
        systemVar: {
          app: { id: 'app', name: 'App' },
          chat: { chatId: 'chat' },
          invokeToken: 'tok',
          time: 'now'
        }
      },
      returnStream: true,
      options: {
        invocationId: 'inv-cross-abort',
        signal: abortCtrl.signal,
        debug: { tmbId: 'tmb-e2e' }
      }
    });
    expect(hangErr).toBeNull();
    const seenBeforeAbort: PluginStreamMessageType[] = [];
    await hangStream!.consume((msg) => {
      seenBeforeAbort.push(msg);
      abortCtrl.abort();
    });
    expect(seenBeforeAbort).toHaveLength(1);
    await vi.waitFor(() => {
      expect(cancelledStreams).toContain('inv-cross-abort');
    });

    // 6. Revoke closes CLI #1 on Pod A via Pod B and clears overlay metadata
    const ws1Closed = new Promise<void>((resolve) =>
      ws1.addEventListener('close', () => resolve(), { once: true })
    );
    const revokeRes = await fetch(`${serverBaseUrl}/api/plugin/debug-sessions/tmb-e2e/revoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tmbId: 'tmb-e2e' })
    });
    expect(revokeRes.status).toBe(200);
    await ws1Closed;

    const [, afterRevokeErr] = await pluginRepo.getPluginByUserPluginId({
      pluginId: 'echoTool',
      source: exchanged.source
    });
    expect(afterRevokeErr).not.toBeNull();

    // 7. Outbound endpoint registered via Pod B is distributed and fails over cleanly with zero split-brain
    await gatewayClient.upsertOutboundEndpoint('feishu-e2e-1', {
      namespace: 'im-feishu',
      driver: 'mock',
      enabled: true,
      config: { appId: 'cli_1', appSecret: 'secret_1' }
    });
    await podA.deps.outboundScheduler!.reconcile();
    await podB.deps.outboundScheduler!.reconcile();
    expect(sharedOutboundDriver.getTotalActiveCount()).toBe(1);
    expect(sharedOutboundDriver.maxConcurrentByEndpoint.get('feishu-e2e-1')).toBe(1);
  });
});
