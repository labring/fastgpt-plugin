import { describe, expect, it, vi } from 'vitest';

import { createConnectionGatewayApp } from './routes';

describe('connection gateway routes', () => {
  it('delete session should disconnect live connection before returning success', async () => {
    const deleteSession = vi.fn(async () => undefined);
    const disconnectSession = vi.fn(() => true);
    const app = createConnectionGatewayApp({
      nodeId: 'node-a',
      service: {
        deleteSession
      } as never,
      isSessionConnected: vi.fn(() => false),
      disconnectSession
    });

    const response = await app.request('/internal/sessions/session-live', {
      method: 'DELETE',
      headers: {
        Authorization: 'Bearer token'
      }
    });

    expect(response.status).toBe(200);
    expect(disconnectSession).toHaveBeenCalledWith(
      'session-live',
      expect.objectContaining({
        message: 'Gateway session revoked'
      })
    );
    expect(deleteSession).toHaveBeenCalledWith('session-live');
  });

  it('delete session should fall back to deleting registry state when no live connection exists', async () => {
    const deleteSession = vi.fn(async () => undefined);
    const disconnectSession = vi.fn(() => false);
    const app = createConnectionGatewayApp({
      nodeId: 'node-a',
      service: {
        deleteSession
      } as never,
      isSessionConnected: vi.fn(() => false),
      disconnectSession
    });

    const response = await app.request('/internal/sessions/session-offline', {
      method: 'DELETE',
      headers: {
        Authorization: 'Bearer token'
      }
    });

    expect(response.status).toBe(200);
    expect(disconnectSession).toHaveBeenCalledWith(
      'session-offline',
      expect.objectContaining({
        message: 'Gateway session revoked'
      })
    );
    expect(deleteSession).toHaveBeenCalledWith('session-offline');
  });

  it('marks local-owner status offline when the websocket binding is gone', async () => {
    const app = createConnectionGatewayApp({
      nodeId: 'node-a',
      service: {
        getLatestStatusBySource: vi.fn(async () => ({
          session: {
            id: 'session-stale',
            consumerType: 'plugin-debug',
            subject: 'tmb-1',
            sessionScope: {
              userId: 'tmb-1',
              source: 'debug:tmbId:tmb-1'
            },
            transport: 'websocket',
            capabilities: ['gateway.bind', 'invoke'],
            generation: 0,
            ownerNodeId: 'node-a',
            status: 'connected',
            connectedAt: Date.now(),
            lastSeenAt: Date.now(),
            expiresAt: Date.now() + 15_000,
            metadata: {
              pluginDebug: {
                targets: [
                  {
                    pluginId: 'dailyHot'
                  }
                ]
              }
            }
          },
          ownerAlive: true,
          mailboxLag: 0,
          logs: []
        }))
      } as never,
      isSessionConnected: vi.fn(() => false),
      disconnectSession: vi.fn(() => false)
    });

    const response = await app.request(
      '/internal/sessions/by-source/debug%3AtmbId%3Atmb-1/status',
      {
        headers: {
          Authorization: 'Bearer token'
        }
      }
    );
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload).toMatchObject({
      data: {
        session: {
          id: 'session-stale',
          status: 'connected'
        },
        ownerAlive: false
      }
    });
  });

  it('keeps remote-owner status lease based so multi-node routing stays valid', async () => {
    const app = createConnectionGatewayApp({
      nodeId: 'node-b',
      service: {
        getStatus: vi.fn(async () => ({
          session: {
            id: 'session-remote',
            consumerType: 'plugin-debug',
            subject: 'tmb-1',
            sessionScope: {
              userId: 'tmb-1',
              source: 'debug:tmbId:tmb-1'
            },
            transport: 'websocket',
            capabilities: ['gateway.bind', 'invoke'],
            generation: 0,
            ownerNodeId: 'node-a',
            status: 'connected',
            connectedAt: Date.now(),
            lastSeenAt: Date.now(),
            expiresAt: Date.now() + 15_000
          },
          ownerAlive: true,
          mailboxLag: 0,
          logs: []
        }))
      } as never,
      isSessionConnected: vi.fn(() => false),
      disconnectSession: vi.fn(() => false)
    });

    const response = await app.request('/internal/sessions/session-remote/status', {
      headers: {
        Authorization: 'Bearer token'
      }
    });
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(payload).toMatchObject({
      data: {
        session: {
          id: 'session-remote'
        },
        ownerAlive: true
      }
    });
  });

  it('publishes cancelRequest and aborts wait signal when requests:stream consumer disconnects', async () => {
    let waitSignal: AbortSignal | undefined;
    const cancelRequest = vi.fn(async () => undefined);
    const publishRequestAndWait = vi.fn(async (input: { signal?: AbortSignal }) => {
      waitSignal = input.signal;
      return {
        requestId: 'req-cancel-1',
        responses: {
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              await new Promise<void>((resolve) => {
                input.signal?.addEventListener('abort', () => resolve(), { once: true });
              });
              return { done: true as const, value: undefined };
            }
          })
        }
      };
    });

    const app = createConnectionGatewayApp({
      nodeId: 'node-a',
      service: {
        publishRequestAndWait,
        cancelRequest
      } as never,
      isSessionConnected: vi.fn(() => true),
      disconnectSession: vi.fn(() => false)
    });

    const response = await app.request('/internal/sessions/session-1/requests:stream', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        timeoutMs: 5_000,
        cancelPayload: {
          kind: 'plugin-debug.cancel',
          reason: 'client_aborted'
        },
        envelope: {
          protocol: 'connection-gateway.v1',
          sessionId: 'session-1',
          generation: 0,
          requestId: 'req-cancel-1',
          type: 'request',
          consumerType: 'plugin-debug',
          capability: 'invoke',
          createdAt: Date.now(),
          payload: { kind: 'plugin-debug.run' }
        }
      })
    });

    expect(response.status).toBe(200);
    expect(waitSignal?.aborted).toBe(false);

    await response.body?.cancel();

    expect(waitSignal?.aborted).toBe(true);
    expect(cancelRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-1',
        requestId: 'req-cancel-1',
        payload: {
          kind: 'plugin-debug.cancel',
          reason: 'client_aborted'
        }
      })
    );
  });

  it('aborts wait signal without publishing cancelRequest when cancelPayload is omitted', async () => {
    let waitSignal: AbortSignal | undefined;
    const cancelRequest = vi.fn(async () => undefined);
    const publishRequestAndWait = vi.fn(async (input: { signal?: AbortSignal }) => {
      waitSignal = input.signal;
      return {
        requestId: 'req-cancel-none',
        responses: {
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              await new Promise<void>((resolve) => {
                input.signal?.addEventListener('abort', () => resolve(), { once: true });
              });
              return { done: true as const, value: undefined };
            }
          })
        }
      };
    });

    const app = createConnectionGatewayApp({
      nodeId: 'node-a',
      service: {
        publishRequestAndWait,
        cancelRequest
      } as never,
      isSessionConnected: vi.fn(() => true),
      disconnectSession: vi.fn(() => false)
    });

    const response = await app.request('/internal/sessions/session-1/requests:stream', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        timeoutMs: 5_000,
        envelope: {
          protocol: 'connection-gateway.v1',
          sessionId: 'session-1',
          generation: 0,
          requestId: 'req-cancel-none',
          type: 'request',
          consumerType: 'other-consumer',
          capability: 'invoke',
          createdAt: Date.now(),
          payload: { kind: 'other.run' }
        }
      })
    });

    expect(response.status).toBe(200);
    await response.body?.cancel();

    expect(waitSignal?.aborted).toBe(true);
    expect(cancelRequest).not.toHaveBeenCalled();
  });

  it('errors the response stream cleanly without throwing on close when responses fails', async () => {
    const publishRequestAndWait = vi.fn(async () => ({
      requestId: 'req-err-1',
      responses: {
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            throw new Error('Gateway request timed out waiting for response');
          }
        })
      }
    }));

    const app = createConnectionGatewayApp({
      nodeId: 'node-a',
      service: {
        publishRequestAndWait,
        cancelRequest: vi.fn(async () => undefined)
      } as never,
      isSessionConnected: vi.fn(() => true),
      disconnectSession: vi.fn(() => false)
    });

    const response = await app.request('/internal/sessions/session-1/requests:stream', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer token',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        timeoutMs: 5_000,
        envelope: {
          protocol: 'connection-gateway.v1',
          sessionId: 'session-1',
          generation: 0,
          requestId: 'req-err-1',
          type: 'request',
          consumerType: 'plugin-debug',
          capability: 'invoke',
          createdAt: Date.now(),
          payload: { kind: 'plugin-debug.run' }
        }
      })
    });

    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    await expect(reader.read()).rejects.toThrow('Gateway request timed out waiting for response');
  });

  it('does not publish request when requests:stream arrives already aborted', async () => {
    const publishRequestAndWait = vi.fn();
    const cancelRequest = vi.fn();

    const app = createConnectionGatewayApp({
      nodeId: 'node-a',
      service: {
        publishRequestAndWait,
        cancelRequest
      } as never,
      isSessionConnected: vi.fn(() => true),
      disconnectSession: vi.fn(() => false)
    });

    const controller = new AbortController();
    controller.abort();

    const response = await app.request('/internal/sessions/session-1/requests:stream', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: 'Bearer token',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        timeoutMs: 5_000,
        envelope: {
          protocol: 'connection-gateway.v1',
          sessionId: 'session-1',
          generation: 0,
          requestId: 'req-pre-aborted',
          type: 'request',
          consumerType: 'plugin-debug',
          capability: 'invoke',
          createdAt: Date.now(),
          payload: { kind: 'plugin-debug.run' }
        }
      })
    });

    expect(response.status).toBe(499);
    expect(publishRequestAndWait).not.toHaveBeenCalled();
    expect(cancelRequest).not.toHaveBeenCalled();
  });

  it('returns 499 and propagates abort signal if client disconnects while publishRequestAndWait is pending', async () => {
    const controller = new AbortController();
    let capturedSignal: AbortSignal | undefined;
    const cancelRequest = vi.fn(async () => undefined);
    const publishRequestAndWait = vi.fn(async (input: { signal?: AbortSignal }) => {
      capturedSignal = input.signal;
      controller.abort();
      const abortError = new Error('Request aborted');
      abortError.name = 'AbortError';
      throw abortError;
    });

    const app = createConnectionGatewayApp({
      nodeId: 'node-a',
      service: {
        publishRequestAndWait,
        cancelRequest
      } as never,
      isSessionConnected: vi.fn(() => true),
      disconnectSession: vi.fn(() => false)
    });

    const response = await app.request('/internal/sessions/session-1/requests:stream', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        Authorization: 'Bearer token',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        timeoutMs: 5_000,
        cancelPayload: {
          kind: 'plugin-debug.cancel',
          reason: 'client_aborted'
        },
        envelope: {
          protocol: 'connection-gateway.v1',
          sessionId: 'session-1',
          generation: 0,
          requestId: 'req-inflight-abort',
          type: 'request',
          consumerType: 'plugin-debug',
          capability: 'invoke',
          createdAt: Date.now(),
          payload: { kind: 'plugin-debug.run' }
        }
      })
    });

    expect(response.status).toBe(499);
    expect(capturedSignal?.aborted).toBe(true);
    expect(cancelRequest).not.toHaveBeenCalled();
  });
});
