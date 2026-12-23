import {
  GATEWAY_FORWARDED_HEADER,
  GATEWAY_TARGET_NODE_HEADER,
  GatewayCloseConnectionRequestSchema,
  GatewayConnectionStatusSchema,
  GatewayMetricsSchema,
  GatewayOpenStreamRequestSchema,
  GatewayProtocolErrorCode,
  GatewaySendFrameRequestSchema,
  type GatewayStreamChunk
} from '@fastgpt-plugin/connection-gateway-protocol';
import { cors } from 'hono/cors';
import { requestId } from 'hono/request-id';
import z from 'zod';

import type {
  ClusterStatePort,
  GatewayConnectionRoute
} from '@infrastructure/connection-gateway/cluster-state.port';
import { isGatewayError } from '@infrastructure/connection-gateway/gateway-error';
import type { InboundPoolManager } from '@infrastructure/connection-gateway/inbound-pool';
import type { InMemoryConnectionGatewayMetrics } from '@infrastructure/connection-gateway/metrics';
import type { NodePeerTransport } from '@infrastructure/connection-gateway/peer-transport';
import { gatewayEnv } from '@infrastructure/env';
import { createBearerHonoAuthMiddleware } from '@infrastructure/hono/middleware/auth';
import { loggerHonoMiddleware } from '@infrastructure/hono/middleware/logger';
import {
  createAbortableByteStream,
  createClientClosedResponse,
  createOpenAPIHono,
  createRoute,
  R
} from '@infrastructure/hono/utils/response';
import { bindAbortListener } from '@shared/utils/abort';

import {
  errorResponse,
  isForwardedRequest,
  jsonRequest,
  jsonResponse,
  normalizeError,
  requiredParam,
  statusFromError
} from './route-helpers';

export type ConnectionGatewayAppDeps = {
  nodeId: string;
  authToken?: string;
  clusterState: ClusterStatePort;
  inboundPool?: InboundPoolManager;
  peerTransport: NodePeerTransport;
  metrics: InMemoryConnectionGatewayMetrics;
  mountExtraRoutes?: (app: ReturnType<typeof createOpenAPIHono>) => void;
};

export function createConnectionGatewayApp(deps: ConnectionGatewayAppDeps) {
  const app = createOpenAPIHono();

  app.use(
    '*',
    cors({
      origin: '*',
      allowHeaders: [
        'Content-Type',
        'Authorization',
        'X-CSRF-Token',
        GATEWAY_FORWARDED_HEADER,
        GATEWAY_TARGET_NODE_HEADER
      ],
      allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
      credentials: true
    })
  );
  app.use('*', requestId());
  app.use('*', loggerHonoMiddleware);
  const gatewayAuthMiddleware = createBearerHonoAuthMiddleware(
    deps.authToken ?? gatewayEnv.AUTH_TOKEN
  );
  app.use('/metrics', gatewayAuthMiddleware);
  app.use('/internal/*', gatewayAuthMiddleware);

  app.doc31('/openapi.json', {
    openapi: '3.1.0',
    info: {
      title: 'FastGPT Connection Gateway API',
      version: '2.0.0'
    },
    security: [{ bearerAuth: [] }]
  });

  app.openAPIRegistry.registerComponent('securitySchemes', 'bearerAuth', {
    type: 'http',
    scheme: 'bearer'
  });

  app.openapi(
    createRoute({
      method: 'get',
      path: '/health',
      summary: 'Health check',
      tags: ['connection-gateway'],
      responses: {
        200: {
          description: 'OK',
          content: {
            'application/json': {
              schema: z.object({
                data: z.object({
                  status: z.string(),
                  nodeId: z.string(),
                  timestamp: z.string()
                })
              })
            }
          }
        }
      }
    }),
    (c) =>
      R.success(c, {
        status: 'ok',
        nodeId: deps.nodeId,
        timestamp: new Date().toISOString()
      })
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/metrics',
      summary: 'Gateway metrics',
      tags: ['connection-gateway'],
      security: [{ bearerAuth: [] }],
      responses: {
        200: jsonResponse(GatewayMetricsSchema)
      }
    }),
    (c) => R.success(c, deps.metrics.snapshot())
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/internal/connections/:connId',
      summary: 'Get connection status (local or forwarded to owner pod)',
      tags: ['connection-gateway'],
      security: [{ bearerAuth: [] }],
      responses: {
        200: jsonResponse(GatewayConnectionStatusSchema),
        404: errorResponse()
      }
    }),
    async (c) => {
      try {
        const connId = requiredParam(c.req.param('connId'));
        const target = await resolveConnectionTarget(deps, connId, {
          forwarded: isForwardedRequest(c.req.header(GATEWAY_FORWARDED_HEADER)),
          targetNode: c.req.header(GATEWAY_TARGET_NODE_HEADER)
        });

        if (target.kind === 'miss') {
          return R.fail(c, 404, target.message);
        }

        if (target.kind === 'local') {
          const local = deps.inboundPool?.getLocalConnectionStatus(connId);
          return local ? R.success(c, local) : R.fail(c, 404, 'Gateway connection not found');
        }

        const remoteStatus = await deps.peerTransport.getConnection(target.route, c.req.raw.signal);
        if (!remoteStatus) {
          await deps.clusterState
            .deleteConnectionRoute(connId, target.route.nodeId)
            .catch(() => {});
          return R.fail(c, 404, 'Gateway connection not found');
        }

        return R.success(c, remoteStatus);
      } catch (error) {
        return R.fail(c, statusFromError(error), normalizeError(error));
      }
    }
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/internal/connections/:connId/send',
      summary: 'Send an opaque frame to a connection',
      tags: ['connection-gateway'],
      security: [{ bearerAuth: [] }],
      request: jsonRequest(GatewaySendFrameRequestSchema),
      responses: {
        202: jsonResponse(z.object({ accepted: z.literal(true) })),
        400: errorResponse(),
        404: errorResponse(),
        409: errorResponse(),
        413: errorResponse(),
        429: errorResponse(),
        502: errorResponse()
      }
    }),
    async (c) => {
      try {
        const connId = requiredParam(c.req.param('connId'));
        const body = GatewaySendFrameRequestSchema.parse(c.req.valid('json'));
        const target = await resolveConnectionTarget(deps, connId, {
          forwarded: isForwardedRequest(c.req.header(GATEWAY_FORWARDED_HEADER)),
          targetNode: c.req.header(GATEWAY_TARGET_NODE_HEADER)
        });

        if (target.kind === 'miss') {
          return R.fail(c, 404, target.message);
        }

        if (target.kind === 'local') {
          await deps.inboundPool!.sendFrame(connId, body);
          return c.json({ data: { accepted: true as const } }, 202);
        }

        try {
          await deps.peerTransport.send(target.route, body, c.req.raw.signal);
          return c.json({ data: { accepted: true as const } }, 202);
        } catch (error) {
          if (isConnectionNotFoundError(error)) {
            await deps.clusterState
              .deleteConnectionRoute(connId, target.route.nodeId)
              .catch(() => {});
          }
          throw error;
        }
      } catch (error) {
        return R.fail(c, statusFromError(error), normalizeError(error));
      }
    }
  );

  app.openapi(
    createRoute({
      method: 'post',
      path: '/internal/connections/:connId/stream',
      summary: 'Open an opaque request-response NDJSON stream on a connection',
      tags: ['connection-gateway'],
      security: [{ bearerAuth: [] }],
      request: jsonRequest(GatewayOpenStreamRequestSchema),
      responses: {
        200: {
          description: 'NDJSON GatewayStreamChunk stream',
          content: {
            'application/x-ndjson': {
              schema: z.string()
            }
          }
        },
        400: errorResponse(),
        404: errorResponse(),
        409: errorResponse(),
        413: errorResponse(),
        429: errorResponse(),
        499: {
          description: 'Client closed request before streaming began'
        },
        502: errorResponse(),
        504: errorResponse()
      }
    }),
    async (c) => {
      try {
        const connId = requiredParam(c.req.param('connId'));
        const body = GatewayOpenStreamRequestSchema.parse(c.req.valid('json'));
        const requestSignal = c.req.raw.signal;

        if (requestSignal?.aborted) {
          return createClientClosedResponse();
        }

        const target = await resolveConnectionTarget(deps, connId, {
          forwarded: isForwardedRequest(c.req.header(GATEWAY_FORWARDED_HEADER)),
          targetNode: c.req.header(GATEWAY_TARGET_NODE_HEADER)
        });
        if (target.kind === 'miss') {
          return R.fail(c, 404, target.message);
        }

        const abortController = new AbortController();
        const cleanupAbortListener = bindAbortListener(requestSignal, () => {
          abortController.abort(requestSignal?.reason);
        });

        let chunks: AsyncIterable<GatewayStreamChunk>;
        try {
          if (target.kind === 'local') {
            const opened = await deps.inboundPool!.openStream(connId, {
              ...body,
              signal: abortController.signal
            });
            chunks = opened.chunks;
          } else {
            try {
              chunks = await deps.peerTransport.stream(target.route, body, abortController.signal);
            } catch (error) {
              if (isConnectionNotFoundError(error)) {
                await deps.clusterState
                  .deleteConnectionRoute(connId, target.route.nodeId)
                  .catch(() => {});
              }
              throw error;
            }
          }
        } catch (error) {
          cleanupAbortListener();
          if (abortController.signal.aborted) {
            return createClientClosedResponse();
          }
          throw error;
        }

        if (abortController.signal.aborted) {
          cleanupAbortListener();
          return createClientClosedResponse();
        }

        const encoder = new TextEncoder();
        return new Response(
          createAbortableByteStream({
            signal: abortController.signal,
            start: async ({ enqueue, isClosed }) => {
              for await (const chunk of chunks) {
                if (isClosed()) {
                  return;
                }
                enqueue(encoder.encode(`${JSON.stringify(chunk)}\n`));
              }
            },
            onCancel: () => {
              abortController.abort(requestSignal?.reason);
            },
            onFinally: cleanupAbortListener
          }),
          {
            status: 200,
            headers: {
              'Content-Type': 'application/x-ndjson; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              Connection: 'keep-alive'
            }
          }
        );
      } catch (error) {
        return R.fail(c, statusFromError(error), normalizeError(error));
      }
    }
  );

  app.openapi(
    createRoute({
      method: 'delete',
      path: '/internal/connections/:connId',
      summary: 'Close a connection (local or forwarded to owner pod)',
      tags: ['connection-gateway'],
      security: [{ bearerAuth: [] }],
      responses: {
        200: jsonResponse(z.object({ closed: z.boolean() })),
        404: errorResponse()
      }
    }),
    async (c) => {
      try {
        const connId = requiredParam(c.req.param('connId'));
        const forwarded = isForwardedRequest(c.req.header(GATEWAY_FORWARDED_HEADER));
        const targetNode = c.req.header(GATEWAY_TARGET_NODE_HEADER);
        const rawBody = await c.req.json().catch(() => undefined);
        const parsedBody = GatewayCloseConnectionRequestSchema.safeParse(rawBody);
        const reason = parsedBody.success ? parsedBody.data?.reason : undefined;

        const target = await resolveConnectionTarget(deps, connId, { forwarded, targetNode });
        if (target.kind === 'miss') {
          if (target.reason === 'target_mismatch' || target.reason === 'forwarded_miss') {
            return R.fail(c, 404, target.message);
          }
          return R.success(c, { closed: false });
        }

        if (target.kind === 'local') {
          const closed = await deps.inboundPool!.closeLocalConnection(connId, reason);
          return R.success(c, { closed });
        }

        const remote = await deps.peerTransport
          .close(target.route, reason, c.req.raw.signal)
          .catch(async (error) => {
            if (isConnectionNotFoundError(error)) {
              return { closed: false };
            }
            throw error;
          });
        if (!remote.closed) {
          await deps.clusterState
            .deleteConnectionRoute(connId, target.route.nodeId)
            .catch(() => {});
        }
        return R.success(c, remote);
      } catch (error) {
        return R.fail(c, statusFromError(error), normalizeError(error));
      }
    }
  );

  deps.mountExtraRoutes?.(app);

  return app;
}

type ConnectionRouteResolution =
  | { kind: 'local' }
  | { kind: 'peer'; route: GatewayConnectionRoute }
  | {
      kind: 'miss';
      reason: 'target_mismatch' | 'forwarded_miss' | 'not_found';
      message: string;
    };

/**
 * 统一解析连接归属节点：校验 targetNode 防 IP 复用串台、O(1) 本机命中、防环检查与失效本机路由清理。
 */
async function resolveConnectionTarget(
  deps: Pick<ConnectionGatewayAppDeps, 'nodeId' | 'inboundPool' | 'clusterState'>,
  connId: string,
  headers: { forwarded: boolean; targetNode: string | undefined }
): Promise<ConnectionRouteResolution> {
  if (headers.targetNode && headers.targetNode !== deps.nodeId) {
    return { kind: 'miss', reason: 'target_mismatch', message: 'Gateway target node mismatch' };
  }

  if (deps.inboundPool?.hasLocalConnection(connId)) {
    return { kind: 'local' };
  }

  if (headers.forwarded) {
    return {
      kind: 'miss',
      reason: 'forwarded_miss',
      message: 'Gateway connection not found on target node'
    };
  }

  const route = await deps.clusterState.getConnectionRoute(connId);
  if (!route) {
    return { kind: 'miss', reason: 'not_found', message: 'Gateway connection not found' };
  }

  if (route.nodeId === deps.nodeId) {
    await deps.clusterState.deleteConnectionRoute(connId, deps.nodeId).catch(() => {});
    return { kind: 'miss', reason: 'not_found', message: 'Gateway connection not found' };
  }

  return { kind: 'peer', route };
}

function isConnectionNotFoundError(error: unknown): boolean {
  return (
    isGatewayError(error) &&
    (error.code === GatewayProtocolErrorCode.connectionNotFound || error.httpStatus === 404)
  );
}

