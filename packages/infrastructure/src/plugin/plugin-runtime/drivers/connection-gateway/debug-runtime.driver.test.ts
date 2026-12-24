import '@infrastructure/errors/error.registry';

import { ConnectionGatewayClient } from '@fastgpt-plugin/connection-gateway-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PluginStreamMessageType } from '@domain/value-objects/plugin-stream.vo';
import { InMemoryPluginDebugConnectionStore } from '@infrastructure/plugin/debug-connection.store';

import { ConnectionGatewayDebugRuntimeManager } from './debug-runtime.driver';

async function makeActiveStore(source = 'debug:tmbId:tmb-1', connId = 'conn-a') {
  const store = new InMemoryPluginDebugConnectionStore();
  await store.registerPending({ connId, tmbId: 'tmb-1', source, ttlMs: 60_000 });
  await store.activate({ connId });
  return store;
}

describe('ConnectionGatewayDebugRuntimeManager', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('invokes a debug connection through generic gateway streams', async () => {
    const store = await makeActiveStore('debug:tmbId:tmb-1', 'conn-a');
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(makeConnectionStatus('conn-a')))
      .mockResolvedValueOnce(
        ndjsonResponse([
          {
            type: 'data',
            streamId: 'invoke-a',
            payload: { type: 'response', data: { time: 'now' } }
          },
          {
            type: 'end',
            streamId: 'invoke-a'
          }
        ])
      );

    const manager = new ConnectionGatewayDebugRuntimeManager({
      enabled: true,
      debugConnectionStore: store,
      gatewayClient: new ConnectionGatewayClient({
        baseUrl: 'http://gateway.local',
        authToken: 'token'
      }),
      requestTimeoutMs: 1_000,
      sourceForUser: ({ userId }) => `debug:user:${userId}`
    });

    const [stream, err] = await manager.invoke<PluginStreamMessageType, true>({
      uniqueId: {
        pluginId: 'getTime',
        version: '1.0.0',
        etag: 'debug'
      },
      eventName: 'run',
      payload: {
        input: {},
        systemVar: {
          app: { id: 'app', name: 'app' },
          chat: { chatId: 'chat' },
          invokeToken: 'token',
          time: 'now'
        }
      },
      returnStream: true,
      options: {
        invocationId: 'invoke-a',
        debug: {
          tmbId: 'tmb-1'
        }
      }
    });

    expect(err).toBeNull();
    expect(fetch).toHaveBeenNthCalledWith(
      1,
      'http://gateway.local/internal/connections/conn-a',
      expect.any(Object)
    );
    expect(JSON.parse(vi.mocked(fetch).mock.calls[1]?.[1]?.body as string)).toMatchObject({
      streamId: 'invoke-a',
      cancelReason: 'client_aborted',
      payload: {
        kind: 'plugin-debug.run',
        eventName: 'run',
        payload: {
          pluginId: 'getTime',
          source: 'debug:tmbId:tmb-1'
        }
      }
    });

    const messages: PluginStreamMessageType[] = [];
    await stream?.consume((message) => {
      messages.push(message);
    });
    expect(messages).toEqual([{ type: 'response', data: { time: 'now' } }]);
  });

  it('fails closed when connection is not active in store or disconnected on gateway', async () => {
    const store = await makeActiveStore('debug:tmbId:tmb-1', 'conn-dead');
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('not found', { status: 404 }));

    const manager = new ConnectionGatewayDebugRuntimeManager({
      enabled: true,
      debugConnectionStore: store,
      gatewayClient: new ConnectionGatewayClient({
        baseUrl: 'http://gateway.local',
        authToken: 'token'
      }),
      requestTimeoutMs: 1_000
    });

    const [, err] = await manager.invoke<PluginStreamMessageType, true>({
      uniqueId: {
        pluginId: 'getTime',
        version: '1.0.0',
        etag: 'debug'
      },
      eventName: 'run',
      payload: {},
      returnStream: true,
      options: {
        debug: {
          source: 'debug:tmbId:tmb-1'
        }
      }
    });

    expect(err).toMatchObject({
      code: 'plugin.invoke.failed'
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('fails closed without gateway lookup when remote debug is disabled', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const manager = new ConnectionGatewayDebugRuntimeManager({
      enabled: false,
      debugConnectionStore: new InMemoryPluginDebugConnectionStore(),
      requestTimeoutMs: 1_000
    });

    const [, err] = await manager.invoke<PluginStreamMessageType, true>({
      uniqueId: {
        pluginId: 'getTime',
        version: '1.0.0',
        etag: 'debug'
      },
      eventName: 'run',
      payload: {},
      returnStream: true,
      options: {
        debug: {
          source: 'debug:tmbId:tmb-1'
        }
      }
    });

    expect(err).toMatchObject({
      code: 'plugin.remote_debug_disabled'
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('aborts the gateway stream fetch when options.signal aborts', async () => {
    let streamFetchSignal: AbortSignal | undefined;
    const controller = new AbortController();
    const store = await makeActiveStore('debug:tmbId:tmb-1', 'conn-abort');

    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(makeConnectionStatus('conn-abort')))
      .mockImplementationOnce(async (_url, init) => {
        streamFetchSignal = init?.signal ?? undefined;
        return new Response(
          new ReadableStream<Uint8Array>({
            start() {}
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/x-ndjson' }
          }
        );
      });

    const manager = new ConnectionGatewayDebugRuntimeManager({
      enabled: true,
      debugConnectionStore: store,
      gatewayClient: new ConnectionGatewayClient({
        baseUrl: 'http://gateway.local',
        authToken: 'token'
      }),
      requestTimeoutMs: 5_000
    });

    const [stream, err] = await manager.invoke<PluginStreamMessageType, true>({
      uniqueId: {
        pluginId: 'getTime',
        version: '1.0.0',
        etag: 'debug'
      },
      eventName: 'run',
      payload: {},
      returnStream: true,
      options: {
        invocationId: 'invoke-abort',
        signal: controller.signal,
        debug: {
          tmbId: 'tmb-1'
        }
      }
    });

    expect(err).toBeNull();
    await vi.waitFor(() => {
      expect(streamFetchSignal).toBeDefined();
    });
    expect(streamFetchSignal?.aborted).toBe(false);

    controller.abort();

    expect(streamFetchSignal?.aborted).toBe(true);
    const messages: PluginStreamMessageType[] = [];
    await stream!.consume((msg) => {
      messages.push(msg);
    });
    expect(messages).toEqual([]);
  });

  it('does not abort the gateway fetch signal on normal stream end', async () => {
    let streamFetchSignal: AbortSignal | undefined;
    const store = await makeActiveStore('debug:tmbId:tmb-1', 'conn-normal');

    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(makeConnectionStatus('conn-normal')))
      .mockImplementationOnce(async (_url, init) => {
        streamFetchSignal = init?.signal ?? undefined;
        return ndjsonResponse([
          {
            type: 'data',
            streamId: 'invoke-normal',
            payload: { type: 'response', data: { ok: true } }
          },
          {
            type: 'end',
            streamId: 'invoke-normal'
          }
        ]);
      });

    const manager = new ConnectionGatewayDebugRuntimeManager({
      enabled: true,
      debugConnectionStore: store,
      gatewayClient: new ConnectionGatewayClient({
        baseUrl: 'http://gateway.local',
        authToken: 'token'
      }),
      requestTimeoutMs: 5_000
    });

    const [stream, err] = await manager.invoke<PluginStreamMessageType, true>({
      uniqueId: {
        pluginId: 'getTime',
        version: '1.0.0',
        etag: 'debug'
      },
      eventName: 'run',
      payload: {},
      returnStream: true,
      options: {
        invocationId: 'invoke-normal',
        debug: {
          tmbId: 'tmb-1'
        }
      }
    });

    expect(err).toBeNull();
    const messages: PluginStreamMessageType[] = [];
    await stream!.consume((msg) => {
      messages.push(msg);
    });
    expect(messages).toHaveLength(1);
    expect(streamFetchSignal?.aborted).toBe(false);
  });
});

function makeConnectionStatus(connId: string) {
  return {
    data: {
      connId,
      namespace: 'plugin-debug',
      nodeId: 'node-a',
      podAddr: 'http://100.64.0.1:3010',
      connected: true,
      connectedAt: 1000,
      lastSeenAt: 2000,
      expiresAt: 17000
    }
  };
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      'Content-Type': 'application/json'
    }
  });
}

function ndjsonResponse(payloads: unknown[]): Response {
  return new Response(payloads.map((payload) => JSON.stringify(payload)).join('\n'), {
    status: 200,
    headers: {
      'Content-Type': 'application/x-ndjson'
    }
  });
}
