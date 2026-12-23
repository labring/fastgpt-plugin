import type { PluginDebugConnectionPort } from '@domain/ports/plugin/plugin-debug-connection.port';
import {
  CONNECTION_GATEWAY_PLUGIN_DEBUG_NAMESPACE,
  PluginDebugMetadataFrameSchema
} from '@domain/value-objects/connection-gateway-debug.vo';
import type { UsecaseLogger } from '@usecase/logger.port';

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

export type HandleGatewayUplinkEventOutput =
  | { accepted: true }
  | { accepted: false; status: 400 | 403 | 404; message: string };

type Deps = {
  pluginDebugConnectionStore: PluginDebugConnectionPort;
  gatewayCloser?: {
    close(connId: string, reason?: string): Promise<unknown>;
  };
  logger: UsecaseLogger;
};

/**
 * 处理 Connection Gateway 推送的 plugin-debug 上行事件：
 * - inbound.connected：校验 pending 绑定、激活 connId 并顶替旧连接；
 * - inbound.frame：解析并落盘 plugin-debug.metadata；
 * - inbound.disconnected：按 connId 做 CAS 清理。
 */
export const makeHandleGatewayUplinkEventUC =
  ({ pluginDebugConnectionStore, gatewayCloser, logger }: Deps) =>
  async (event: HandleGatewayUplinkEventInput): Promise<HandleGatewayUplinkEventOutput> => {
    if (event.namespace !== CONNECTION_GATEWAY_PLUGIN_DEBUG_NAMESPACE) {
      return {
        accepted: false,
        status: 400,
        message: `Unsupported gateway event namespace: ${event.namespace}`
      };
    }

    if (event.kind === 'inbound.connected') {
      const result = await pluginDebugConnectionStore.activate({
        connId: event.connectionId,
        now: event.timestamp
      });

      if (!result) {
        logger.warn('Rejected unapproved plugin-debug gateway connection', {
          connId: event.connectionId,
          nodeId: event.nodeId
        });
        return {
          accepted: false,
          status: 403,
          message: 'Connection is not authorized for plugin-debug'
        };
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

      return { accepted: true };
    }

    if (event.kind === 'inbound.frame') {
      const parsedFrame = PluginDebugMetadataFrameSchema.safeParse(event.payload);
      if (!parsedFrame.success) {
        return {
          accepted: false,
          status: 400,
          message: 'Unsupported plugin-debug uplink frame payload'
        };
      }

      const updated = await pluginDebugConnectionStore.updateMetadata({
        connId: event.connectionId,
        metadata: {
          targets: parsedFrame.data.targets
        },
        now: event.timestamp
      });

      if (!updated) {
        return {
          accepted: false,
          status: 404,
          message: 'Active debug connection not found for metadata update'
        };
      }

      return { accepted: true };
    }

    if (event.kind === 'inbound.disconnected') {
      await pluginDebugConnectionStore.deactivate({
        connId: event.connectionId
      });
      return { accepted: true };
    }

    return { accepted: true };
  };
