import {
  type OutboundEndpointRecord,
  type OutboundEndpointStatus,
  OutboundEndpointStatusSchema,
  OutboundEndpointUpsertRequestSchema
} from '@fastgpt-plugin/connection-gateway-protocol';
import { ErrorResponseDTOSchema } from '@interface-adapter/contracts/dto/common.dto';
import z from 'zod';

import type { ClusterStatePort } from '@infrastructure/connection-gateway/cluster-state.port';
import type { OutboundEndpointStorePort } from '@infrastructure/connection-gateway/outbound-endpoint.store';
import type { OutboundPoolManager } from '@infrastructure/connection-gateway/outbound-pool';
import {
  makeOutboundLeaseKey,
  OUTBOUND_SYNC_BROADCAST_CHANNEL
} from '@infrastructure/connection-gateway/outbound-scheduler';
import { createOpenAPIHono, createRoute, R } from '@infrastructure/hono/utils/response';

export type OutboundRoutesDeps = {
  nodeId: string;
  clusterState: ClusterStatePort;
  outboundEndpointStore: OutboundEndpointStorePort;
  outboundPool?: OutboundPoolManager;
};

/**
 * 挂载出向长连接池声明式控制 API（绝不向外暴露凭据 config）。
 */
export function mountOutboundRoutes(
  app: ReturnType<typeof createOpenAPIHono>,
  deps: OutboundRoutesDeps
) {
  app.openapi(
    createRoute({
      method: 'put',
      path: '/internal/outbound/endpoints/:endpointId',
      summary: 'Upsert an outbound endpoint declaration',
      tags: ['connection-gateway-outbound'],
      security: [{ bearerAuth: [] }],
      request: {
        body: {
          content: {
            'application/json': {
              schema: OutboundEndpointUpsertRequestSchema
            }
          }
        }
      },
      responses: {
        200: jsonResponse(OutboundEndpointStatusSchema),
        400: errorResponse()
      }
    }),
    async (c) => {
      const endpointId = requiredParam(c.req.param('endpointId'));
      const body = OutboundEndpointUpsertRequestSchema.parse(c.req.valid('json'));
      const record = await deps.outboundEndpointStore.upsert(endpointId, body);
      await deps.clusterState
        .publishBroadcast(OUTBOUND_SYNC_BROADCAST_CHANNEL, `upsert:${endpointId}:${record.version}`)
        .catch(() => {});

      const status = await buildEndpointStatus(record, deps);
      return R.success(c, status);
    }
  );

  app.openapi(
    createRoute({
      method: 'delete',
      path: '/internal/outbound/endpoints/:endpointId',
      summary: 'Delete an outbound endpoint declaration',
      tags: ['connection-gateway-outbound'],
      security: [{ bearerAuth: [] }],
      responses: {
        200: jsonResponse(z.object({ deleted: z.boolean() }))
      }
    }),
    async (c) => {
      const endpointId = requiredParam(c.req.param('endpointId'));
      const deleted = await deps.outboundEndpointStore.remove(endpointId);
      if (deleted) {
        await deps.clusterState
          .publishBroadcast(OUTBOUND_SYNC_BROADCAST_CHANNEL, `delete:${endpointId}`)
          .catch(() => {});
      }
      return R.success(c, { deleted });
    }
  );

  app.openapi(
    createRoute({
      method: 'get',
      path: '/internal/outbound/endpoints/:endpointId/status',
      summary: 'Get outbound endpoint runtime status (redacting secret config)',
      tags: ['connection-gateway-outbound'],
      security: [{ bearerAuth: [] }],
      responses: {
        200: jsonResponse(OutboundEndpointStatusSchema),
        404: errorResponse()
      }
    }),
    async (c) => {
      const endpointId = requiredParam(c.req.param('endpointId'));
      const record = await deps.outboundEndpointStore.get(endpointId);
      if (!record) {
        return R.fail(c, 404, 'Outbound endpoint not found');
      }

      const status = await buildEndpointStatus(record, deps);
      return R.success(c, status);
    }
  );
}

async function buildEndpointStatus(
  record: OutboundEndpointRecord,
  deps: OutboundRoutesDeps
): Promise<OutboundEndpointStatus> {
  const ownerNodeId = await deps.clusterState.getLeaseOwner(
    makeOutboundLeaseKey(record.endpointId)
  );
  const local =
    ownerNodeId === deps.nodeId ? deps.outboundPool?.getLocalStatus(record.endpointId) : null;

  const state = !record.enabled
    ? 'disabled'
    : local
      ? local.state
      : ownerNodeId
        ? 'connected'
        : 'pending';

  return {
    endpointId: record.endpointId,
    namespace: record.namespace,
    driver: record.driver,
    version: record.version,
    enabled: record.enabled,
    ownerNodeId,
    state,
    lastConnectedAt: local?.lastConnectedAt ?? null,
    lastError: local?.lastError ?? null,
    updatedAt: record.updatedAt
  };
}

function jsonResponse(schema: z.ZodType) {
  return {
    description: 'JSON response',
    content: {
      'application/json': {
        schema: z.object({ data: schema })
      }
    }
  };
}

function errorResponse() {
  return {
    description: 'Error response',
    content: {
      'application/json': {
        schema: z.object({ error: ErrorResponseDTOSchema })
      }
    }
  };
}

function requiredParam(value: string | undefined): string {
  if (!value) {
    throw new Error('Missing required route param');
  }
  return value;
}
