import { randomUUID } from 'node:crypto';

import type { PluginDebugConnectionPort } from '@domain/ports/plugin/plugin-debug-connection.port';
import type { PluginDebugSessionPort } from '@domain/ports/plugin/plugin-debug-session.port';
import { CONNECTION_GATEWAY_PLUGIN_DEBUG_NAMESPACE } from '@domain/value-objects/connection-gateway-debug.vo';
import { normalizeToError } from '@domain/value-objects/error.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import type { UsecaseLogger } from '@usecase/logger.port';

export type ExchangeDebugConnectionKeyInput = {
  connectionKey: string;
  now?: number;
};

export type ExchangeDebugConnectionKeyOutput = {
  gatewayUrl: string;
  transport: 'websocket';
  source: string;
  connectToken: string;
  fastgptBaseUrl: string;
  expiresAt: number;
};

type Deps = {
  pluginDebugSessionRepo: Pick<PluginDebugSessionPort, 'exchangeConnectionKey'>;
  pluginDebugConnectionStore: Pick<PluginDebugConnectionPort, 'clearBySource' | 'registerPending'>;
  gatewayCloser?: {
    close(connId: string, reason?: string): Promise<unknown>;
  };
  gatewayTokenSigner?: {
    sign(claims: {
      connId: string;
      namespace: string;
      issuedAt: number;
      expiresAt: number;
    }): string;
  };
  gatewayPublicUrl: string;
  fastgptBaseUrl: string;
  ticketTtlMs: number;
  logger: UsecaseLogger;
};

/**
 * 编排 CLI connectionKey 换取短时 connectToken：
 * 1. 校验并兑换 connectionKey；
 * 2. 清理并踢掉同调试源的旧连接（容错）；
 * 3. 在控制面注册 pending connId 并签发一次性 connectToken。
 */
export const makeExchangeDebugConnectionKeyUC =
  (deps: Deps) =>
  async (
    input: ExchangeDebugConnectionKeyInput
  ): Promise<Result<ExchangeDebugConnectionKeyOutput>> => {
    try {
      const { session } = await deps.pluginDebugSessionRepo.exchangeConnectionKey(
        input.connectionKey
      );

      await closePreviousConnection(deps, session.source).catch((error) => {
        deps.logger.warn('Close existing debug gateway connection before exchange failed', {
          tmbId: session.tmbId,
          source: session.source,
          error
        });
      });

      const now = input.now ?? Date.now();
      const ttlMs = Math.max(1, deps.ticketTtlMs);
      const expiresAt = now + ttlMs;
      const connId = randomUUID();
      await deps.pluginDebugConnectionStore.registerPending({
        connId,
        tmbId: session.tmbId,
        source: session.source,
        ttlMs,
        now
      });

      if (!deps.gatewayTokenSigner) {
        return failureResult(new Error('Gateway connect token signer is not configured'));
      }

      const connectToken = deps.gatewayTokenSigner.sign({
        connId,
        namespace: CONNECTION_GATEWAY_PLUGIN_DEBUG_NAMESPACE,
        issuedAt: now,
        expiresAt
      });

      return successResult({
        gatewayUrl: deps.gatewayPublicUrl,
        transport: 'websocket',
        source: session.source,
        connectToken,
        fastgptBaseUrl: deps.fastgptBaseUrl,
        expiresAt
      });
    } catch (error) {
      return failureResult(normalizeToError(error));
    }
  };

async function closePreviousConnection(deps: Deps, source: string): Promise<void> {
  const { previousConnId } = await deps.pluginDebugConnectionStore.clearBySource(source);
  if (previousConnId && deps.gatewayCloser) {
    await deps.gatewayCloser.close(previousConnId, 'replaced_by_new_connection');
  }
}
