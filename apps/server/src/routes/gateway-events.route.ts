import {
  ConnectionGatewayClient,
  GatewayUplinkEventSchema
} from '@fastgpt-plugin/connection-gateway-protocol';
import z from 'zod';

import type { PluginDebugConnectionPort } from '@domain/ports/plugin/plugin-debug-connection.port';
import {
  CONNECTION_GATEWAY_PLUGIN_DEBUG_NAMESPACE,
  PluginDebugMetadataFrameSchema
} from '@domain/value-objects/connection-gateway-debug.vo';
import { serverEnv } from '@infrastructure/env';
import { createBearerHonoAuthMiddleware } from '@infrastructure/hono/middleware/auth';
import { createOpenAPIHono, createRoute, R } from '@infrastructure/hono/utils/response';
import { getLogger, mod } from '@infrastructure/logger';

export type GatewayEventsRouteDeps = {
  pluginDebugConnectionStore: PluginDebugConnectionPort;
  gatewayClient?: Pick<ConnectionGatewayClient, 'close'>;
  gatewayAuthToken?: string;
};

/**
 * 接收 Connection Gateway HttpUplinkSink 推送的上行事件：
 * - inbound.connected：校验 pending 绑定并激活 connId，同时顶替同 source 旧连接；
 * - inbound.frame：处理 plugin-debug.metadata 帧，落盘至 plugin-server 本地 Redis；
 * - inbound.disconnected：按 connId 做 CAS 清理。
 */
export const makeGatewayEventsRoute = (deps: GatewayEventsRouteDeps) => {
  const route = createOpenAPIHono();
  const logger = getLogger(mod.plugin);
  const authToken = deps.gatewayAuthToken ?? serverEnv.CONNECTION_GATEWAY_AUTH_TOKEN ?? '';

  if (authToken) {
    route.use('/internal/connection-gateway/*', createBearerHonoAuthMiddleware(authToken));
  }

  route.openapi(
    createRoute({
      method: 'post',
      path: '/internal/connection-gateway/events',
      summary: 'Receive uplink events from Connection Gateway',
      tags: ['connection-gateway'],
      request: {
        body: {
          content: {
            'application/json': {
              schema: GatewayUplinkEventSchema
            }
          }
        }
      },
      responses: {
        200: {
          description: 'Accepted',
          content: {
            'application/json': {
              schema: z.object({
                data: z.object({ accepted: z.boolean() })
              })
            }
          }
        },
        400: { description: 'Bad Request' },
        403: { description: 'Forbidden' },
        404: { description: 'Not Found' }
      }
    }),
    async (c) => {
      const event = c.req.valid('json');
      if (event.namespace !== CONNECTION_GATEWAY_PLUGIN_DEBUG_NAMESPACE) {
        return R.fail(c, 400, `Unsupported gateway event namespace: ${event.namespace}`);
      }

      if (event.kind === 'inbound.connected') {
        const result = await deps.pluginDebugConnectionStore.activate({
          connId: event.connectionId,
          now: event.timestamp
        });

        if (!result) {
          logger.warn('Rejected unapproved plugin-debug gateway connection', {
            connId: event.connectionId,
            nodeId: event.nodeId
          });
          return R.fail(c, 403, 'Connection is not authorized for plugin-debug');
        }

        if (result.previousConnId && deps.gatewayClient) {
          void deps.gatewayClient
            .close(result.previousConnId, 'replaced_by_new_connection')
            .catch((error) => {
              logger.warn('Failed to evict previous debug gateway connection', {
                previousConnId: result.previousConnId,
                nextConnId: event.connectionId,
                error
              });
            });
        }

        return R.success(c, { accepted: true });
      }

      if (event.kind === 'inbound.frame') {
        const parsedFrame = PluginDebugMetadataFrameSchema.safeParse(event.payload);
        if (!parsedFrame.success) {
          return R.fail(c, 400, 'Unsupported plugin-debug uplink frame payload');
        }

        const updated = await deps.pluginDebugConnectionStore.updateMetadata({
          connId: event.connectionId,
          metadata: {
            targets: parsedFrame.data.targets
          },
          now: event.timestamp
        });

        if (!updated) {
          return R.fail(c, 404, 'Active debug connection not found for metadata update');
        }

        return R.success(c, { accepted: true });
      }

      if (event.kind === 'inbound.disconnected') {
        await deps.pluginDebugConnectionStore.deactivate({
          connId: event.connectionId
        });
        return R.success(c, { accepted: true });
      }

      return R.success(c, { accepted: true });
    }
  );

  return route;
};
