import { describe, expect, it, vi } from 'vitest';

import { PluginTypeEnum } from '@domain/entities/plugin.entity';
import type { PluginDebugConnectionPort } from '@domain/ports/plugin/plugin-debug-connection.port';
import type { UsecaseLogger } from '@usecase/logger.port';

import {
  GatewayUplinkEventErrorCode,
  makeHandleGatewayUplinkEventUC
} from './handle-gateway-uplink-event.uc';

function makeLogger(): UsecaseLogger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  };
}

function makeStore(): PluginDebugConnectionPort {
  return {
    registerPending: vi.fn(async () => {}),
    getPending: vi.fn(async () => null),
    activate: vi.fn(async () => null),
    updateMetadata: vi.fn(async () => true),
    getActiveBySource: vi.fn(async () => null),
    getActiveByConnId: vi.fn(async () => null),
    touchActive: vi.fn(async () => true),
    deactivate: vi.fn(async () => true),
    clearBySource: vi.fn(async () => ({}))
  };
}

describe('makeHandleGatewayUplinkEventUC', () => {
  it('returns failure Result with unsupportedNamespace for non plugin-debug namespaces', async () => {
    const store = makeStore();
    const uc = makeHandleGatewayUplinkEventUC({
      pluginDebugConnectionStore: store,
      logger: makeLogger()
    });

    const [data, err] = await uc({
      id: 'evt-1',
      kind: 'inbound.connected',
      namespace: 'im-feishu',
      connectionId: 'c1',
      nodeId: 'n1',
      timestamp: 1000
    });

    expect(data).toBeNull();
    expect(err?.code).toBe(GatewayUplinkEventErrorCode.unsupportedNamespace);
    expect(store.activate).not.toHaveBeenCalled();
  });

  it('activates approved connections and evicts previous connId via gatewayCloser', async () => {
    const store = makeStore();
    vi.mocked(store.activate).mockResolvedValueOnce({
      active: {
        connId: 'c2',
        tmbId: 't1',
        source: 'debug:tmbId:t1',
        connectedAt: 1000,
        updatedAt: 1000
      },
      previousConnId: 'c1'
    });
    const gatewayCloser = { close: vi.fn(async () => ({ closed: true })) };
    const uc = makeHandleGatewayUplinkEventUC({
      pluginDebugConnectionStore: store,
      gatewayCloser,
      logger: makeLogger()
    });

    const [data, err] = await uc({
      id: 'evt-2',
      kind: 'inbound.connected',
      namespace: 'plugin-debug',
      connectionId: 'c2',
      nodeId: 'n1',
      timestamp: 1000
    });

    expect(err).toBeNull();
    expect(data).toEqual({ accepted: true });
    expect(gatewayCloser.close).toHaveBeenCalledWith('c1', 'replaced_by_new_connection');
  });

  it('rejects unapproved connections with connectionNotAuthorized Result', async () => {
    const store = makeStore();
    const logger = makeLogger();
    const uc = makeHandleGatewayUplinkEventUC({
      pluginDebugConnectionStore: store,
      logger
    });

    const [data, err] = await uc({
      id: 'evt-3',
      kind: 'inbound.connected',
      namespace: 'plugin-debug',
      connectionId: 'c-bad',
      nodeId: 'n1',
      timestamp: 1000
    });

    expect(data).toBeNull();
    expect(err?.code).toBe(GatewayUplinkEventErrorCode.connectionNotAuthorized);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('validates metadata frame payload and handles activeConnectionNotFound', async () => {
    const store = makeStore();
    const uc = makeHandleGatewayUplinkEventUC({
      pluginDebugConnectionStore: store,
      logger: makeLogger()
    });

    const [badData, badErr] = await uc({
      id: 'evt-4',
      kind: 'inbound.frame',
      namespace: 'plugin-debug',
      connectionId: 'c1',
      nodeId: 'n1',
      timestamp: 1000,
      payload: { kind: 'unknown' }
    });
    expect(badData).toBeNull();
    expect(badErr?.code).toBe(GatewayUplinkEventErrorCode.unsupportedPayload);

    vi.mocked(store.updateMetadata).mockResolvedValueOnce(false);
    const [missData, missErr] = await uc({
      id: 'evt-5',
      kind: 'inbound.frame',
      namespace: 'plugin-debug',
      connectionId: 'c-missing',
      nodeId: 'n1',
      timestamp: 1000,
      payload: {
        kind: 'plugin-debug.metadata',
        targets: [
          {
            source: 'debug:tmbId:t1',
            pluginId: 'demo',
            version: '0.1.0',
            type: PluginTypeEnum.tool,
            name: 'Demo',
            description: 'Demo',
            isToolSet: false,
            tools: []
          }
        ]
      }
    });
    expect(missData).toBeNull();
    expect(missErr?.code).toBe(GatewayUplinkEventErrorCode.activeConnectionNotFound);
  });

  it('deactivates connection on inbound.disconnected', async () => {
    const store = makeStore();
    const uc = makeHandleGatewayUplinkEventUC({
      pluginDebugConnectionStore: store,
      logger: makeLogger()
    });

    const [data, err] = await uc({
      id: 'evt-6',
      kind: 'inbound.disconnected',
      namespace: 'plugin-debug',
      connectionId: 'c1',
      nodeId: 'n1',
      timestamp: 2000
    });

    expect(err).toBeNull();
    expect(data).toEqual({ accepted: true });
    expect(store.deactivate).toHaveBeenCalledWith({ connId: 'c1' });
  });

  it('rejects inbound.connected before activation when session was revoked or keyId rotated', async () => {
    const store = makeStore();
    vi.mocked(store.getPending).mockResolvedValue({
      connId: 'c-stale',
      tmbId: 't1',
      source: 'debug:tmbId:t1',
      keyId: 'key-old',
      expiresAt: 10_000
    });

    const getSession = vi.fn();
    const uc = makeHandleGatewayUplinkEventUC({
      pluginDebugConnectionStore: store,
      pluginDebugSessionRepo: { get: getSession },
      logger: makeLogger()
    });

    // Case 1: session revoked (status = disconnected)
    getSession.mockResolvedValueOnce({
      tmbId: 't1',
      source: 'debug:tmbId:t1',
      status: 'disconnected',
      enabled: true,
      keyId: 'key-old',
      connectionKeyHash: 'h1',
      createdAt: 1,
      updatedAt: 2
    });
    const [revokedData, revokedErr] = await uc({
      id: 'evt-revoked',
      kind: 'inbound.connected',
      namespace: 'plugin-debug',
      connectionId: 'c-stale',
      nodeId: 'n1',
      timestamp: 2000
    });
    expect(revokedData).toBeNull();
    expect(revokedErr?.code).toBe(GatewayUplinkEventErrorCode.connectionNotAuthorized);
    expect(store.activate).not.toHaveBeenCalled();

    // Case 2: keyId rotated via refresh
    getSession.mockResolvedValueOnce({
      tmbId: 't1',
      source: 'debug:tmbId:t1',
      status: 'enabled',
      enabled: true,
      keyId: 'key-new',
      connectionKeyHash: 'h2',
      createdAt: 1,
      updatedAt: 3
    });
    const [rotatedData, rotatedErr] = await uc({
      id: 'evt-rotated',
      kind: 'inbound.connected',
      namespace: 'plugin-debug',
      connectionId: 'c-stale',
      nodeId: 'n1',
      timestamp: 2000
    });
    expect(rotatedData).toBeNull();
    expect(rotatedErr?.code).toBe(GatewayUplinkEventErrorCode.connectionNotAuthorized);
    expect(store.activate).not.toHaveBeenCalled();
  });

  it('treats retried inbound.connected with the same event id as idempotent while rejecting replays and revoked retries', async () => {
    const store = makeStore();
    const getSession = vi.fn(async () => ({
      tmbId: 't1',
      source: 'debug:tmbId:t1',
      status: 'enabled' as const,
      enabled: true,
      keyId: 'key-1',
      connectionKeyHash: 'h1',
      createdAt: 1,
      updatedAt: 2
    }));
    const uc = makeHandleGatewayUplinkEventUC({
      pluginDebugConnectionStore: store,
      pluginDebugSessionRepo: { get: getSession },
      logger: makeLogger()
    });

    // Pending was already consumed on attempt 1, active connection holds activationEventId = 'evt-idem-1'
    vi.mocked(store.getPending).mockResolvedValue(null);
    vi.mocked(store.getActiveByConnId!).mockResolvedValue({
      connId: 'c-idem',
      tmbId: 't1',
      source: 'debug:tmbId:t1',
      keyId: 'key-1',
      activationEventId: 'evt-idem-1',
      connectedAt: 1000,
      updatedAt: 1000
    });

    // 1. Same event.id -> idempotent accept!
    const [okData, okErr] = await uc({
      id: 'evt-idem-1',
      kind: 'inbound.connected',
      namespace: 'plugin-debug',
      connectionId: 'c-idem',
      nodeId: 'n1',
      timestamp: 1000
    });
    expect(okErr).toBeNull();
    expect(okData).toEqual({ accepted: true });

    // 2. Different event.id (token replay from another node/attempt) -> rejected!
    const [replayData, replayErr] = await uc({
      id: 'evt-different-replay',
      kind: 'inbound.connected',
      namespace: 'plugin-debug',
      connectionId: 'c-idem',
      nodeId: 'n2',
      timestamp: 1001
    });
    expect(replayData).toBeNull();
    expect(replayErr?.code).toBe(GatewayUplinkEventErrorCode.connectionNotAuthorized);

    // 3. Same event.id after channel key rotated -> rejected!
    getSession.mockResolvedValueOnce({
      tmbId: 't1',
      source: 'debug:tmbId:t1',
      status: 'enabled',
      enabled: true,
      keyId: 'key-rotated',
      connectionKeyHash: 'h2',
      createdAt: 1,
      updatedAt: 3
    });
    const [revokedRetryData, revokedRetryErr] = await uc({
      id: 'evt-idem-1',
      kind: 'inbound.connected',
      namespace: 'plugin-debug',
      connectionId: 'c-idem',
      nodeId: 'n1',
      timestamp: 1002
    });
    expect(revokedRetryData).toBeNull();
    expect(revokedRetryErr?.code).toBe(GatewayUplinkEventErrorCode.connectionNotAuthorized);
  });
});
