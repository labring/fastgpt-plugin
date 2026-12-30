import { describe, expect, it, vi } from 'vitest';

import { successResult } from '@domain/value-objects/result.vo';
import type { UsecaseLogger } from '@usecase/logger.port';

import { makeExchangeDebugConnectionKeyUC } from './debug-session-exchange.uc';
import {
  makeCreateDebugChannelUC,
  makeRefreshDebugChannelKeyUC,
  makeRevokeDebugChannelUC
} from './debug-session-manage.uc';
import {
  DebugChannelStatusErrorCode,
  makeGetDebugChannelStatusUC
} from './debug-session-status.uc';

function makeLogger(): UsecaseLogger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  };
}

describe('debug-session usecases', () => {
  it('exchanges connectionKey, evicts old connection, registers pending with configured ticketTtlMs, and signs token', async () => {
    const clearBySource = vi.fn(async () => ({ previousConnId: 'old-conn' }));
    const registerPending = vi.fn(async () => {});
    const gatewayCloser = { close: vi.fn(async () => ({ closed: true })) };
    const sign = vi.fn(() => 'signed-connect-token');

    const uc = makeExchangeDebugConnectionKeyUC({
      pluginDebugSessionRepo: {
        exchangeConnectionKey: vi.fn(async () => ({
          session: {
            tmbId: 'tmb-1',
            source: 'debug:tmbId:tmb-1',
            status: 'enabled' as const,
            enabled: true,
            keyId: 'k1',
            connectionKeyHash: 'h1',
            createdAt: 1,
            updatedAt: 1
          }
        }))
      },
      pluginDebugConnectionStore: { clearBySource, registerPending },
      gatewayCloser,
      gatewayTokenSigner: { sign },
      gatewayPublicUrl: 'wss://gw.example.com/connection-gateway/v1',
      fastgptBaseUrl: 'https://fastgpt.example.com',
      ticketTtlMs: 45_000,
      logger: makeLogger()
    });

    const [result, err] = await uc({ connectionKey: 'ck-1', now: 100_000 });
    expect(err).toBeNull();
    expect(result).toEqual({
      gatewayUrl: 'wss://gw.example.com/connection-gateway/v1',
      transport: 'websocket',
      source: 'debug:tmbId:tmb-1',
      connectToken: 'signed-connect-token',
      fastgptBaseUrl: 'https://fastgpt.example.com',
      expiresAt: 145_000
    });
    expect(gatewayCloser.close).toHaveBeenCalledWith('old-conn', 'replaced_by_new_connection');
    expect(registerPending).toHaveBeenCalledWith(
      expect.objectContaining({
        tmbId: 'tmb-1',
        source: 'debug:tmbId:tmb-1',
        keyId: 'k1',
        ttlMs: 45_000,
        now: 100_000
      })
    );
    expect(sign).toHaveBeenCalledWith(
      expect.objectContaining({
        namespace: 'plugin-debug',
        issuedAt: 100_000,
        expiresAt: 145_000
      })
    );
  });

  it('returns notFound failure when channel does not exist, and lists plugins only when ownerAlive', async () => {
    const pluginRepo = {
      list: vi.fn(async () =>
        successResult([
          {
            pluginId: 'demo',
            version: '0.1.0',
            etag: 'e1',
            type: 'tool' as const,
            name: { en: 'Demo', 'zh-CN': 'Demo' },
            icon: '',
            description: { en: 'Demo', 'zh-CN': 'Demo' },
            tags: ['tools' as const],
            source: 'debug:tmbId:tmb-1'
          }
        ])
      )
    };

    const getSession = vi.fn();
    const getActiveBySource = vi.fn();
    const getGatewayConnection = vi.fn();

    const uc = makeGetDebugChannelStatusUC({
      pluginDebugSessionRepo: { get: getSession },
      pluginDebugConnectionStore: { getActiveBySource },
      pluginRepo,
      getGatewayConnection,
      logger: makeLogger()
    });

    getSession.mockResolvedValueOnce(null);
    const [missingData, missingErr] = await uc({ tmbId: 'missing' });
    expect(missingData).toBeNull();
    expect(missingErr?.code).toBe(DebugChannelStatusErrorCode.notFound);

    const session = {
      tmbId: 'tmb-1',
      source: 'debug:tmbId:tmb-1',
      status: 'enabled' as const,
      enabled: true,
      keyId: 'k1',
      connectionKeyHash: 'h1',
      createdAt: 1,
      updatedAt: 1
    };

    getSession.mockResolvedValueOnce(session);
    getActiveBySource.mockResolvedValueOnce({
      connId: 'c1',
      tmbId: 'tmb-1',
      source: 'debug:tmbId:tmb-1',
      connectedAt: 1,
      updatedAt: 1
    });
    getGatewayConnection.mockResolvedValueOnce({ connected: true });

    const [liveData, liveErr] = await uc({ tmbId: 'tmb-1' });
    expect(liveErr).toBeNull();
    expect(liveData?.gatewayView).toEqual({
      sessionId: 'c1',
      ownerAlive: true,
      mailboxLag: 0
    });
    expect(liveData?.plugins).toHaveLength(1);
    expect(pluginRepo.list).toHaveBeenCalledWith({ sources: ['debug:tmbId:tmb-1'] });
  });

  it('creates, refreshes, and revokes debug channels via dedicated usecases and closes old connections', async () => {
    const session = {
      tmbId: 'tmb-2',
      source: 'debug:tmbId:tmb-2',
      status: 'enabled' as const,
      enabled: true,
      keyId: 'k-2',
      connectionKeyHash: 'h-2',
      createdAt: 1,
      updatedAt: 2
    };
    const clearBySource = vi.fn(async () => ({ previousConnId: 'conn-old' }));
    const gatewayCloser = { close: vi.fn(async () => ({ closed: true })) };
    const logger = makeLogger();

    const createUC = makeCreateDebugChannelUC({
      pluginDebugSessionRepo: {
        create: vi.fn(async () => ({ session, connectionKey: 'ck-init' }))
      }
    });
    const [created, createErr] = await createUC({ tmbId: 'tmb-2' });
    expect(createErr).toBeNull();
    expect(created).toEqual({ session, connectionKey: 'ck-init' });

    const refreshUC = makeRefreshDebugChannelKeyUC({
      pluginDebugSessionRepo: {
        refresh: vi.fn(async () => ({ session, connectionKey: 'ck-refreshed' }))
      },
      pluginDebugConnectionStore: { clearBySource },
      gatewayCloser,
      logger
    });
    const [refreshed, refreshErr] = await refreshUC({ tmbId: 'tmb-2' });
    expect(refreshErr).toBeNull();
    expect(refreshed?.connectionKey).toBe('ck-refreshed');
    expect(clearBySource).toHaveBeenCalledWith('debug:tmbId:tmb-2');
    expect(gatewayCloser.close).toHaveBeenCalledWith('conn-old', 'connection_key_refreshed');

    const revokeUC = makeRevokeDebugChannelUC({
      pluginDebugSessionRepo: {
        revoke: vi.fn(async () => ({ ...session, status: 'disconnected' as const }))
      },
      pluginDebugConnectionStore: { clearBySource },
      gatewayCloser,
      logger
    });
    const [revoked, revokeErr] = await revokeUC({ tmbId: 'tmb-2' });
    expect(revokeErr).toBeNull();
    expect(revoked).toEqual({ revoked: true });
    expect(gatewayCloser.close).toHaveBeenCalledWith('conn-old', 'session_revoked');
  });
});
