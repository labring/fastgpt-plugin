import type { PluginDebugConnectionPort } from '@domain/ports/plugin/plugin-debug-connection.port';
import type { PluginDebugSessionPort } from '@domain/ports/plugin/plugin-debug-session.port';
import {
  CONNECTION_GATEWAY_PLUGIN_DEBUG_NAMESPACE,
  PluginDebugMetadataFrameSchema
} from '@domain/value-objects/connection-gateway-debug.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import type { UsecaseLogger } from '@usecase/logger.port';

export const GatewayUplinkEventErrorCode = {
  unsupportedNamespace: 'gateway_uplink.unsupported_namespace',
  connectionNotAuthorized: 'gateway_uplink.connection_not_authorized',
  unsupportedPayload: 'gateway_uplink.unsupported_payload',
  activeConnectionNotFound: 'gateway_uplink.active_connection_not_found'
} as const;
export type GatewayUplinkEventErrorCode =
  (typeof GatewayUplinkEventErrorCode)[keyof typeof GatewayUplinkEventErrorCode];

export type HandleGatewayUplinkEventInput = {
  id: string;
  kind:
    | 'inbound.connected'
    | 'inbound.disconnected'
    | 'inbound.frame'
    | 'outbound.connected'
    | 'outbound.disconnected'
    | 'outbound.frame';
  namespace: string;
  connectionId: string;
  nodeId: string;
  timestamp: number;
  payload?: unknown;
  meta?: Record<string, string>;
};

export type HandleGatewayUplinkEventOutput = { accepted: true };

type Deps = {
  pluginDebugConnectionStore: PluginDebugConnectionPort;
  pluginDebugSessionRepo?: Pick<PluginDebugSessionPort, 'get'>;
  gatewayCloser?: {
    close(connId: string, reason?: string): Promise<unknown>;
  };
  logger: UsecaseLogger;
};

/**
 * 处理 Connection Gateway 推送的 plugin-debug 上行事件：
 * - inbound.connected：校验 pending 绑定与通道状态/keyId、激活 connId 并顶替旧连接；
 * - inbound.frame：解析并落盘 plugin-debug.metadata；
 * - inbound.disconnected：按 connId 做 CAS 清理。
 */
export const makeHandleGatewayUplinkEventUC =
  ({ pluginDebugConnectionStore, pluginDebugSessionRepo, gatewayCloser, logger }: Deps) =>
  async (event: HandleGatewayUplinkEventInput): Promise<Result<HandleGatewayUplinkEventOutput>> => {
    if (event.namespace !== CONNECTION_GATEWAY_PLUGIN_DEBUG_NAMESPACE) {
      return createUplinkFailure(
        GatewayUplinkEventErrorCode.unsupportedNamespace,
        `Unsupported gateway event namespace: ${event.namespace}`
      );
    }

    if (event.kind === 'inbound.connected') {
      const verifySessionActive = async (tmbId: string, keyId?: string): Promise<boolean> => {
        if (!pluginDebugSessionRepo) {
          return true;
        }
        const session = await pluginDebugSessionRepo.get({ tmbId });
        return Boolean(
          session &&
            session.enabled &&
            session.status === 'enabled' &&
            (!keyId || session.keyId === keyId)
        );
      };

      const tryIdempotentRetry = async (): Promise<Result<HandleGatewayUplinkEventOutput> | null> => {
        const existingActive = await pluginDebugConnectionStore.getActiveByConnId?.(
          event.connectionId
        );
        if (
          !existingActive ||
          existingActive.connId !== event.connectionId ||
          !existingActive.activationEventId ||
          existingActive.activationEventId !== event.id
        ) {
          return null;
        }

        // 幂等重试仍复核通道是否被撤权或轮换，避免已吊销通道借重试重新放行。
        if (!(await verifySessionActive(existingActive.tmbId, existingActive.keyId))) {
          logger.warn('Rejected retried plugin-debug connection for revoked or rotated session', {
            connId: event.connectionId,
            tmbId: existingActive.tmbId,
            nodeId: event.nodeId
          });
          return createUplinkFailure(
            GatewayUplinkEventErrorCode.connectionNotAuthorized,
            'Debug channel has been revoked or rotated'
          );
        }

        return successResult({ accepted: true });
      };

      if (pluginDebugSessionRepo) {
        const pending = await pluginDebugConnectionStore.getPending(
          event.connectionId,
          event.timestamp
        );
        if (!pending) {
          const retryOutcome = await tryIdempotentRetry();
          if (retryOutcome) {
            return retryOutcome;
          }
          logger.warn('Rejected unapproved plugin-debug gateway connection', {
            connId: event.connectionId,
            nodeId: event.nodeId
          });
          return createUplinkFailure(
            GatewayUplinkEventErrorCode.connectionNotAuthorized,
            'Connection is not authorized for plugin-debug'
          );
        }

        // 激活前复核通道仍处于启用态且 keyId 未因 refresh/revoke 失效，防并发竞态绕过。
        if (!(await verifySessionActive(pending.tmbId, pending.keyId))) {
          logger.warn('Rejected plugin-debug connection for revoked or rotated session', {
            connId: event.connectionId,
            tmbId: pending.tmbId,
            nodeId: event.nodeId
          });
          return createUplinkFailure(
            GatewayUplinkEventErrorCode.connectionNotAuthorized,
            'Debug channel has been revoked or rotated'
          );
        }
      }

      const result = await pluginDebugConnectionStore.activate({
        connId: event.connectionId,
        activationEventId: event.id,
        now: event.timestamp
      });

      if (!result) {
        const retryOutcome = await tryIdempotentRetry();
        if (retryOutcome) {
          return retryOutcome;
        }
        logger.warn('Rejected unapproved plugin-debug gateway connection', {
          connId: event.connectionId,
          nodeId: event.nodeId
        });
        return createUplinkFailure(
          GatewayUplinkEventErrorCode.connectionNotAuthorized,
          'Connection is not authorized for plugin-debug'
        );
      }

      if (result.previousConnId && gatewayCloser) {
        void gatewayCloser
          .close(result.previousConnId, 'replaced_by_new_connection')
          .catch((error) => {
            logger.warn('Failed to evict previous debug gateway connection', {
              previousConnId: result.previousConnId,
              nextConnId: event.connectionId,
              error
            });
          });
      }

      return successResult({ accepted: true });
    }

    if (event.kind === 'inbound.frame') {
      const parsedFrame = PluginDebugMetadataFrameSchema.safeParse(event.payload);
      if (!parsedFrame.success) {
        return createUplinkFailure(
          GatewayUplinkEventErrorCode.unsupportedPayload,
          'Unsupported plugin-debug uplink frame payload'
        );
      }

      const updated = await pluginDebugConnectionStore.updateMetadata({
        connId: event.connectionId,
        metadata: {
          targets: parsedFrame.data.targets
        },
        now: event.timestamp
      });

      if (!updated) {
        return createUplinkFailure(
          GatewayUplinkEventErrorCode.activeConnectionNotFound,
          'Active debug connection not found for metadata update'
        );
      }

      return successResult({ accepted: true });
    }

    if (event.kind === 'inbound.disconnected') {
      await pluginDebugConnectionStore.deactivate({
        connId: event.connectionId
      });
      return successResult({ accepted: true });
    }

    return successResult({ accepted: true });
  };

function createUplinkFailure(code: GatewayUplinkEventErrorCode, message: string) {
  return failureResult(Object.assign(new Error(message), { code }));
}
