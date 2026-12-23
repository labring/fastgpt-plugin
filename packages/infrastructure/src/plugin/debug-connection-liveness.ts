import type {
  DebugConnectionLivenessChecker,
  PluginDebugConnectionPort,
  ResolvedDebugConnection
} from '@domain/ports/plugin/plugin-debug-connection.port';

/**
 * 查询调试源的活跃连接并通过 Gateway 探测实时存活态，供基础设施层的调试仓库与运行时驱动复用。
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
