import { randomUUID } from 'node:crypto';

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
import { onError } from '@infrastructure/hono/hooks/onError';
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
  mountExtraRoutes?: (app: ReturnType<typeof createOpenAPIHono<Env>>) => void;
};

export function createConnectionGatewayApp(deps: ConnectionGatewayAppDeps) {
  const app = createOpenAPIHono<Env>();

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
  // 出向端点注册/更新携带第三方平台凭据与加密密钥，在日志上下文中整体省略请求体避免泄露。
  app.use('/internal/outbound/endpoints/*', async (c, next) => {
    c.set('requestBodySnapshot', {
      read: async () => ({ omitted: true, reason: 'outbound_config_redacted' })
    });
    await next();
  });
  app.onError(onError);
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
        return await executeConnectionRoute(deps, connId, extractForwardHeaders(c), {
          onMiss: (miss) => R.fail(c, miss.status ?? 404, miss.message),
          onLocal: async () => {
            const local = deps.inboundPool?.getLocalConnectionStatus(connId);
            return local ? R.success(c, local) : R.fail(c, 404, 'Gateway connection not found');
          },
          onPeer: async (route) => {
            const remoteStatus = await deps.peerTransport.getConnection(route, c.req.raw.signal);
            if (!remoteStatus) {
              await deps.clusterState.deleteConnectionRoute(connId, route.nodeId).catch(() => {});
              return R.fail(c, 404, 'Gateway connection not found');
            }
            return R.success(c, remoteStatus);
          }
        });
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
        return await executeConnectionRoute(deps, connId, extractForwardHeaders(c), {
          onMiss: (miss) => R.fail(c, miss.status ?? 404, miss.message),
          onLocal: async () => {
            await deps.inboundPool!.sendFrame(connId, body);
            return c.json({ data: { accepted: true as const } }, 202);
          },
          onPeer: async (route) => {
            await deps.peerTransport.send(route, body, c.req.raw.signal);
            return c.json({ data: { accepted: true as const } }, 202);
          }
        });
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

        const abortController = new AbortController();
        const cleanupAbortListener = bindAbortListener(requestSignal, () => {
          abortController.abort(requestSignal?.reason);
        });

        const requestStreamId = body.streamId ?? randomUUID();
        const streamRequest = {
          ...body,
          streamId: requestStreamId
        };

        const streamOutcome = await (async () => {
          try {
            return await executeConnectionRoute(deps, connId, extractForwardHeaders(c), {
              onMiss: (miss) => ({
                kind: 'miss' as const,
                response: R.fail(c, miss.status ?? 404, miss.message)
              }),
              onLocal: async () => {
                const opened = await deps.inboundPool!.openStream(connId, {
                  ...streamRequest,
                  signal: abortController.signal
                });
                return { kind: 'stream' as const, streamId: opened.streamId, chunks: opened.chunks };
              },
              onPeer: async (route) => {
                const peerChunks = await deps.peerTransport.stream(
                  route,
                  streamRequest,
                  abortController.signal
                );
                return { kind: 'stream' as const, streamId: requestStreamId, chunks: peerChunks };
              }
            });
          } catch (error) {
            cleanupAbortListener();
            if (abortController.signal.aborted) {
              return { kind: 'aborted' as const };
            }
            throw error;
          }
        })();

        if (streamOutcome.kind === 'aborted') {
          return createClientClosedResponse();
        }
        if (streamOutcome.kind === 'miss') {
          cleanupAbortListener();
          return streamOutcome.response;
        }
        if (abortController.signal.aborted) {
          cleanupAbortListener();
          return createClientClosedResponse();
        }

        const activeChunks: AsyncIterable<GatewayStreamChunk> = streamOutcome.chunks;
        const encoder = new TextEncoder();
        return new Response(
          createAbortableByteStream({
            signal: abortController.signal,
            start: async ({ enqueue, isClosed }) => {
              for await (const chunk of activeChunks) {
                if (isClosed()) {
                  return;
                }
                enqueue(encoder.encode(`${JSON.stringify(chunk)}\n`));
              }
            },
            onError: (error, { enqueue }) => {
              const normalized = normalizeError(error);
              const errorChunk: GatewayStreamChunk = {
                type: 'error',
                streamId: streamOutcome.streamId,
                code: isGatewayError(error)
                  ? error.code
                  : GatewayProtocolErrorCode.peerForwardFailed,
                message: normalized.message
              };
              enqueue(encoder.encode(`${JSON.stringify(errorChunk)}\n`));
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
        400: errorResponse(),
        404: errorResponse()
      }
    }),
    async (c) => {
      try {
        const connId = requiredParam(c.req.param('connId'));
        const rawBody = await c.req.json().catch(() => undefined);
        const parsedBody = GatewayCloseConnectionRequestSchema.safeParse(rawBody);
        if (rawBody !== undefined && !parsedBody.success) {
          return R.fail(
            c,
            400,
            parsedBody.error.issues[0]?.message ?? 'Invalid close connection request'
          );
        }
        const reason = parsedBody.success ? parsedBody.data?.reason : undefined;
        const closeCode = parsedBody.success ? parsedBody.data?.closeCode : undefined;

        return await executeConnectionRoute(deps, connId, extractForwardHeaders(c), {
          onMiss: async (miss) => {
            if (miss.reason === 'authenticating') {
              // 鉴权握手期间收到撤销请求时立即登记撤销标记，阻止 handleAuth 发送 authed。
              const closed = await deps.inboundPool!.closeLocalConnection(
                connId,
                reason,
                closeCode
              );
              return R.success(c, { closed });
            }
            return miss.reason === 'target_mismatch' || miss.reason === 'forwarded_miss'
              ? R.fail(c, miss.status ?? 404, miss.message)
              : R.success(c, { closed: false });
          },
          onLocal: async () => {
            const closed = await deps.inboundPool!.closeLocalConnection(connId, reason, closeCode);
            return R.success(c, { closed });
          },
          onPeer: async (route) => {
            const remote = await deps.peerTransport
              .close(route, reason, c.req.raw.signal, closeCode)
              .catch((error) => {
                if (isConnectionNotFoundError(error)) {
                  return { closed: false };
                }
                throw error;
              });
            if (!remote.closed) {
              await deps.clusterState.deleteConnectionRoute(connId, route.nodeId).catch(() => {});
            }
            return R.success(c, remote);
          }
        });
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
      reason: 'target_mismatch' | 'forwarded_miss' | 'not_found' | 'authenticating';
      status?: 404 | 503;
      message: string;
    };

function extractForwardHeaders(c: {
  req: { header: (name: string) => string | undefined };
}): { forwarded: boolean; targetNode: string | undefined } {
  return {
    forwarded: isForwardedRequest(c.req.header(GATEWAY_FORWARDED_HEADER)),
    targetNode: c.req.header(GATEWAY_TARGET_NODE_HEADER)
  };
}

/**
 * 统一调度本机 / 跨 Pod 转发，并在目标 Pod 返回 404/connectionNotFound 时自动清理失效路由。
 */
async function executeConnectionRoute<TL, TP, TM>(
  deps: Pick<ConnectionGatewayAppDeps, 'nodeId' | 'inboundPool' | 'clusterState'>,
  connId: string,
  headers: { forwarded: boolean; targetNode: string | undefined },
  handlers: {
    onLocal: () => Promise<TL>;
    onPeer: (route: GatewayConnectionRoute) => Promise<TP>;
    onMiss: (miss: Extract<ConnectionRouteResolution, { kind: 'miss' }>) => TM | Promise<TM>;
  }
): Promise<TL | TP | TM> {
  const target = await resolveConnectionTarget(deps, connId, headers);
  if (target.kind === 'miss') {
    return handlers.onMiss(target);
  }

  if (target.kind === 'local') {
    return handlers.onLocal();
  }

  try {
    return await handlers.onPeer(target.route);
  } catch (error) {
    if (isConnectionNotFoundError(error)) {
      await deps.clusterState.deleteConnectionRoute(connId, target.route.nodeId).catch(() => {});
    }
    throw error;
  }
}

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

  // 连接正在本机鉴权握手中时，返回 503 而不删路由，防止并发查询或跨 Pod 转发误删刚写入的路由键。
  if (deps.inboundPool?.isAuthenticating(connId)) {
    return {
      kind: 'miss',
      reason: 'authenticating',
      status: 503,
      message: 'Gateway connection authentication is in progress'
    };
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
    // 等待 getConnectionRoute 期间本机可能刚好完成 handleAuth（从未鉴权迁移至活跃表），需先复查活跃与鉴权状态再判定为失效路由。
    if (deps.inboundPool?.hasLocalConnection(connId)) {
      return { kind: 'local' };
    }
    if (deps.inboundPool?.isAuthenticating(connId)) {
      return {
        kind: 'miss',
        reason: 'authenticating',
        status: 503,
        message: 'Gateway connection authentication is in progress'
      };
    }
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

