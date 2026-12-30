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
  debugConnectionStore: Pick<PluginDebugConnectionPort, 'getActiveBySource'> &
    Partial<Pick<PluginDebugConnectionPort, 'touchActive'>>;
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

  const ownerAlive = status?.connected === true;
  if (ownerAlive) {
    // 确认网关连接存活后滑动续期控制面活跃连接 TTL，防止长调试会话无热更新时静默过期。
    void input.debugConnectionStore.touchActive?.({ connId: active.connId }).catch(() => {});
  }

  return {
    active,
    ownerAlive
  };
}
