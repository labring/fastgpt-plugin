import type {
  DebugConnectionLivenessChecker,
  PluginDebugConnectionPort
} from '@domain/ports/plugin/plugin-debug-connection.port';
import type { PluginDebugSessionPort } from '@domain/ports/plugin/plugin-debug-session.port';
import type { PluginListOutputType, PluginRepoPort } from '@domain/ports/plugin/plugin-repo.port';
import type { PluginDebugSession } from '@domain/value-objects/plugin-debug-session.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import type { UsecaseLogger } from '@usecase/logger.port';

export const DebugChannelStatusErrorCode = {
  notFound: 'plugin_debug_channel.not_found'
} as const;

export type GatewayStatusCompatView = {
  sessionId: string;
  ownerAlive: boolean;
  mailboxLag: number;
};

export type DebugChannelStatusOutput = {
  session: PluginDebugSession;
  gatewayView: GatewayStatusCompatView | null;
  plugins: PluginListOutputType;
};

type Deps = {
  pluginDebugSessionRepo: Pick<PluginDebugSessionPort, 'get'>;
  pluginDebugConnectionStore: Pick<PluginDebugConnectionPort, 'getActiveBySource'> &
    Partial<Pick<PluginDebugConnectionPort, 'touchActive'>>;
  pluginRepo: Pick<PluginRepoPort, 'list'>;
  getGatewayConnection?: DebugConnectionLivenessChecker;
  logger: UsecaseLogger;
};

/**
 * 查询指定 tmbId 的调试通道实时状态：校验通道存在、探测 Gateway 连接存活并在存活时列出调试插件。
 */
export const makeGetDebugChannelStatusUC =
  (deps: Deps) =>
  async (input: { tmbId: string }): Promise<Result<DebugChannelStatusOutput>> => {
    const session = await deps.pluginDebugSessionRepo.get({ tmbId: input.tmbId });
    if (!session) {
      return failureResult(
        Object.assign(new Error('Debug channel not found'), {
          code: DebugChannelStatusErrorCode.notFound
        })
      );
    }

    const active = await deps.pluginDebugConnectionStore.getActiveBySource(session.source);
    const ownerAlive = active
      ? (await deps.getGatewayConnection?.(active.connId).catch(() => null))?.connected === true
      : false;
    if (active && ownerAlive) {
      void deps.pluginDebugConnectionStore.touchActive?.({ connId: active.connId }).catch(() => {});
    }

    const gatewayView: GatewayStatusCompatView | null = active
      ? {
          sessionId: active.connId,
          ownerAlive,
          // 过渡期兼容 FastGPT GetPluginDebugChannelResponseSchema，固定返回 0。
          mailboxLag: 0
        }
      : null;

    let plugins: PluginListOutputType = [];
    if (ownerAlive) {
      const [listed, error] = await deps.pluginRepo.list({ sources: [session.source] });
      if (error) {
        deps.logger.warn('List debug channel plugins failed', { source: session.source, error });
      } else {
        plugins = listed;
      }
    }

    return successResult({
      session,
      gatewayView,
      plugins
    });
  };
