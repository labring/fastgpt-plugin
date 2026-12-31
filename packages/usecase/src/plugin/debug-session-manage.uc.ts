import type { PluginDebugConnectionPort } from '@domain/ports/plugin/plugin-debug-connection.port';
import type {
  CreatePluginDebugSessionOutput,
  PluginDebugSessionPort
} from '@domain/ports/plugin/plugin-debug-session.port';
import { normalizeToError } from '@domain/value-objects/error.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import type { UsecaseLogger } from '@usecase/logger.port';

export type DebugGatewayCloser = {
  close(connId: string, reason?: string): Promise<unknown>;
};

/**
 * 清理指定调试源的控制面活跃连接与未消费 pending 令牌，并通知 Gateway 踢掉旧连接。
 */
export async function closeActiveDebugConnectionBySource(
  deps: {
    pluginDebugConnectionStore: Pick<PluginDebugConnectionPort, 'clearBySource'>;
    gatewayCloser?: DebugGatewayCloser;
  },
  source: string,
  reason: string
): Promise<void> {
  const { previousConnId } = await deps.pluginDebugConnectionStore.clearBySource(source);
  if (previousConnId && deps.gatewayCloser) {
    await deps.gatewayCloser.close(previousConnId, reason);
  }
}

/**
 * 创建或重新启用指定 tmbId 的远程调试通道。
 */
export const makeCreateDebugChannelUC =
  (deps: { pluginDebugSessionRepo: Pick<PluginDebugSessionPort, 'create'> }) =>
  async (input: { tmbId: string }): Promise<Result<CreatePluginDebugSessionOutput>> => {
    try {
      const created = await deps.pluginDebugSessionRepo.create({ tmbId: input.tmbId });
      return successResult(created);
    } catch (error) {
      return failureResult(normalizeToError(error));
    }
  };

/**
 * 刷新指定 tmbId 的连接密钥，并清理/关闭同调试源的旧连接与未消费 pending 令牌。
 */
export const makeRefreshDebugChannelKeyUC =
  (deps: {
    pluginDebugSessionRepo: Pick<PluginDebugSessionPort, 'refresh'>;
    pluginDebugConnectionStore: Pick<PluginDebugConnectionPort, 'clearBySource'>;
    gatewayCloser?: DebugGatewayCloser;
    logger: UsecaseLogger;
  }) =>
  async (input: { tmbId: string }): Promise<Result<CreatePluginDebugSessionOutput>> => {
    try {
      const refreshed = await deps.pluginDebugSessionRepo.refresh({ tmbId: input.tmbId });

      await closeActiveDebugConnectionBySource(
        deps,
        refreshed.session.source,
        'connection_key_refreshed'
      ).catch((error) => {
        deps.logger.warn('Close refreshed debug gateway connection failed', {
          tmbId: refreshed.session.tmbId,
          source: refreshed.session.source,
          error
        });
      });

      return successResult(refreshed);
    } catch (error) {
      return failureResult(normalizeToError(error));
    }
  };

/**
 * 停用指定 tmbId 的远程调试通道，并清理/关闭同调试源的旧连接与未消费 pending 令牌。
 */
export const makeRevokeDebugChannelUC =
  (deps: {
    pluginDebugSessionRepo: Pick<PluginDebugSessionPort, 'revoke'>;
    pluginDebugConnectionStore: Pick<PluginDebugConnectionPort, 'clearBySource'>;
    gatewayCloser?: DebugGatewayCloser;
    logger: UsecaseLogger;
  }) =>
  async (input: { tmbId: string }): Promise<Result<{ revoked: boolean }>> => {
    try {
      const session = await deps.pluginDebugSessionRepo.revoke({ tmbId: input.tmbId });

      if (session) {
        await closeActiveDebugConnectionBySource(deps, session.source, 'session_revoked').catch(
          (error) => {
            deps.logger.warn('Close revoked debug gateway connection failed', {
              tmbId: session.tmbId,
              source: session.source,
              error
            });
          }
        );
      }

      return successResult({ revoked: Boolean(session) });
    } catch (error) {
      return failureResult(normalizeToError(error));
    }
  };
