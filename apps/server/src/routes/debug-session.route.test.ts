import {
  ConnectionGatewayClient,
  HmacGatewayConnectToken
} from '@fastgpt-plugin/connection-gateway-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createError } from '@domain/value-objects/error.vo';
import { successResult } from '@domain/value-objects/result.vo';
import { ErrorCode } from '@infrastructure/errors/error.registry';
import { getLogger, mod } from '@infrastructure/logger';
import { InMemoryPluginDebugConnectionStore } from '@infrastructure/plugin/debug-connection.store';

import { makeDebugSessionRoute } from './debug-session.route';

describe('debug session route', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not expose debug plugins when gateway connection is not alive', async () => {
    const store = new InMemoryPluginDebugConnectionStore();
    await store.registerPending({
      connId: 'gateway-conn-a',
      tmbId: 'tmb-1',
      source: 'debug:tmbId:tmb-1',
      ttlMs: 60_000
    });
    await store.activate({ connId: 'gateway-conn-a' });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('not found', { status: 404 }));
    const pluginList = vi.fn(async () =>
      successResult([
        {
          pluginId: 'dailyHot',
          version: '0.1.1',
          etag: 'debug-etag',
          type: 'tool',
          name: { en: 'Daily Hot', 'zh-CN': 'Daily Hot' },
          icon: '',
          description: { en: 'Daily hot', 'zh-CN': 'Daily hot' },
          tags: ['tools'],
          source: 'debug:tmbId:tmb-1'
        }
      ])
    );
    const app = makeDebugSessionRoute({
      remoteDebugEnabled: true,
      gatewayClient: new ConnectionGatewayClient({
        baseUrl: 'http://localhost:3010',
        authToken: 'token'
      }),
      gatewayTokenSigner: new HmacGatewayConnectToken('test-secret'),
      pluginDebugConnectionStore: store,
      pluginDebugSessionRepo: {
        get: vi.fn(async () => ({
          tmbId: 'tmb-1',
          source: 'debug:tmbId:tmb-1',
          status: 'enabled',
          enabled: true,
          keyId: 'key-id',
          connectionKeyHash: 'connection-key-hash',
          createdAt: 1,
          updatedAt: 1
        }))
      } as never,
      pluginRepo: {
        list: pluginList
      } as never
    });

    const response = await app.request('/plugin/debug-sessions/tmb-1');
    const payload = await response.json();

    expect(response.status).toBe(200);
    expect(pluginList).not.toHaveBeenCalled();
    expect(payload).toMatchObject({
      data: {
        status: 'enabled',
        plugins: [],
        gateway: {
          sessionId: 'gateway-conn-a',
          ownerAlive: false,
          mailboxLag: 0
        }
      }
    });
  });

  it('closes existing gateway connection and registers pending connId before exchanging a connection key', async () => {
    const store = new InMemoryPluginDebugConnectionStore();
    await store.registerPending({
      connId: 'gateway-conn-old',
      tmbId: 'tmb-1',
      source: 'debug:tmbId:tmb-1',
      ttlMs: 60_000
    });
    await store.activate({ connId: 'gateway-conn-old' });

    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ data: { closed: true } }));
    const app = makeDebugSessionRoute({
      remoteDebugEnabled: true,
      gatewayClient: new ConnectionGatewayClient({
        baseUrl: 'http://localhost:3010',
        authToken: 'token'
      }),
      gatewayTokenSigner: new HmacGatewayConnectToken('test-secret'),
      gatewayPublicUrl: 'ws://localhost:3011/connection-gateway/v1',
      debugTicketTtlMs: 90_000,
      pluginDebugConnectionStore: store,
      pluginDebugSessionRepo: {
        exchangeConnectionKey: vi.fn(async () => ({
          session: {
            tmbId: 'tmb-1',
            source: 'debug:tmbId:tmb-1',
            status: 'enabled',
            enabled: true,
            keyId: 'key-id',
            connectionKeyHash: 'connection-key-hash',
            createdAt: 1,
            updatedAt: 1
          }
        }))
      } as never,
      pluginRepo: {
        list: vi.fn(async () => successResult([]))
      } as never
    });

    const response = await app.request('/plugin/debug-sessions/connection-key:exchange', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        connectionKey: 'connection-key'
      })
    });

    expect(response.status).toBe(200);
    const payload = (await response.json()) as { data: { expiresAt: number } };
    const remainingMs = payload.data.expiresAt - Date.now();
    expect(remainingMs).toBeGreaterThan(80_000);
    expect(remainingMs).toBeLessThanOrEqual(90_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3010/internal/connections/gateway-conn-old',
      expect.objectContaining({
        method: 'DELETE',
        headers: expect.objectContaining({
          Authorization: 'Bearer token'
        })
      })
    );
  });

  it('fails debug session APIs when remote debug is disabled', async () => {
    const create = vi.fn();
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const app = makeDebugSessionRoute({
      remoteDebugEnabled: false,
      pluginDebugConnectionStore: new InMemoryPluginDebugConnectionStore(),
      pluginDebugSessionRepo: {
        create
      } as never,
      pluginRepo: {
        list: vi.fn(async () => successResult([]))
      } as never
    });

    const response = await app.request('/plugin/debug-sessions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        tmbId: 'tmb-1'
      })
    });
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error.code).toBe('plugin.remote_debug_disabled');
    expect(create).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'not found',
      code: ErrorCode.pluginDebugConnectionKeyNotFound
    },
    {
      label: 'disabled',
      code: ErrorCode.pluginDebugConnectionKeyDisabled
    }
  ])('returns 404 without logging an error when connection key is $label', async ({ code }) => {
    const pluginLogger = getLogger(mod.plugin);
    const warnSpy = vi.spyOn(pluginLogger, 'warn');
    const errorSpy = vi.spyOn(pluginLogger, 'error');
    const app = makeDebugSessionRoute({
      remoteDebugEnabled: true,
      gatewayClient: new ConnectionGatewayClient({
        baseUrl: 'http://localhost:3010',
        authToken: 'token'
      }),
      gatewayTokenSigner: new HmacGatewayConnectToken('test-secret'),
      gatewayPublicUrl: 'ws://localhost:3011/connection-gateway/v1',
      pluginDebugConnectionStore: new InMemoryPluginDebugConnectionStore(),
      pluginDebugSessionRepo: {
        exchangeConnectionKey: vi.fn(async () => {
          throw createError(code);
        })
      } as never,
      pluginRepo: {
        list: vi.fn(async () => successResult([]))
      } as never
    });

    const response = await app.request('/plugin/debug-sessions/connection-key:exchange', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        connectionKey: 'missing-key'
      })
    });
    const payload = await response.json();

    expect(response.status).toBe(404);
    expect(payload.error.code).toBe(code);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Exchange debug channel connection key failed'),
      expect.objectContaining({ error: expect.any(Error) })
    );
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('returns 500 and logs an error when exchangeConnectionKey fails unexpectedly', async () => {
    const pluginLogger = getLogger(mod.plugin);
    const errorSpy = vi.spyOn(pluginLogger, 'error');
    const app = makeDebugSessionRoute({
      remoteDebugEnabled: true,
      gatewayClient: new ConnectionGatewayClient({
        baseUrl: 'http://localhost:3010',
        authToken: 'token'
      }),
      gatewayTokenSigner: new HmacGatewayConnectToken('test-secret'),
      gatewayPublicUrl: 'ws://localhost:3011/connection-gateway/v1',
      pluginDebugConnectionStore: new InMemoryPluginDebugConnectionStore(),
      pluginDebugSessionRepo: {
        exchangeConnectionKey: vi.fn(async () => {
          throw new Error('Redis connection refused');
        })
      } as never,
      pluginRepo: {
        list: vi.fn(async () => successResult([]))
      } as never
    });

    const response = await app.request('/plugin/debug-sessions/connection-key:exchange', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        connectionKey: 'valid-key'
      })
    });

    expect(response.status).toBe(500);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Exchange debug channel connection key failed'),
      expect.objectContaining({ error: expect.any(Error) })
    );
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
