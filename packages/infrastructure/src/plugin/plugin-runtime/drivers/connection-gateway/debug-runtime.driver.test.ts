import '@infrastructure/errors/error.registry';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PluginStreamMessageType } from '@domain/value-objects/plugin-stream.vo';

import { ConnectionGatewayDebugRuntimeManager } from './debug-runtime.driver';

describe('ConnectionGatewayDebugRuntimeManager', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('invokes a debug session through gateway response streams', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            session: {
              id: 'session-a',
              consumerType: 'plugin-debug',
              generation: 0,
              status: 'connected'
            },
            ownerAlive: true
          }
        })
      )
      .mockResolvedValueOnce(
        ndjsonResponse([
          {
            protocol: 'connection-gateway.v1',
            sessionId: 'session-a',
            generation: 0,
            requestId: 'invoke-a',
            type: 'response',
            consumerType: 'plugin-debug',
            capability: 'invoke',
            createdAt: Date.now(),
            payload: { kind: 'plugin-debug.accepted' }
          },
          {
            protocol: 'connection-gateway.v1',
            sessionId: 'session-a',
            generation: 0,
            requestId: 'invoke-a',
            type: 'stream',
            consumerType: 'plugin-debug',
            capability: 'invoke',
            createdAt: Date.now(),
            payload: {
              kind: 'plugin-debug.stream',
              event: 'chunk',
              data: { type: 'response', data: { time: 'now' } }
            }
          },
          {
            protocol: 'connection-gateway.v1',
            sessionId: 'session-a',
            generation: 0,
            requestId: 'invoke-a',
            type: 'stream',
            consumerType: 'plugin-debug',
            capability: 'invoke',
            createdAt: Date.now(),
            payload: {
              kind: 'plugin-debug.stream',
              event: 'end'
            }
          }
        ])
      );
    const manager = new ConnectionGatewayDebugRuntimeManager({
      enabled: true,
      baseUrl: 'http://gateway.local',
      authToken: 'token',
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
      'http://gateway.local/internal/sessions/by-source/debug%3AtmbId%3Atmb-1/status',
      expect.any(Object)
    );
    expect(JSON.parse(vi.mocked(fetch).mock.calls[1]?.[1]?.body as string)).toMatchObject({
      envelope: {
        payload: {
          payload: {
            pluginId: 'getTime',
            source: 'debug:tmbId:tmb-1'
          }
        }
      }
    });
    const messages: PluginStreamMessageType[] = [];
    await stream?.consume((message) => {
      messages.push(message);
    });
    expect(messages).toEqual([{ type: 'response', data: { time: 'now' } }]);
  });

  it('fails closed when gateway owner liveness is missing', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse({
        data: {
          session: {
            id: 'session-a',
            consumerType: 'plugin-debug',
            generation: 0,
            status: 'connected'
          }
        }
      })
    );
    const manager = new ConnectionGatewayDebugRuntimeManager({
      enabled: true,
      baseUrl: 'http://gateway.local',
      authToken: 'token',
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

    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            session: {
              id: 'session-abort',
              consumerType: 'plugin-debug',
              generation: 0,
              status: 'connected'
            },
            ownerAlive: true
          }
        })
      )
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
      baseUrl: 'http://gateway.local',
      authToken: 'token',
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

    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse({
          data: {
            session: {
              id: 'session-normal',
              consumerType: 'plugin-debug',
              generation: 0,
              status: 'connected'
            },
            ownerAlive: true
          }
        })
      )
      .mockImplementationOnce(async (_url, init) => {
        streamFetchSignal = init?.signal ?? undefined;
        return ndjsonResponse([
          {
            protocol: 'connection-gateway.v1',
            sessionId: 'session-normal',
            generation: 0,
            requestId: 'invoke-normal',
            type: 'stream',
            consumerType: 'plugin-debug',
            capability: 'invoke',
            createdAt: Date.now(),
            payload: {
              kind: 'plugin-debug.stream',
              event: 'chunk',
              data: { type: 'response', data: { ok: true } }
            }
          },
          {
            protocol: 'connection-gateway.v1',
            sessionId: 'session-normal',
            generation: 0,
            requestId: 'invoke-normal',
            type: 'stream',
            consumerType: 'plugin-debug',
            capability: 'invoke',
            createdAt: Date.now(),
            payload: {
              kind: 'plugin-debug.stream',
              event: 'end'
            }
          }
        ]);
      });

    const manager = new ConnectionGatewayDebugRuntimeManager({
      enabled: true,
      baseUrl: 'http://gateway.local',
      authToken: 'token',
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
