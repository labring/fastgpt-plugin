import { createToolHandler, defineTool } from '@fastgpt-plugin/sdk-factory';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import type { ConnectionGatewayWsServerMessage } from '@domain/value-objects/connection-gateway.vo';
import { StreamData } from '@domain/value-objects/stream.vo';
import { PluginChannelClientMethod } from '@infrastructure/plugin/plugin-runtime/ports/channel';

import { connectDebugGateway, type DebugGatewayTarget } from './gateway';
import { RemoteDebugInvokeBridge } from './remote-invoke';
import { createLocalDebugRuntime, setCurrentLocalDebugRuntime } from './runtime';

describe('connectDebugGateway', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('binds a WSS connection with the scoped connect token', async () => {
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
    const bind = socket.sent[0] as Record<string, unknown>;
    expect(bind).toMatchObject({
      protocol: 'connection-gateway.ws.v1',
      type: 'bind',
      token: 'scoped-token',
      metadata: {
        pluginDebug: {
          targets: [
            expect.objectContaining({
              source: 'debug:tmbId:tmb-1',
              pluginId: 'getTime'
            })
          ]
        }
      }
    });
    const wireMetadata = z
      .object({
        pluginDebug: z.object({ targets: z.array(z.record(z.string(), z.unknown())) })
      })
      .parse(bind.metadata);
    const wireTarget = wireMetadata.pluginDebug.targets[0];
    expect(wireTarget).not.toHaveProperty('toolDescription');
    expect(wireTarget.description).toBe('Get time');
    const wireTools = z.array(z.record(z.string(), z.unknown())).parse(wireTarget.tools);
    expect(wireTools[0]).not.toHaveProperty('toolDescription');
    expect(wireTools[0].description).toBe('Get time');
    const wireInputSchema = z
      .object({ properties: z.object({ query: z.record(z.string(), z.unknown()) }) })
      .parse(wireTools[0].inputSchema);
    expect(wireInputSchema.properties.query.description).toBe('Query');

    socket.receive({
      protocol: 'connection-gateway.ws.v1',
      type: 'bound',
      requestId: bind.requestId as string,
      session: makeSession()
    });
    const client = await clientPromise;

    expect(client.session.id).toBe('session-a');
    client.close();
    await client.closed;
    expect(socket.closed).toBe(true);
  });

  it('sends gateway heartbeats after bind so owner lease depends on the local client', async () => {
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
      protocol: 'connection-gateway.ws.v1',
      type: 'bound',
      requestId: (socket.sent[0] as { requestId: string }).requestId,
      session: makeSession()
    });
    const client = await clientPromise;

    await vi.advanceTimersByTimeAsync(5_000);

    expect(socket.sent).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          protocol: 'connection-gateway.ws.v1',
          type: 'heartbeat'
        })
      ])
    );

    client.close();
    await client.closed;
    vi.useRealTimers();
  });

  it('handles gateway request envelopes over WSS', async () => {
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
      protocol: 'connection-gateway.ws.v1',
      type: 'bound',
      requestId: (socket.sent[0] as { requestId: string }).requestId,
      session: makeSession()
    });
    const client = await clientPromise;

    socket.receive({
      protocol: 'connection-gateway.ws.v1',
      type: 'envelope',
      envelope: {
        protocol: 'connection-gateway.v1',
        sessionId: 'session-a',
        generation: 0,
        requestId: 'request-a',
        type: 'request',
        consumerType: 'plugin-debug',
        capability: 'invoke',
        createdAt: Date.now(),
        payload: {
          kind: 'plugin-debug.run',
          eventName: 'run',
          payload: {
            pluginId: 'getTime',
            childId: '',
            input: {},
            systemVar: makeSystemVar()
          }
        }
      }
    });

    await vi.waitFor(() => {
      expect(socket.sent).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'envelope',
            envelope: expect.objectContaining({
              type: 'response',
              requestId: 'request-a',
              payload: {
                kind: 'plugin-debug.accepted'
              }
            })
          }),
          expect.objectContaining({
            type: 'envelope',
            envelope: expect.objectContaining({
              type: 'stream',
              requestId: 'request-a',
              payload: {
                kind: 'plugin-debug.stream',
                event: 'end'
              }
            })
          })
        ])
      );
    });

    client.close();
    await client.closed;
  });

  it('routes remote debug reverse uploadFile calls through FastGPT invoke APIs', async () => {
    const socket = new FakeWebSocket();
    vi.stubGlobal('WebSocket', makeWebSocketConstructor(socket));
    const fastgptFetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(
        JSON.stringify({
          data: {
            url: 'https://fastgpt.example.com/file/echo.txt'
          }
        }),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json'
          }
        }
      )
    );
    vi.stubGlobal('fetch', fastgptFetch);

    const target = makeReverseUploadTarget();
    const clientPromise = connectDebugGateway({
      targets: [target],
      options: makeOptions()
    });

    socket.open();
    await vi.waitFor(() => {
      expect(socket.sent).toHaveLength(1);
    });
    socket.receive({
      protocol: 'connection-gateway.ws.v1',
      type: 'bound',
      requestId: (socket.sent[0] as { requestId: string }).requestId,
      session: makeSession()
    });
    const client = await clientPromise;

    socket.receive({
      protocol: 'connection-gateway.ws.v1',
      type: 'envelope',
      envelope: {
        protocol: 'connection-gateway.v1',
        sessionId: 'session-a',
        generation: 0,
        requestId: 'request-upload',
        traceId: 'trace-upload',
        type: 'request',
        consumerType: 'plugin-debug',
        capability: 'invoke',
        createdAt: Date.now(),
        payload: {
          kind: 'plugin-debug.run',
          eventName: 'run',
          payload: {
            pluginId: 'getTime',
            childId: '',
            input: {},
            systemVar: {
              ...makeSystemVar(),
              invokeToken: 'real-fastgpt-invoke-token'
            }
          }
        }
      }
    });

    await vi.waitFor(() => {
      expect(fastgptFetch).toHaveBeenCalledWith(
        'https://fastgpt.example.com/api/invoke/fileUpload',
        expect.objectContaining({
          method: 'POST',
          headers: expect.any(Headers)
        })
      );
    });
    const init = fastgptFetch.mock.calls[0]![1]!;
    expect((init.headers as Headers).get('Authorization')).toBe('Bearer real-fastgpt-invoke-token');
    await vi.waitFor(() => {
      expect(socket.sent).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'envelope',
            envelope: expect.objectContaining({
              type: 'stream',
              requestId: 'request-upload',
              payload: expect.objectContaining({
                kind: 'plugin-debug.stream',
                event: 'chunk',
                data: {
                  type: 'response',
                  data: {
                    value: 'https://fastgpt.example.com/file/echo.txt'
                  }
                }
              })
            })
          })
        ])
      );
    });

    client.close();
    await client.closed;
  });

  it('routes remote debug reverse chatCompletion JSON and SSE stream calls through FastGPT invoke APIs', async () => {
    const runtime = createLocalDebugRuntime();
    const invokeBridge = new RemoteDebugInvokeBridge('https://fastgpt.example.com');
    invokeBridge.attach(runtime);
    invokeBridge.bind('trace-chat', { invokeToken: 'real-fastgpt-invoke-token' });

    const encoder = new TextEncoder();
    const fastgptFetch = vi
      .fn()
      .mockImplementationOnce(async () =>
        new Response(
          JSON.stringify({
            id: 'chatcmpl-json',
            choices: [{ index: 0, message: { role: 'assistant', content: 'json reply' } }]
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          }
        )
      )
      .mockImplementationOnce(async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode('data: {"choices":[{"delta":{"content":"stream "}}]}\n\n')
              );
              controller.enqueue(
                encoder.encode('data: {"choices":[{"delta":{"content":"reply"}}]}\n\n')
              );
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
              controller.close();
            }
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' }
          }
        )
      )
      .mockImplementationOnce(async () =>
        new Response(
          JSON.stringify({
            error: { message: 'Model access denied', type: 'permission_error' }
          }),
          {
            status: 403,
            headers: { 'Content-Type': 'application/json' }
          }
        )
      );
    vi.stubGlobal('fetch', fastgptFetch);

    const jsonResponse = await runtime.pluginChannel.request(
      PluginChannelClientMethod.request,
      {
        method: 'chatCompletion',
        args: {
          body: {
            model: 'gpt-4o-mini',
            messages: [{ role: 'user', content: 'hi' }],
            stream: false
          }
        }
      },
      {
        traceId: 'trace-chat'
      }
    );

    expect(jsonResponse.output).toBeUndefined();
    expect(jsonResponse.result).toEqual([
      {
        status: 200,
        headers: expect.objectContaining({ 'content-type': 'application/json' }),
        body: {
          id: 'chatcmpl-json',
          choices: [{ index: 0, message: { role: 'assistant', content: 'json reply' } }]
        }
      },
      null
    ]);

    const streamResponse = await runtime.pluginChannel.request(
      PluginChannelClientMethod.request,
      {
        method: 'chatCompletion',
        args: {
          body: {
            model: 'gpt-4o-mini',
            messages: [{ role: 'user', content: 'stream hi' }],
            stream: true
          }
        }
      },
      {
        traceId: 'trace-chat'
      }
    );

    expect(streamResponse.result).toEqual([
      {
        status: 200,
        headers: expect.objectContaining({ 'content-type': 'text/event-stream' })
      },
      null
    ]);
    expect(streamResponse.output).toBeDefined();

    const decoder = new TextDecoder();
    const chunks: string[] = [];
    await streamResponse.output!.stream.consume((chunk) => {
      chunks.push(
        typeof chunk === 'string' ? chunk : decoder.decode(chunk as Uint8Array, { stream: true })
      );
    });
    chunks.push(decoder.decode());

    expect(chunks.join('')).toBe(
      'data: {"choices":[{"delta":{"content":"stream "}}]}\n\n' +
        'data: {"choices":[{"delta":{"content":"reply"}}]}\n\n' +
        'data: [DONE]\n\n'
    );

    const errorResponse = await runtime.pluginChannel.request(
      PluginChannelClientMethod.request,
      {
        method: 'chatCompletion',
        args: {
          body: {
            model: 'restricted-model',
            messages: [{ role: 'user', content: 'hi' }]
          }
        }
      },
      {
        traceId: 'trace-chat'
      }
    );

    expect(errorResponse.output).toBeUndefined();
    expect(errorResponse.result).toEqual([
      {
        status: 403,
        headers: expect.objectContaining({ 'content-type': 'application/json' }),
        body: {
          error: { message: 'Model access denied', type: 'permission_error' }
        }
      },
      null
    ]);

    expect(fastgptFetch).toHaveBeenCalledTimes(3);
    expect(fastgptFetch).toHaveBeenNthCalledWith(
      1,
      'https://fastgpt.example.com/api/invoke/llm/chat/completions',
      expect.objectContaining({
        method: 'POST',
        headers: expect.any(Headers)
      })
    );
    const sentHeaders = fastgptFetch.mock.calls[0]![1]!.headers as Headers;
    expect(sentHeaders.get('Authorization')).toBe('Bearer real-fastgpt-invoke-token');

    invokeBridge.release('trace-chat');
  });

  it('aborts upstream streaming chatCompletion when debug session releases, channel closes, or consumer destroys stream', async () => {
    const encoder = new TextEncoder();
    const createHangingStreamFetch = () => {
      const capturedSignals: AbortSignal[] = [];
      const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
        const signal = init?.signal;
        if (signal) {
          capturedSignals.push(signal);
        }

        let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')
            );
            signal?.addEventListener(
              'abort',
              () => {
                try {
                  controller.error(new DOMException('Aborted', 'AbortError'));
                } catch {
                  // Ignore if already closed/errored.
                }
              },
              { once: true }
            );
          },
          cancel() {
            streamController = null;
          }
        });
        void streamController;

        return new Response(body, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' }
        });
      });

      return { fetchMock, capturedSignals };
    };

    const requestStream = (runtime: ReturnType<typeof createLocalDebugRuntime>, traceId: string) =>
      runtime.pluginChannel.request(
        PluginChannelClientMethod.request,
        {
          method: 'chatCompletion',
          args: {
            body: {
              model: 'gpt-4o-mini',
              messages: [{ role: 'user', content: 'stream hi' }],
              stream: true
            }
          }
        },
        { traceId }
      );

    // 1. release(traceId) aborts active upstream stream
    {
      const { fetchMock, capturedSignals } = createHangingStreamFetch();
      vi.stubGlobal('fetch', fetchMock);
      const runtime = createLocalDebugRuntime();
      const invokeBridge = new RemoteDebugInvokeBridge('https://fastgpt.example.com');
      invokeBridge.attach(runtime);
      invokeBridge.bind('trace-release', { invokeToken: 'token-1' });

      const response = await requestStream(runtime, 'trace-release');
      expect(response.output).toBeDefined();
      expect(capturedSignals).toHaveLength(1);
      expect(capturedSignals[0]!.aborted).toBe(false);

      invokeBridge.release('trace-release');
      expect(capturedSignals[0]!.aborted).toBe(true);
    }

    // 2. hostChannel.close() aborts active upstream stream
    {
      const { fetchMock, capturedSignals } = createHangingStreamFetch();
      vi.stubGlobal('fetch', fetchMock);
      const runtime = createLocalDebugRuntime();
      const invokeBridge = new RemoteDebugInvokeBridge('https://fastgpt.example.com');
      invokeBridge.attach(runtime);
      invokeBridge.bind('trace-close', { invokeToken: 'token-2' });

      const response = await requestStream(runtime, 'trace-close');
      expect(response.output).toBeDefined();
      expect(capturedSignals).toHaveLength(1);
      expect(capturedSignals[0]!.aborted).toBe(false);

      await runtime.hostChannel.close();
      expect(capturedSignals[0]!.aborted).toBe(true);
    }

    // 3. consumer destroying the stream early aborts active upstream stream
    {
      const { fetchMock, capturedSignals } = createHangingStreamFetch();
      vi.stubGlobal('fetch', fetchMock);
      const runtime = createLocalDebugRuntime();
      const invokeBridge = new RemoteDebugInvokeBridge('https://fastgpt.example.com');
      invokeBridge.attach(runtime);
      invokeBridge.bind('trace-destroy', { invokeToken: 'token-3' });

      const response = await requestStream(runtime, 'trace-destroy');
      expect(response.output).toBeDefined();
      expect(capturedSignals).toHaveLength(1);
      expect(capturedSignals[0]!.aborted).toBe(false);

      const readable = response.output!.stream.toReadable();
      readable.on('error', () => {});
      readable.destroy();
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(capturedSignals[0]!.aborted).toBe(true);
      invokeBridge.release('trace-destroy');
    }
  });

  it('bridges remote debug dataset.search reverse invocations to FastGPT /api/invoke/dataset/search', async () => {
    const runtime = createLocalDebugRuntime();
    const invokeBridge = new RemoteDebugInvokeBridge('https://fastgpt.example.com');
    invokeBridge.attach(runtime);
    invokeBridge.bind('trace-dataset', { invokeToken: 'real-fastgpt-invoke-token' });

    const searchPayload = {
      list: [
        {
          id: 'chunk-1',
          datasetId: 'ds-1',
          collectionId: 'col-1',
          q: 'FastGPT docs',
          updateTime: '2026-11-23T00:00:00.000Z',
          sourceName: 'readme.md',
          chunkIndex: 0,
          score: [{ type: 'embedding', value: 0.91, index: 0 }]
        }
      ],
      meta: {
        durationMs: 18,
        searchMode: 'embedding',
        maxTokens: 0,
        similarity: 0,
        usingSimilarityFilter: false,
        usingReRank: false
      }
    };

    const fastgptFetch = vi.fn(
      async (_url: string | URL | Request, _init?: RequestInit) =>
        new Response(JSON.stringify({ code: 200, data: searchPayload }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        })
    );
    vi.stubGlobal('fetch', fastgptFetch);

    const response = await runtime.pluginChannel.request(
      PluginChannelClientMethod.request,
      {
        method: 'dataset.search',
        args: {
          scope: { datasetIds: ['ds-1'] },
          query: { text: 'FastGPT' }
        }
      },
      {
        traceId: 'trace-dataset'
      }
    );

    expect(response.result).toEqual([searchPayload, null]);
    expect(fastgptFetch).toHaveBeenCalledTimes(1);
    expect(fastgptFetch).toHaveBeenCalledWith(
      'https://fastgpt.example.com/api/invoke/dataset/search',
      expect.objectContaining({
        method: 'POST',
        headers: expect.any(Headers),
        signal: expect.any(AbortSignal)
      })
    );
    const sentHeaders = fastgptFetch.mock.calls[0]![1]!.headers as Headers;
    expect(sentHeaders.get('Authorization')).toBe('Bearer real-fastgpt-invoke-token');

    invokeBridge.release('trace-dataset');
  });

  it('aborts in-flight remote debug dataset.search when the debug session is released', async () => {
    const runtime = createLocalDebugRuntime();
    const invokeBridge = new RemoteDebugInvokeBridge('https://fastgpt.example.com');
    invokeBridge.attach(runtime);
    invokeBridge.bind('trace-dataset-abort', { invokeToken: 'real-fastgpt-invoke-token' });

    let capturedSignal: AbortSignal | undefined;
    const fastgptFetch = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          capturedSignal = init?.signal ?? undefined;
          capturedSignal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        })
    );
    vi.stubGlobal('fetch', fastgptFetch);

    const responsePromise = runtime.pluginChannel.request(
      PluginChannelClientMethod.request,
      {
        method: 'dataset.search',
        args: {
          scope: { datasetIds: ['ds-1'] },
          query: { text: 'FastGPT' }
        }
      },
      {
        traceId: 'trace-dataset-abort'
      }
    );

    await vi.waitFor(() => {
      expect(capturedSignal).toBeDefined();
    });
    expect(capturedSignal?.aborted).toBe(false);

    invokeBridge.release('trace-dataset-abort');

    expect(capturedSignal?.aborted).toBe(true);
    const response = await responsePromise;
    expect(Array.isArray(response.result)).toBe(true);
    expect((response.result as [unknown, unknown])[0]).toBeNull();
  });

  it('updates local debug targets without rebinding the WSS session', async () => {
    const socket = new FakeWebSocket();
    vi.stubGlobal('WebSocket', makeWebSocketConstructor(socket));

    const clientPromise = connectDebugGateway({
      targets: [makeTarget({ response: 'old' })],
      options: makeOptions()
    });

    socket.open();
    await vi.waitFor(() => {
      expect(socket.sent).toHaveLength(1);
    });
    socket.receive({
      protocol: 'connection-gateway.ws.v1',
      type: 'bound',
      requestId: (socket.sent[0] as { requestId: string }).requestId,
      session: makeSession()
    });
    const client = await clientPromise;

    client.updateTargets([makeTarget({ response: 'new' })]);
    socket.receive(makeRunEnvelope('request-after-update'));

    await vi.waitFor(() => {
      expect(socket.sent).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'envelope',
            envelope: expect.objectContaining({
              type: 'stream',
              requestId: 'request-after-update',
              payload: {
                kind: 'plugin-debug.stream',
                event: 'chunk',
                data: {
                  type: 'response',
                  data: {
                    value: 'new'
                  }
                }
              }
            })
          })
        ])
      );
    });
    expect(
      socket.sent.filter((message) => (message as { type?: string }).type === 'bind')
    ).toHaveLength(1);
    expect(socket.sent).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          protocol: 'connection-gateway.ws.v1',
          type: 'metadata',
          metadata: {
            pluginDebug: {
              targets: [
                expect.objectContaining({
                  pluginId: 'getTime',
                  tools: expect.any(Array)
                })
              ]
            }
          }
        })
      ])
    );

    client.close();
    await client.closed;
  });

  it('fails bind with a clear gateway error when another client already owns the debug source', async () => {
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
    const bind = socket.sent[0] as { requestId: string };
    socket.receive({
      protocol: 'connection-gateway.ws.v1',
      type: 'error',
      requestId: bind.requestId,
      code: 'connection_gateway.session_already_bound',
      message: 'Gateway session already bound'
    });
    socket.close();

    await expect(clientPromise).rejects.toThrow('Gateway session already bound');
  });

  it('stops reconnecting when gateway reports the debug source is already bound', async () => {
    const firstSocket = new FakeWebSocket('wss://gateway.example.com/connection-gateway/v1?attempt=1');
    const secondSocket = new FakeWebSocket('wss://gateway.example.com/connection-gateway/v1?attempt=2');
    const webSocketCtor = makeTrackedWebSocketConstructorSequence([firstSocket, secondSocket]);
    vi.stubGlobal('WebSocket', webSocketCtor.ctor);
    const onLog = vi.fn();

    const clientPromise = connectDebugGateway({
      targets: [makeTarget()],
      options: {
        ...makeOptions(),
        reconnect: true,
        reconnectIntervalMs: 5
      },
      onLog
    });

    firstSocket.open();
    await vi.waitFor(() => {
      expect(firstSocket.sent).toHaveLength(1);
    });
    firstSocket.receive({
      protocol: 'connection-gateway.ws.v1',
      type: 'bound',
      requestId: (firstSocket.sent[0] as { requestId: string }).requestId,
      session: makeSession()
    });
    const client = await clientPromise;

    expect(client.session.id).toBe('session-a');

    firstSocket.close();
    await vi.waitFor(() => {
      expect(webSocketCtor.calls()).toBe(2);
    });
    secondSocket.open();
    await vi.waitFor(() => {
      expect(secondSocket.sent).toHaveLength(1);
    });
    const bind = secondSocket.sent[0] as { requestId: string };
    secondSocket.receive({
      protocol: 'connection-gateway.ws.v1',
      type: 'error',
      requestId: bind.requestId,
      code: 'connection_gateway.session_already_bound',
      message: 'Gateway session already bound'
    });
    secondSocket.close();

    await expect(client.closed).rejects.toThrow('Gateway session already bound');
    expect(webSocketCtor.calls()).toBe(2);
  });

  it('refreshes the connect token before reconnecting the WSS session', async () => {
    const firstSocket = new FakeWebSocket('wss://gateway.example.com/connection-gateway/v1?attempt=1');
    const secondSocket = new FakeWebSocket('wss://gateway.example.com/connection-gateway/v1?attempt=2');
    const webSocketCtor = makeTrackedWebSocketConstructorSequence([firstSocket, secondSocket]);
    vi.stubGlobal('WebSocket', webSocketCtor.ctor);
    const resolveReconnectOptions = vi.fn(async () => ({
      ...makeOptions(),
      connectToken: 'refreshed-token',
      reconnect: true,
      reconnectIntervalMs: 5
    }));

    const clientPromise = connectDebugGateway({
      targets: [makeTarget()],
      options: {
        ...makeOptions(),
        reconnect: true,
        reconnectIntervalMs: 5,
        resolveReconnectOptions
      }
    });

    firstSocket.open();
    await vi.waitFor(() => {
      expect(firstSocket.sent).toHaveLength(1);
    });
    expect(firstSocket.sent[0]).toMatchObject({
      type: 'bind',
      token: 'scoped-token'
    });
    firstSocket.receive({
      protocol: 'connection-gateway.ws.v1',
      type: 'bound',
      requestId: (firstSocket.sent[0] as { requestId: string }).requestId,
      session: makeSession()
    });
    const client = await clientPromise;

    firstSocket.close();
    await vi.waitFor(() => {
      expect(resolveReconnectOptions).toHaveBeenCalledTimes(1);
      expect(webSocketCtor.calls()).toBe(2);
    });
    secondSocket.open();
    await vi.waitFor(() => {
      expect(secondSocket.sent).toHaveLength(1);
    });
    expect(secondSocket.sent[0]).toMatchObject({
      type: 'bind',
      token: 'refreshed-token'
    });
    secondSocket.receive({
      protocol: 'connection-gateway.ws.v1',
      type: 'bound',
      requestId: (secondSocket.sent[0] as { requestId: string }).requestId,
      session: makeSession({
        id: 'session-b'
      })
    });

    client.close();
    secondSocket.close();
    await client.closed;
  });

  it('notifies the caller after a reconnect binds a new WSS session', async () => {
    const firstSocket = new FakeWebSocket('wss://gateway.example.com/connection-gateway/v1?attempt=1');
    const secondSocket = new FakeWebSocket('wss://gateway.example.com/connection-gateway/v1?attempt=2');
    const webSocketCtor = makeTrackedWebSocketConstructorSequence([firstSocket, secondSocket]);
    vi.stubGlobal('WebSocket', webSocketCtor.ctor);
    const onReconnect = vi.fn();

    const clientPromise = connectDebugGateway({
      targets: [makeTarget()],
      options: {
        ...makeOptions(),
        reconnect: true,
        reconnectIntervalMs: 5,
        resolveReconnectOptions: async () => ({
          ...makeOptions(),
          connectToken: 'refreshed-token',
          reconnect: true,
          reconnectIntervalMs: 5
        })
      },
      onReconnect
    });

    firstSocket.open();
    await vi.waitFor(() => {
      expect(firstSocket.sent).toHaveLength(1);
    });
    firstSocket.receive({
      protocol: 'connection-gateway.ws.v1',
      type: 'bound',
      requestId: (firstSocket.sent[0] as { requestId: string }).requestId,
      session: makeSession()
    });
    const client = await clientPromise;

    expect(onReconnect).not.toHaveBeenCalled();

    firstSocket.close();
    await vi.waitFor(() => {
      expect(webSocketCtor.calls()).toBe(2);
    });
    secondSocket.open();
    await vi.waitFor(() => {
      expect(secondSocket.sent).toHaveLength(1);
    });
    secondSocket.receive({
      protocol: 'connection-gateway.ws.v1',
      type: 'bound',
      requestId: (secondSocket.sent[0] as { requestId: string }).requestId,
      session: makeSession({
        id: 'session-b'
      })
    });

    await vi.waitFor(() => {
      expect(onReconnect).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'session-b'
        })
      );
    });

    client.close();
    secondSocket.close();
    await client.closed;
  });

  it('releases invokeBridge and stops forwarding chunks when plugin-debug.cancel event arrives', async () => {
    const socket = new FakeWebSocket();
    vi.stubGlobal('WebSocket', makeWebSocketConstructor(socket));

    const outputStream = StreamData.create();
    const release = vi.fn();
    const bind = vi.fn();
    const target = {
      ...makeTarget(),
      runtime: {
        invokePlugin: vi.fn(async () => ({
          result: undefined,
          output: {
            streamId: 'stream-cancel',
            streamName: 'output',
            stream: outputStream
          }
        }))
      } as never,
      invokeBridge: {
        bind,
        release
      }
    };

    const clientPromise = connectDebugGateway({
      targets: [target],
      options: makeOptions()
    });

    socket.open();
    await vi.waitFor(() => {
      expect(socket.sent).toHaveLength(1);
    });
    const session = makeSession();
    socket.receive({
      protocol: 'connection-gateway.ws.v1',
      type: 'bound',
      requestId: (socket.sent[0] as { requestId: string }).requestId,
      session
    });
    const client = await clientPromise;

    socket.receive({
      protocol: 'connection-gateway.ws.v1',
      type: 'envelope',
      envelope: {
        protocol: 'connection-gateway.v1',
        sessionId: session.id,
        generation: session.generation,
        requestId: 'req-cancel-debug',
        traceId: 'trace-cancel-debug',
        type: 'request',
        consumerType: 'plugin-debug',
        capability: 'invoke',
        createdAt: Date.now(),
        payload: {
          kind: 'plugin-debug.run',
          eventName: 'run',
          payload: {
            pluginId: 'getTime',
            source: 'debug:tmbId:tmb-1',
            input: {},
            systemVar: {
              app: { id: 'app', name: 'app' },
              chat: { chatId: 'chat' },
              invokeToken: 'invoke-token',
              time: '2026-01-01T00:00:00Z'
            }
          }
        }
      }
    });

    await vi.waitFor(() => {
      expect(bind).toHaveBeenCalledWith('trace-cancel-debug', { invokeToken: 'invoke-token' });
    });

    socket.receive({
      protocol: 'connection-gateway.ws.v1',
      type: 'envelope',
      envelope: {
        protocol: 'connection-gateway.v1',
        sessionId: session.id,
        generation: session.generation,
        requestId: 'req-cancel-debug',
        traceId: 'trace-cancel-debug',
        type: 'event',
        consumerType: 'plugin-debug',
        capability: 'invoke',
        createdAt: Date.now(),
        payload: {
          kind: 'plugin-debug.cancel',
          reason: 'client_aborted'
        }
      }
    });

    await vi.waitFor(() => {
      expect(release).toHaveBeenCalledWith('trace-cancel-debug');
    });

    const sentStreamEnvelopes = socket.sent.filter(
      (msg) =>
        (msg as { type?: string; envelope?: { type?: string } }).type === 'envelope' &&
        (msg as { envelope?: { type?: string } }).envelope?.type === 'stream'
    );
    expect(sentStreamEnvelopes).toHaveLength(0);

    client.close();
    await client.closed;
  });

  it('suppresses error frames when an aborted debug invocation rejects after cancel', async () => {
    const socket = new FakeWebSocket();
    vi.stubGlobal('WebSocket', makeWebSocketConstructor(socket));

    let rejectInvoke!: (error: Error) => void;
    const release = vi.fn(() => {
      rejectInvoke?.(new Error('invoke bridge released'));
    });
    const bind = vi.fn();
    const target = {
      ...makeTarget(),
      runtime: {
        invokePlugin: vi.fn(
          () =>
            new Promise((_resolve, reject) => {
              rejectInvoke = reject;
            })
        )
      } as never,
      invokeBridge: {
        bind,
        release
      }
    };

    const clientPromise = connectDebugGateway({
      targets: [target],
      options: makeOptions()
    });

    socket.open();
    await vi.waitFor(() => {
      expect(socket.sent).toHaveLength(1);
    });
    const session = makeSession();
    socket.receive({
      protocol: 'connection-gateway.ws.v1',
      type: 'bound',
      requestId: (socket.sent[0] as { requestId: string }).requestId,
      session
    });
    const client = await clientPromise;

    socket.receive({
      protocol: 'connection-gateway.ws.v1',
      type: 'envelope',
      envelope: {
        protocol: 'connection-gateway.v1',
        sessionId: session.id,
        generation: session.generation,
        requestId: 'req-cancel-reject',
        traceId: 'trace-cancel-reject',
        type: 'request',
        consumerType: 'plugin-debug',
        capability: 'invoke',
        createdAt: Date.now(),
        payload: {
          kind: 'plugin-debug.run',
          eventName: 'run',
          payload: {
            pluginId: 'getTime',
            source: 'debug:tmbId:tmb-1',
            input: {},
            systemVar: {
              app: { id: 'app', name: 'app' },
              chat: { chatId: 'chat' },
              invokeToken: 'invoke-token',
              time: '2026-01-01T00:00:00Z'
            }
          }
        }
      }
    });

    await vi.waitFor(() => {
      expect(bind).toHaveBeenCalledWith('trace-cancel-reject', { invokeToken: 'invoke-token' });
    });

    socket.receive({
      protocol: 'connection-gateway.ws.v1',
      type: 'envelope',
      envelope: {
        protocol: 'connection-gateway.v1',
        sessionId: session.id,
        generation: session.generation,
        requestId: 'req-cancel-reject',
        traceId: 'trace-cancel-reject',
        type: 'event',
        consumerType: 'plugin-debug',
        capability: 'invoke',
        createdAt: Date.now(),
        payload: {
          kind: 'plugin-debug.cancel',
          reason: 'client_aborted'
        }
      }
    });

    await vi.waitFor(() => {
      expect(release).toHaveBeenCalledWith('trace-cancel-reject');
    });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const sentStreamEnvelopes = socket.sent.filter(
      (msg) =>
        (msg as { type?: string; envelope?: { type?: string } }).type === 'envelope' &&
        (msg as { envelope?: { type?: string } }).envelope?.type === 'stream'
    );
    expect(sentStreamEnvelopes).toHaveLength(0);

    client.close();
    await client.closed;
  });

  it('streams chunks live over WSS and aborts plugin ctx.signal on mid-stream plugin-debug.cancel', async () => {
    const socket = new FakeWebSocket();
    vi.stubGlobal('WebSocket', makeWebSocketConstructor(socket));

    const previousRuntimeMode = process.env.RUNTIME_MODE;
    const runtime = createLocalDebugRuntime();
    setCurrentLocalDebugRuntime(runtime);
    process.env.RUNTIME_MODE = 'dev';

    let seenSignal: AbortSignal | undefined;
    let emittedChunks = 0;
    let handlerExited = false;
    let releaseSecondChunk!: () => void;
    const waitForSecondChunk = new Promise<void>((resolve) => {
      releaseSecondChunk = resolve;
    });

    try {
      defineTool({
        manifest: {
          pluginId: 'stream-cancel-probe',
          name: { en: 'Stream Cancel Probe', 'zh-CN': '流式取消探针' },
          description: { en: 'Probe', 'zh-CN': '探针' },
          version: '0.0.1',
          versionDescription: { en: 'v1', 'zh-CN': 'v1' },
          tags: ['tools']
        },
        handler: createToolHandler({
          inputSchema: z.object({}),
          outputSchema: z.object({ done: z.boolean() }),
          handler: async (_input, ctx) => {
            seenSignal = ctx.signal;
            emittedChunks += 1;
            ctx.streamResponse({ type: 'answer', content: 'SENT_0' });

            await new Promise<void>((resolve) => {
              if (ctx.signal?.aborted) {
                resolve();
                return;
              }
              ctx.signal?.addEventListener('abort', () => resolve(), { once: true });
              void waitForSecondChunk.then(resolve);
            });

            if (ctx.signal?.aborted) {
              handlerExited = true;
              return { done: false };
            }

            emittedChunks += 1;
            ctx.streamResponse({ type: 'answer', content: 'SENT_1' });
            handlerExited = true;
            return { done: true };
          }
        })
      });

      await runtime.waitUntilReady();

      const target: DebugGatewayTarget = {
        snapshot: {
          ...makeTarget().snapshot,
          pluginId: 'stream-cancel-probe'
        },
        runtime
      };

      const clientPromise = connectDebugGateway({
        targets: [target],
        options: makeOptions()
      });

      socket.open();
      await vi.waitFor(() => {
        expect(socket.sent).toHaveLength(1);
      });
      const session = makeSession();
      socket.receive({
        protocol: 'connection-gateway.ws.v1',
        type: 'bound',
        requestId: (socket.sent[0] as { requestId: string }).requestId,
        session
      });
      const client = await clientPromise;

      socket.receive({
        protocol: 'connection-gateway.ws.v1',
        type: 'envelope',
        envelope: {
          protocol: 'connection-gateway.v1',
          sessionId: session.id,
          generation: session.generation,
          requestId: 'req-live-stream-cancel',
          traceId: 'trace-live-stream-cancel',
          type: 'request',
          consumerType: 'plugin-debug',
          capability: 'invoke',
          createdAt: Date.now(),
          payload: {
            kind: 'plugin-debug.run',
            eventName: 'run',
            payload: {
              pluginId: 'stream-cancel-probe',
              source: 'debug:tmbId:tmb-1',
              input: {},
              systemVar: {
                app: { id: 'app', name: 'app' },
                chat: { chatId: 'chat' },
                invokeToken: 'invoke-token',
                time: '2026-01-01T00:00:00Z'
              }
            }
          }
        }
      });

      // First chunk must arrive over WSS BEFORE the handler completes (live streaming).
      await vi.waitFor(() => {
        expect(socket.sent).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: 'envelope',
              envelope: expect.objectContaining({
                type: 'stream',
                requestId: 'req-live-stream-cancel',
                payload: {
                  kind: 'plugin-debug.stream',
                  event: 'chunk',
                  data: {
                    type: 'stream',
                    data: {
                      type: 'answer',
                      content: 'SENT_0'
                    }
                  }
                }
              })
            })
          ])
        );
      });
      expect(handlerExited).toBe(false);
      expect(seenSignal).toBeDefined();
      expect(seenSignal?.aborted).toBe(false);

      // Now send cancel mid-stream.
      socket.receive({
        protocol: 'connection-gateway.ws.v1',
        type: 'envelope',
        envelope: {
          protocol: 'connection-gateway.v1',
          sessionId: session.id,
          generation: session.generation,
          requestId: 'req-live-stream-cancel',
          traceId: 'trace-live-stream-cancel',
          type: 'event',
          consumerType: 'plugin-debug',
          capability: 'invoke',
          createdAt: Date.now(),
          payload: {
            kind: 'plugin-debug.cancel',
            reason: 'client_aborted'
          }
        }
      });

      await vi.waitFor(() => {
        expect(seenSignal?.aborted).toBe(true);
        expect(handlerExited).toBe(true);
      });
      expect(emittedChunks).toBe(1);

      const streamEnvelopes = socket.sent.filter(
        (msg) =>
          (msg as { type?: string; envelope?: { type?: string } }).type === 'envelope' &&
          (msg as { envelope?: { type?: string } }).envelope?.type === 'stream'
      );
      expect(streamEnvelopes).toHaveLength(1);

      client.close();
      await client.closed;
    } finally {
      releaseSecondChunk();
      setCurrentLocalDebugRuntime(undefined);
      if (previousRuntimeMode === undefined) {
        delete process.env.RUNTIME_MODE;
      } else {
        process.env.RUNTIME_MODE = previousRuntimeMode;
      }
    }
  });
});

class FakeWebSocket extends EventTarget {
  static OPEN = 1;
  readonly sent: unknown[] = [];
  readyState = 0;
  closed = false;
  private static readonly OPEN_STATE = 1;
  private static readonly CLOSED_STATE = 3;

  constructor(readonly url = 'wss://gateway.example.com/connection-gateway/v1') {
    super();
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }

  close(): void {
    this.closed = true;
    this.readyState = FakeWebSocket.CLOSED_STATE;
    this.dispatchEvent(new Event('close'));
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN_STATE;
    this.dispatchEvent(new Event('open'));
  }

  receive(message: ConnectionGatewayWsServerMessage): void {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(message) }));
  }
}

function makeWebSocketConstructor(socket: FakeWebSocket) {
  return class {
    static OPEN = FakeWebSocket.OPEN;

    constructor(readonly url: string) {
      return socket;
    }
  } as unknown as typeof WebSocket;
}

function makeTrackedWebSocketConstructorSequence(sockets: FakeWebSocket[]) {
  let callCount = 0;
  const ctor = class {
    static OPEN = FakeWebSocket.OPEN;

    constructor(readonly url: string) {
      callCount += 1;
      const socket = sockets.shift();
      if (!socket) {
        throw new Error(`Unexpected WebSocket creation: ${url}`);
      }
      return socket;
    }
  } as unknown as typeof WebSocket;

  return {
    ctor,
    calls: () => callCount
  };
}

function makeOptions() {
  return {
    gatewayUrl: 'wss://gateway.example.com/connection-gateway/v1',
    connectToken: 'scoped-token',
    userId: 'tmb-1',
    source: 'debug:tmbId:tmb-1',
    fastgptBaseUrl: 'https://fastgpt.example.com',
    tokenTtlMs: 30_000,
    reconnect: false
  };
}

function makeTarget({ response = true }: { response?: unknown } = {}) {
  return {
    runtime: {
      invokePlugin: async () => ({
        output: {
          stream: {
            consume: async (callback: (chunk: unknown) => Promise<void> | void) => {
              await callback({
                type: 'response',
                data: {
                  value: response
                }
              });
            }
          }
        }
      })
    } as never,
    snapshot: makeSnapshot()
  };
}

function makeReverseUploadTarget() {
  const runtime = createLocalDebugRuntime();
  const invokeBridge = new RemoteDebugInvokeBridge('https://fastgpt.example.com');
  invokeBridge.attach(runtime);

  return {
    runtime: {
      invokePlugin: async (
        _method: string,
        _params: unknown,
        options?: { traceId?: string }
      ) => ({
        output: {
          stream: {
            consume: async (callback: (chunk: unknown) => Promise<void> | void) => {
              const uploadInput = StreamData.create<Buffer>();
              uploadInput.write(Buffer.from('hello remote upload'));
              uploadInput.end();
              const response = await runtime.pluginChannel.request(
                PluginChannelClientMethod.request,
                {
                  method: 'uploadFile',
                  args: {
                    fileName: 'echo.txt',
                    contentType: 'text/plain'
                  }
                },
                {
                  traceId: options?.traceId,
                  input: uploadInput
                }
              );
              const [result, err] = response.result as [{ accessURL: string } | undefined, unknown];
              if (err) {
                throw err instanceof Error ? err : new Error(String(err));
              }
              await callback({
                type: 'response',
                data: {
                  value: result?.accessURL
                }
              });
            }
          }
        }
      })
    } as never,
    invokeBridge,
    snapshot: makeSnapshot()
  };
}

function makeSnapshot() {
  return {
    entryDir: '/tmp/plugin',
    indexPath: '/tmp/plugin/index.ts',
    type: 'tool' as const,
    pluginId: 'getTime',
    version: '1.0.0',
    name: 'getTime',
    description: 'Get time',
    tags: [],
    permissions: [],
    secretSchema: {},
    isToolSet: false,
    tools: [
      {
        id: 'tool',
        name: 'getTime',
        description: 'Get time',
        inputSchema: { properties: { query: { type: 'string', description: 'Query' } } },
        outputSchema: {}
      }
    ]
  };
}

function makeRunEnvelope(requestId: string): ConnectionGatewayWsServerMessage {
  return {
    protocol: 'connection-gateway.ws.v1',
    type: 'envelope',
    envelope: {
      protocol: 'connection-gateway.v1',
      sessionId: 'session-a',
      generation: 0,
      requestId,
      type: 'request',
      consumerType: 'plugin-debug',
      capability: 'invoke',
      createdAt: Date.now(),
      payload: {
        kind: 'plugin-debug.run',
        eventName: 'run',
        payload: {
          pluginId: 'getTime',
          childId: '',
          input: {},
          systemVar: makeSystemVar()
        }
      }
    }
  };
}

function makeSession(overrides: Partial<ReturnType<typeof makeSessionBase>> = {}) {
  return {
    ...makeSessionBase(),
    ...overrides
  };
}

function makeSessionBase() {
  return {
    id: 'session-a',
    consumerType: 'plugin-debug',
    subject: 'tmb-1',
    sessionScope: {
      userId: 'tmb-1',
      source: 'debug:tmbId:tmb-1'
    },
    transport: 'websocket' as const,
    capabilities: ['gateway.bind', 'invoke'],
    generation: 0,
    ownerNodeId: 'node-a',
    status: 'connected' as const,
    connectedAt: Date.now(),
    lastSeenAt: Date.now(),
    expiresAt: Date.now() + 30_000
  };
}

function makeSystemVar() {
  return {
    app: {
      id: 'debug-app',
      name: 'FastGPT Local Debug'
    },
    chat: {
      chatId: 'debug-chat',
      uid: 'debugger'
    },
    invokeToken: 'debug-invoke-token',
    time: new Date().toISOString()
  };
}
