import type { DebugPluginMetadataBundle } from '@domain/value-objects/connection-gateway-debug.vo';

export type PluginDebugActiveConnection = {
  connId: string;
  tmbId: string;
  source: string;
  connectedAt: number;
  updatedAt: number;
  metadata?: DebugPluginMetadataBundle;
};

export interface PluginDebugConnectionPort {
  registerPending(input: {
    connId: string;
    tmbId: string;
    source: string;
    ttlMs: number;
    now?: number;
  }): Promise<void>;

  activate(input: {
    connId: string;
    now?: number;
  }): Promise<{ active: PluginDebugActiveConnection; previousConnId?: string } | null>;

  updateMetadata(input: {
    connId: string;
    metadata: DebugPluginMetadataBundle;
    now?: number;
  }): Promise<boolean>;

  getActiveBySource(source: string): Promise<PluginDebugActiveConnection | null>;

  deactivate(input: { connId: string }): Promise<boolean>;

  clearBySource(source: string): Promise<{ previousConnId?: string }>;
}

export type DebugConnectionLivenessChecker = (
  connId: string,
  signal?: AbortSignal
) => Promise<{ connected: boolean } | null>;

export type ResolvedDebugConnection = {
  active: PluginDebugActiveConnection;
  ownerAlive: boolean;
};

/**
 * 统一查询调试源的活跃连接并通过 Gateway 探测实时存活态，供状态接口、插件叠加仓库与运行时复用。
 */
export async function resolveDebugConnectionState(input: {
  source: string;
  debugConnectionStore: Pick<PluginDebugConnectionPort, 'getActiveBySource'>;
  getConnection?: DebugConnectionLivenessChecker;
  signal?: AbortSignal;
  swallowGatewayError?: boolean;
}): Promise<ResolvedDebugConnection | null> {
  const active = await input.debugConnectionStore.getActiveBySource(input.source);
  if (!active) {
    return null;
  }

  if (!input.getConnection) {
    return { active, ownerAlive: false };
  }

  const status = input.swallowGatewayError
    ? await input.getConnection(active.connId, input.signal).catch(() => null)
    : await input.getConnection(active.connId, input.signal);

  return {
    active,
    ownerAlive: status?.connected === true
  };
}
