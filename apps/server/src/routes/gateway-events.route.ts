import {
  type ConnectionGatewayClient,
  GATEWAY_SIGNATURE_HEADER,
  GATEWAY_TIMESTAMP_HEADER,
  GatewayUplinkEventSchema,
  verifyGatewayWebhookSignature
} from '@fastgpt-plugin/connection-gateway-protocol';
import { GatewayEventsContract } from '@interface-adapter/contracts/route/gateway-events.contract';
import { HTTPException } from 'hono/http-exception';
import type z from 'zod';

import type { PluginDebugConnectionPort } from '@domain/ports/plugin/plugin-debug-connection.port';
import { makeHandleGatewayUplinkEventUC } from '@usecase/plugin/handle-gateway-uplink-event.uc';
import { serverEnv } from '@infrastructure/env';
import { createBearerHonoAuthMiddleware } from '@infrastructure/hono/middleware/auth';
import { createOpenAPIHono, createRoute, R } from '@infrastructure/hono/utils/response';
import { getLogger, mod } from '@infrastructure/logger';

export type GatewayEventsRouteDeps = {
  pluginDebugConnectionStore: PluginDebugConnectionPort;
  gatewayClient?: Pick<ConnectionGatewayClient, 'close'>;
  gatewayAuthToken?: string;
  gatewayWebhookHmacSecret?: string;
};

/**
 * 接收 Connection Gateway HttpUplinkSink 推送的上行事件：
 * - 强制要求合法 Bearer Token（CONNECTION_GATEWAY_AUTH_TOKEN，未配置时 fail-closed 拒绝）；
 * - 若配置了 gatewayWebhookHmacSecret，同时校验 HMAC-SHA256 签名与时间戳窗口。
 */
export const makeGatewayEventsRoute = (deps: GatewayEventsRouteDeps) => {
  const route = createOpenAPIHono();
  const logger = getLogger(mod.plugin);
  const authToken = (deps.gatewayAuthToken ?? serverEnv.CONNECTION_GATEWAY_AUTH_TOKEN ?? '').trim();
  const handleEventUC = makeHandleGatewayUplinkEventUC({
    pluginDebugConnectionStore: deps.pluginDebugConnectionStore,
    gatewayCloser: deps.gatewayClient,
    logger
  });

  route.use('/internal/connection-gateway/*', createBearerHonoAuthMiddleware(authToken));

  if (deps.gatewayWebhookHmacSecret) {
    const hmacSecret = deps.gatewayWebhookHmacSecret;
    route.use('/internal/connection-gateway/*', async (c, next) => {
      const rawBody = await c.req.raw.clone().text();
      const valid = verifyGatewayWebhookSignature({
        secret: hmacSecret,
        timestamp: c.req.header(GATEWAY_TIMESTAMP_HEADER),
        rawBody,
        signature: c.req.header(GATEWAY_SIGNATURE_HEADER)
      });
      if (!valid) {
        throw new HTTPException(401, { message: 'Invalid gateway webhook signature' });
      }
      await next();
    });
  }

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
      const result = await handleEventUC(event);
      if (!result.accepted) {
        return R.fail(c, result.status, result.message);
      }

      return R.success(c, { accepted: true });
    }
  );

  return route;
};

function jsonResponse(schema: z.ZodType) {
  return {
    description: 'JSON response',
    content: {
      'application/json': {
        schema
      }
    }
  };
}
