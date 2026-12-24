import {
  type ConnectionGatewayClient,
  GatewayUplinkEventSchema
} from '@fastgpt-plugin/connection-gateway-protocol';
import { GatewayEventsContract } from '@interface-adapter/contracts/route/gateway-events.contract';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

import type { PluginDebugConnectionPort } from '@domain/ports/plugin/plugin-debug-connection.port';
import type { PluginDebugSessionPort } from '@domain/ports/plugin/plugin-debug-session.port';
import {
  GatewayUplinkEventErrorCode,
  makeHandleGatewayUplinkEventUC
} from '@usecase/plugin/handle-gateway-uplink-event.uc';
import { serverEnv } from '@infrastructure/env';
import { createBearerHonoAuthMiddleware } from '@infrastructure/hono/middleware/auth';
import {
  createOpenAPIHono,
  createRoute,
  jsonResponse,
  R
} from '@infrastructure/hono/utils/response';
import { getLogger, mod } from '@infrastructure/logger';

export type GatewayEventsRouteDeps = {
  pluginDebugConnectionStore: PluginDebugConnectionPort;
  pluginDebugSessionRepo?: Pick<PluginDebugSessionPort, 'get'>;
  gatewayClient?: Pick<ConnectionGatewayClient, 'close'>;
  gatewayAuthToken?: string;
};

/**
 * 接收 Connection Gateway HttpUplinkSink 推送的上行事件：
 * 强制要求合法 Bearer Token（CONNECTION_GATEWAY_AUTH_TOKEN，未配置时 fail-closed 拒绝）。
 */
export const makeGatewayEventsRoute = (deps: GatewayEventsRouteDeps) => {
  const route = createOpenAPIHono();
  const logger = getLogger(mod.plugin);
  const authToken = (deps.gatewayAuthToken ?? serverEnv.CONNECTION_GATEWAY_AUTH_TOKEN ?? '').trim();
  const handleEventUC = makeHandleGatewayUplinkEventUC({
    pluginDebugConnectionStore: deps.pluginDebugConnectionStore,
    pluginDebugSessionRepo: deps.pluginDebugSessionRepo,
    gatewayCloser: deps.gatewayClient,
    logger
  });

  route.use('/internal/connection-gateway/*', createBearerHonoAuthMiddleware(authToken));

  route.openapi(
    createRoute({
      ...GatewayEventsContract.ReceiveUplinkEvent.meta,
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
        200: jsonResponse(GatewayEventsContract.ReceiveUplinkEvent.response[200]!),
        400: jsonResponse(GatewayEventsContract.ReceiveUplinkEvent.response[400]!),
        401: jsonResponse(GatewayEventsContract.ReceiveUplinkEvent.response[401]!),
        403: jsonResponse(GatewayEventsContract.ReceiveUplinkEvent.response[403]!),
        404: jsonResponse(GatewayEventsContract.ReceiveUplinkEvent.response[404]!)
      }
    }),
    async (c) => {
      const event = c.req.valid('json');
      const [result, err] = await handleEventUC(event);
      if (err) {
        return R.fail(c, mapUplinkErrorStatus(err.code), err.message ?? err.error.message);
      }

      return R.success(c, result);
    }
  );

  return route;
};

const UPLINK_ERROR_STATUS_MAP: Record<string, ContentfulStatusCode> = {
  [GatewayUplinkEventErrorCode.unsupportedNamespace]: 400,
  [GatewayUplinkEventErrorCode.unsupportedPayload]: 400,
  [GatewayUplinkEventErrorCode.connectionNotAuthorized]: 403,
  [GatewayUplinkEventErrorCode.activeConnectionNotFound]: 404
};

function mapUplinkErrorStatus(code: string | undefined): ContentfulStatusCode {
  return (code ? UPLINK_ERROR_STATUS_MAP[code] : undefined) ?? 400;
}
