import {
  GATEWAY_WS_PROTOCOL,
  GatewayProtocolErrorCode,
  GatewayWsCloseCode,
  type GatewayWsServerMessage
} from '@fastgpt-plugin/connection-gateway-protocol';
import { createToolHandler, defineTool } from '@fastgpt-plugin/sdk-factory';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { StreamData } from '@domain/value-objects/stream.vo';
import { PluginChannelClientMethod } from '@infrastructure/plugin/plugin-runtime/ports/channel';

import { connectDebugGateway, type DebugGatewayTarget } from './gateway';
import { RemoteDebugInvokeBridge } from './remote-invoke';
import { createLocalDebugRuntime, setCurrentLocalDebugRuntime } from './runtime';

describe('connectDebugGateway (gw.ws.v2)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('authenticates with token and sends plugin-debug.metadata as a regular uplink frame', async () => {
    const socket = new FakeWebSocket();
    vi.stubGlobal('WebSocket', makeWebSocketConstructor(socket));

    const clientPromise = connectDebugGateway({
      targets: [makeTarget()],
      options: makeOptions()
    });

    socket.open();
    await vi.waitFor(() => {
      expect(socket.sent).toHaveLength(1);
    });
    const auth = socket.sent[0] as Record<string, unknown>;
    expect(auth).toMatchObject({
      protocol: GATEWAY_WS_PROTOCOL,
      type: 'auth',
      token: 'scoped-token'
    });
    expect(auth).not.toHaveProperty('metadata');

    socket.receive({
      protocol: GATEWAY_WS_PROTOCOL,
      type: 'authed',
      requestId: auth.requestId as string,
      connId: 'conn-a',
      namespace: 'plugin-debug',
      nodeId: 'node-a',
      heartbeatIntervalMs: 5_000
    });
    await vi.waitFor(() => {
      expect(socket.sent).toHaveLength(2);
    });
    socket.receive({
      protocol: GATEWAY_WS_PROTOCOL,
      type: 'frame.ack',
      frameId: (socket.sent[1] as { frameId: string }).frameId,
      ok: true
    });
    const client = await clientPromise;

    expect(client.session.connId).toBe('conn-a');
    expect(client.session.id).toBe('conn-a');

    // Second message is the opaque business frame syncing plugin-debug.metadata
    expect(socket.sent[1]).toMatchObject({
      protocol: GATEWAY_WS_PROTOCOL,
      type: 'frame',
      payload: {
        kind: 'plugin-debug.metadata',
        targets: [
          expect.objectContaining({
            source: 'debug:tmbId:tmb-1',
            pluginId: 'getTime'
          })
        ]
      }
    });

    // Hot-reload sends another normal frame (no gateway-specific metadata message type)
    client.updateTargets([makeTarget({ version: '0.2.0' })]);
    await vi.waitFor(() => {
      expect(socket.sent).toHaveLength(3);
    });
    expect(socket.sent[2]).toMatchObject({
      protocol: GATEWAY_WS_PROTOCOL,
      type: 'frame',
      payload: {
        kind: 'plugin-debug.metadata',
        targets: [expect.objectContaining({ version: '0.2.0' })]
      }
    });

    client.close();
    await client.closed;
    expect(socket.closed).toBe(true);
  });

  it('sends heartbeats on the interval negotiated in authed', async () => {
    vi.useFakeTimers();
    const socket = new FakeWebSocket();
    vi.stubGlobal('WebSocket', makeWebSocketConstructor(socket));

    const clientPromise = connectDebugGateway({
      targets: [makeTarget()],
      options: makeOptions()
    });

    socket.open();
    await vi.waitFor(() => {
      expect(socket.sent).toHaveLength(1);
    });
    socket.receive({
      protocol: GATEWAY_WS_PROTOCOL,
      type: 'authed',
      requestId: (socket.sent[0] as { requestId: string }).requestId,
      connId: 'conn-hb',
      namespace: 'plugin-debug',
      nodeId: 'node-a',
      heartbeatIntervalMs: 5_000
    });
    await vi.waitFor(() => {
      expect(socket.sent).toHaveLength(2);
    });
    socket.receive({
      protocol: GATEWAY_WS_PROTOCOL,
      type: 'frame.ack',
      frameId: (socket.sent[1] as { frameId: string }).frameId,
      ok: true
    });
    const client = await clientPromise;

    await vi.advanceTimersByTimeAsync(5_000);

    expect(socket.sent).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          protocol: GATEWAY_WS_PROTOCOL,
          type: 'heartbeat'
        })
      ])
    );

    client.close();
    await client.closed;
    vi.useRealTimers();
  });

  it('streams chunks live over stream.data/stream.end and propagates stream.cancel with reason', async () => {
    const socket = new FakeWebSocket();
    vi.stubGlobal('WebSocket', makeWebSocketConstructor(socket));

    const previousRuntimeMode = process.env.RUNTIME_MODE;
    const runtime = createLocalDebugRuntime();
    setCurrentLocalDebugRuntime(runtime);
    process.env.RUNTIME_MODE = 'dev';

    let receivedSignal: AbortSignal | undefined;
    let releaseSecondChunk!: () => void;
    const waitSecondChunk = new Promise<void>((resolve) => {
      releaseSecondChunk = resolve;
    });

    try {
      defineTool({
        manifest: {
          pluginId: 'streamTool',
          name: { en: 'Stream Tool', 'zh-CN': 'Stream Tool' },
          description: { en: 'Streams live chunks', 'zh-CN': 'Streams live chunks' },
          version: '0.1.0',
          versionDescription: { en: 'v1', 'zh-CN': 'v1' },
          tags: ['tools']
        },
        handler: createToolHandler({
          inputSchema: z.object({}),
          outputSchema: z.object({ done: z.boolean() }),
          handler: async (_input, ctx) => {
            receivedSignal = ctx.signal;
            ctx.streamResponse({ type: 'answer', content: 'chunk-1' });
            await new Promise<void>((resolve) => {
              if (ctx.signal?.aborted) {
                resolve();
                return;
              }
              ctx.signal?.addEventListener('abort', () => resolve(), { once: true });
              void waitSecondChunk.then(resolve);
            });
            return { done: !ctx.signal?.aborted };
          }
        })
      });
    } finally {
      setCurrentLocalDebugRuntime(undefined);
      if (previousRuntimeMode === undefined) {
        delete process.env.RUNTIME_MODE;
      } else {
        process.env.RUNTIME_MODE = previousRuntimeMode;
      }
    }

    const target: DebugGatewayTarget = {
      runtime,
      snapshot: {
        entryDir: '/tmp/streamTool',
        indexPath: '/tmp/streamTool/index.ts',
        pluginId: 'streamTool',
        version: '0.1.0',
        type: 'tool',
        name: 'Stream Tool',
        description: 'Streams live chunks',
        secretSchema: {},
        isToolSet: false,
        tools: [
          {
            id: 'streamTool',
            name: 'Stream Tool',
            description: 'Streams live chunks',
            inputSchema: {},
            outputSchema: {}
          }
        ]
      }
    };

    const clientPromise = connectDebugGateway({
      targets: [target],
      options: makeOptions()
    });
    socket.open();
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    socket.receive({
      protocol: GATEWAY_WS_PROTOCOL,
      type: 'authed',
      requestId: (socket.sent[0] as { requestId: string }).requestId,
      connId: 'conn-stream',
      namespace: 'plugin-debug',
      nodeId: 'node-a',
      heartbeatIntervalMs: 5_000
    });
    await vi.waitFor(() => expect(socket.sent).toHaveLength(2));
    socket.receive({
      protocol: GATEWAY_WS_PROTOCOL,
      type: 'frame.ack',
      frameId: (socket.sent[1] as { frameId: string }).frameId,
      ok: true
    });
    const client = await clientPromise;

    socket.receive({
      protocol: GATEWAY_WS_PROTOCOL,
      type: 'stream.open',
      streamId: 'stream-live-1',
      payload: {
        kind: 'plugin-debug.run',
        eventName: 'run',
        payload: {
          pluginId: 'streamTool',
          source: 'debug:tmbId:tmb-1',
          input: {},
          systemVar: {
            app: { id: 'app-1', name: 'App' },
            chat: { chatId: 'chat-1' },
            invokeToken: 'inv-tok',
            time: 'now'
          }
        }
      }
    });

    // First chunk arrives live BEFORE handler resolves!
    await vi.waitFor(() => {
      expect(
        socket.sent.some(
          (item) =>
            (item as { type?: string; streamId?: string }).type === 'stream.data' &&
            (item as { streamId?: string }).streamId === 'stream-live-1'
        )
      ).toBe(true);
    });

    // Cancel propagates reason to ctx.signal
    socket.receive({
      protocol: GATEWAY_WS_PROTOCOL,
      type: 'stream.cancel',
      streamId: 'stream-live-1',
      reason: 'client_aborted'
    });
    expect(receivedSignal?.aborted).toBe(true);
    expect(receivedSignal?.reason).toMatchObject({ message: 'client_aborted' });

    releaseSecondChunk();
    client.close();
    await client.closed;
    expect(StreamData).toBeDefined();
    expect(PluginChannelClientMethod).toBeDefined();
    expect(RemoteDebugInvokeBridge).toBeDefined();
  });

  it('stops reconnecting when evicted by a replacement connection close code', async () => {
    const socket = new FakeWebSocket();
    vi.stubGlobal('WebSocket', makeWebSocketConstructor(socket));

    const clientPromise = connectDebugGateway({
      targets: [makeTarget()],
      options: {
        ...makeOptions(),
        reconnect: true,
        reconnectIntervalMs: 100
      }
    });

    socket.open();
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    socket.receive({
      protocol: GATEWAY_WS_PROTOCOL,
      type: 'authed',
      requestId: (socket.sent[0] as { requestId: string }).requestId,
      connId: 'conn-evict',
      namespace: 'plugin-debug',
      nodeId: 'node-a',
      heartbeatIntervalMs: 5_000
    });
    await vi.waitFor(() => expect(socket.sent).toHaveLength(2));
    socket.receive({
      protocol: GATEWAY_WS_PROTOCOL,
      type: 'frame.ack',
      frameId: (socket.sent[1] as { frameId: string }).frameId,
      ok: true
    });

    const client = await clientPromise;
    socket.closeWith(GatewayWsCloseCode.replacedByNewConnection, 'replaced_by_new_connection');

    await expect(client.closed).rejects.toMatchObject({
      code: GatewayProtocolErrorCode.connectionAlreadyExists,
      message: 'Connection closed by server (code=4001, reason=replaced_by_new_connection)'
    });
  });

  it('propagates the original non-retryable error on initial connect without unhandled rejection', async () => {
    const socket = new FakeWebSocket();
    vi.stubGlobal('WebSocket', makeWebSocketConstructor(socket));

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      const clientPromise = connectDebugGateway({
        targets: [makeTarget()],
        options: {
          ...makeOptions(),
          reconnect: true,
          reconnectIntervalMs: 100
        }
      });

      socket.open();
      await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
      socket.receive({
        protocol: GATEWAY_WS_PROTOCOL,
        type: 'error',
        requestId: (socket.sent[0] as { requestId: string }).requestId,
        code: GatewayProtocolErrorCode.unsupportedProtocol,
        message: 'Upgrade to gw.ws.v2'
      });

      await expect(clientPromise).rejects.toMatchObject({
        code: GatewayProtocolErrorCode.unsupportedProtocol,
        message: 'Upgrade to gw.ws.v2'
      });

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('rejects cleanly without hanging or unhandledRejection when WS closes before authed completes', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      // Case 1: Transient close code 1006 before authed -> rejects promptly instead of hanging
      const socket1006 = new FakeWebSocket();
      vi.stubGlobal('WebSocket', makeWebSocketConstructor(socket1006));
      const p1006 = connectDebugGateway({
        targets: [makeTarget()],
        options: { ...makeOptions(), reconnect: false }
      });
      socket1006.open();
      await vi.waitFor(() => {
        expect(socket1006.sent).toHaveLength(1);
      });
      socket1006.closeWith(1006);
      await expect(p1006).rejects.toThrow(/code=1006/);

      // Case 2: Non-retryable close code 4002 before authed -> rejects with code without unhandledRejection
      const socket4002 = new FakeWebSocket();
      vi.stubGlobal('WebSocket', makeWebSocketConstructor(socket4002));
      const p4002 = connectDebugGateway({
        targets: [makeTarget()],
        options: { ...makeOptions(), reconnect: false }
      });
      socket4002.open();
      await vi.waitFor(() => {
        expect(socket4002.sent).toHaveLength(1);
      });
      socket4002.closeWith(GatewayWsCloseCode.revoked, 'session_revoked');
      await expect(p4002).rejects.toMatchObject({
        code: GatewayProtocolErrorCode.connectionAlreadyExists,
        message: 'Connection closed by server (code=4002, reason=session_revoked)'
      });

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('rejects initial connect on metadata frame.ack failure, malformed WS frame, or post-authed/pre-ack close without unhandledRejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      // 1. Initial metadata frame.ack { ok: false } rejects instead of silently reporting ready
      const sockAckFail = new FakeWebSocket();
      vi.stubGlobal('WebSocket', makeWebSocketConstructor(sockAckFail));
      const pAckFail = connectDebugGateway({
        targets: [makeTarget()],
        options: { ...makeOptions(), reconnect: false }
      });
      sockAckFail.open();
      await vi.waitFor(() => expect(sockAckFail.sent).toHaveLength(1));
      sockAckFail.receive({
        protocol: GATEWAY_WS_PROTOCOL,
        type: 'authed',
        requestId: (sockAckFail.sent[0] as { requestId: string }).requestId,
        connId: 'conn-ack-fail',
        namespace: 'plugin-debug',
        nodeId: 'node-a',
        heartbeatIntervalMs: 5_000
      });
      await vi.waitFor(() => expect(sockAckFail.sent).toHaveLength(2));
      sockAckFail.receive({
        protocol: GATEWAY_WS_PROTOCOL,
        type: 'frame.ack',
        frameId: (sockAckFail.sent[1] as { frameId: string }).frameId,
        ok: false,
        message: 'upstream rejected metadata'
      });
      await expect(pAckFail).rejects.toThrow(/upstream rejected metadata/);
      expect(sockAckFail.closed).toBe(true);

      // 2. Malformed WS server message during handshake rejects safely and closes socket
      const sockBadMsg = new FakeWebSocket();
      vi.stubGlobal('WebSocket', makeWebSocketConstructor(sockBadMsg));
      const pBadMsg = connectDebugGateway({
        targets: [makeTarget()],
        options: { ...makeOptions(), reconnect: false }
      });
      sockBadMsg.open();
      await vi.waitFor(() => expect(sockBadMsg.sent).toHaveLength(1));
      sockBadMsg.receiveRaw('{malformed-json');
      await expect(pBadMsg).rejects.toThrow(/下行消息格式非法/);
      expect(sockBadMsg.closed).toBe(true);

      // 3. Non-retryable close (4002) after authed but before initial frame.ack -> no unhandledRejection
      const sockMidInitClose = new FakeWebSocket();
      vi.stubGlobal('WebSocket', makeWebSocketConstructor(sockMidInitClose));
      const pMidInit = connectDebugGateway({
        targets: [makeTarget()],
        options: { ...makeOptions(), reconnect: false }
      });
      sockMidInitClose.open();
      await vi.waitFor(() => expect(sockMidInitClose.sent).toHaveLength(1));
      sockMidInitClose.receive({
        protocol: GATEWAY_WS_PROTOCOL,
        type: 'authed',
        requestId: (sockMidInitClose.sent[0] as { requestId: string }).requestId,
        connId: 'conn-mid-close',
        namespace: 'plugin-debug',
        nodeId: 'node-a',
        heartbeatIntervalMs: 5_000
      });
      await vi.waitFor(() => expect(sockMidInitClose.sent).toHaveLength(2));
      sockMidInitClose.closeWith(GatewayWsCloseCode.revoked);
      await expect(pMidInit).rejects.toMatchObject({
        code: GatewayProtocolErrorCode.connectionAlreadyExists
      });

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

class FakeWebSocket {
  static OPEN = 1;
  readyState = 0;
  closed = false;
  sent: unknown[] = [];
  private listeners = new Map<string, Array<(event: unknown) => void>>();

  addEventListener(type: string, cb: (event: unknown) => void, options?: { once?: boolean }) {
    const wrapped = options?.once
      ? (event: unknown) => {
          this.removeEventListener(type, wrapped);
          cb(event);
        }
      : cb;
    const list = this.listeners.get(type) ?? [];
    list.push(wrapped);
    this.listeners.set(type, list);
  }

  removeEventListener(type: string, cb: (event: unknown) => void) {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(
      type,
      list.filter((item) => item !== cb)
    );
  }

  open() {
    this.readyState = 1;
    this.emit('open', {});
  }

  send(data: string) {
    this.sent.push(JSON.parse(data));
  }

  receive(message: GatewayWsServerMessage) {
    this.emit('message', { data: JSON.stringify(message) });
  }

  receiveRaw(raw: string) {
    this.emit('message', { data: raw });
  }

  close() {
    this.closeWith(1000);
  }

  closeWith(code: number, reason = '') {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit('close', { code, reason });
  }

  private emit(type: string, event: unknown) {
    for (const cb of [...(this.listeners.get(type) ?? [])]) {
      cb(event);
    }
  }
}

function makeWebSocketConstructor(socket: FakeWebSocket) {
  return class {
    static OPEN = 1;
    constructor() {
      return socket as unknown as WebSocket;
    }
  };
}

function makeOptions() {
  return {
    gatewayUrl: 'ws://localhost:3011/connection-gateway/v1',
    connectToken: 'scoped-token',
    userId: 'tmb-1',
    source: 'debug:tmbId:tmb-1',
    fastgptBaseUrl: 'http://localhost:3000',
    tokenTtlMs: 300_000
  };
}

function makeTarget(overrides: { version?: string } = {}): DebugGatewayTarget {
  const previousRuntimeMode = process.env.RUNTIME_MODE;
  const runtime = createLocalDebugRuntime();
  setCurrentLocalDebugRuntime(runtime);
  process.env.RUNTIME_MODE = 'dev';
  try {
    defineTool({
      manifest: {
        pluginId: 'getTime',
        name: { en: 'Get Time', 'zh-CN': 'Get Time' },
        description: { en: 'Get time', 'zh-CN': 'Get time' },
        version: overrides.version ?? '0.1.0',
        versionDescription: { en: 'v1', 'zh-CN': 'v1' },
        tags: ['tools']
      },
      handler: createToolHandler({
        inputSchema: z.object({ query: z.string().describe('Query').optional() }),
        outputSchema: z.object({ now: z.string() }),
        handler: async () => ({ now: '2026-12-22T00:00:00Z' })
      })
    });
  } finally {
    setCurrentLocalDebugRuntime(undefined);
    if (previousRuntimeMode === undefined) {
      delete process.env.RUNTIME_MODE;
    } else {
      process.env.RUNTIME_MODE = previousRuntimeMode;
    }
  }
  return {
    runtime,
    snapshot: {
      entryDir: '/tmp/getTime',
      indexPath: '/tmp/getTime/index.ts',
      pluginId: 'getTime',
      version: overrides.version ?? '0.1.0',
      type: 'tool',
      name: 'Get Time',
      description: 'Get time',
      secretSchema: {},
      isToolSet: false,
      tools: [
        {
          id: 'getTime',
          name: 'Get Time',
          description: 'Get time',
          inputSchema: {
            type: 'object',
            properties: { query: { type: 'string', description: 'Query' } }
          },
          outputSchema: { type: 'object' }
        }
      ]
    }
  };
}
