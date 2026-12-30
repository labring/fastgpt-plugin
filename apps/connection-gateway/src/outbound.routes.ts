import {
  GATEWAY_FORWARDED_HEADER,
  GATEWAY_TARGET_NODE_HEADER,
  OutboundEndpointIdSchema,
  type OutboundEndpointRecord,
  type OutboundEndpointStatus,
  OutboundEndpointStatusSchema,
  OutboundEndpointUpsertRequestSchema
} from '@fastgpt-plugin/connection-gateway-protocol';
import z from 'zod';

import type { ClusterStatePort } from '@infrastructure/connection-gateway/cluster-state.port';
import type { OutboundEndpointStorePort } from '@infrastructure/connection-gateway/outbound-endpoint.store';
import type { OutboundPoolManager } from '@infrastructure/connection-gateway/outbound-pool';
import {
  makeOutboundLeaseKey,
  OUTBOUND_SYNC_BROADCAST_CHANNEL
} from '@infrastructure/connection-gateway/outbound-scheduler';
import type { NodePeerTransport } from '@infrastructure/connection-gateway/peer-transport';
import { createOpenAPIHono, createRoute, R } from '@infrastructure/hono/utils/response';

import {
  errorResponse,
  isForwardedRequest,
  jsonRequest,
  jsonResponse,
  requiredParam
} from './route-helpers';

export type OutboundRoutesDeps = {
  nodeId: string;
  clusterState: ClusterStatePort;
  outboundEndpointStore: OutboundEndpointStorePort;
  outboundPool?: OutboundPoolManager;
  peerTransport?: Pick<NodePeerTransport, 'getOutboundEndpointStatus'>;
};

/**
 * 挂载出向长连接池声明式控制 API（绝不向外暴露凭据 config）。
 */
export function mountOutboundRoutes(
  app: ReturnType<typeof createOpenAPIHono<Env>>,
  deps: OutboundRoutesDeps
) {
  app.openapi(
    createRoute({
      method: 'put',
      path: '/internal/outbound/endpoints/:endpointId',
      summary: 'Upsert an outbound endpoint declaration',
      tags: ['connection-gateway-outbound'],
      security: [{ bearerAuth: [] }],
      request: jsonRequest(OutboundEndpointUpsertRequestSchema),
      responses: {
        200: jsonResponse(OutboundEndpointStatusSchema),
        400: errorResponse()
      }
    }),
    async (c) => {
      const parsedId = OutboundEndpointIdSchema.safeParse(requiredParam(c.req.param('endpointId')));
      if (!parsedId.success) {
        return R.fail(c, 400, 'Invalid outbound endpointId (must be 1..128 characters)');
      }
      const endpointId = parsedId.data;
      const body = OutboundEndpointUpsertRequestSchema.parse(c.req.valid('json'));
      const record = await deps.outboundEndpointStore.upsert(endpointId, body);
      await deps.clusterState
        .publishBroadcast(OUTBOUND_SYNC_BROADCAST_CHANNEL, `upsert:${endpointId}:${record.version}`)
        .catch(() => {});

      const status = await buildEndpointStatus(record, deps, {
        forwarded: false,
        signal: c.req.raw.signal
      });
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
        200: jsonResponse(z.object({ deleted: z.boolean() })),
        400: errorResponse()
      }
    }),
    async (c) => {
      const parsedId = OutboundEndpointIdSchema.safeParse(requiredParam(c.req.param('endpointId')));
      if (!parsedId.success) {
        return R.fail(c, 400, 'Invalid outbound endpointId (must be 1..128 characters)');
      }
      const endpointId = parsedId.data;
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
        400: errorResponse(),
        404: errorResponse()
      }
    }),
    async (c) => {
      const targetNode = c.req.header(GATEWAY_TARGET_NODE_HEADER);
      if (targetNode && targetNode !== deps.nodeId) {
        return R.fail(c, 404, 'Gateway target node mismatch');
      }

      const parsedId = OutboundEndpointIdSchema.safeParse(requiredParam(c.req.param('endpointId')));
      if (!parsedId.success) {
        return R.fail(c, 400, 'Invalid outbound endpointId (must be 1..128 characters)');
      }
      const endpointId = parsedId.data;
      const record = await deps.outboundEndpointStore.get(endpointId);
      if (!record) {
        return R.fail(c, 404, 'Outbound endpoint not found');
      }

      const status = await buildEndpointStatus(record, deps, {
        forwarded: isForwardedRequest(c.req.header(GATEWAY_FORWARDED_HEADER)),
        signal: c.req.raw.signal
      });
      return R.success(c, status);
    }
  );
}

async function buildEndpointStatus(
  record: OutboundEndpointRecord,
  deps: OutboundRoutesDeps,
  options: { forwarded: boolean; signal?: AbortSignal }
): Promise<OutboundEndpointStatus> {
  const ownerNodeId = await deps.clusterState.getLeaseOwner(
    makeOutboundLeaseKey(record.endpointId)
  );

  if (!record.enabled) {
    return {
      endpointId: record.endpointId,
      namespace: record.namespace,
      driver: record.driver,
      version: record.version,
      enabled: false,
      ownerNodeId,
      state: 'disabled',
      lastConnectedAt: null,
      lastError: null,
      updatedAt: record.updatedAt
    };
  }

  // 非 owner 节点不伪造连接态：沿内网转发至持有租约的 owner Pod 读取真实运行态与最近错误。
  if (ownerNodeId && ownerNodeId !== deps.nodeId && !options.forwarded && deps.peerTransport) {
    const aliveNodes = await deps.clusterState.listAliveNodes('outbound');
    const ownerNode = aliveNodes.find((node) => node.nodeId === ownerNodeId);
    if (ownerNode) {
      try {
        const remote = await deps.peerTransport.getOutboundEndpointStatus(
          ownerNode.podAddr,
          ownerNodeId,
          record.endpointId,
          options.signal
        );
        if (remote) {
          return remote;
        }
      } catch (error) {
        return {
          endpointId: record.endpointId,
          namespace: record.namespace,
          driver: record.driver,
          version: record.version,
          enabled: record.enabled,
          ownerNodeId,
          state: 'error',
          lastConnectedAt: null,
          lastError: `Failed to query owner node ${ownerNodeId}: ${
            error instanceof Error ? error.message : String(error)
          }`,
          updatedAt: record.updatedAt
        };
      }
    }
  }

  const local =
    ownerNodeId === deps.nodeId ? deps.outboundPool?.getLocalStatus(record.endpointId) : null;

  return {
    endpointId: record.endpointId,
    namespace: record.namespace,
    driver: record.driver,
    version: record.version,
    enabled: record.enabled,
    ownerNodeId,
    state: local ? local.state : 'pending',
    lastConnectedAt: local?.lastConnectedAt ?? null,
    lastError: local?.lastError ?? null,
    updatedAt: record.updatedAt
  };
}
