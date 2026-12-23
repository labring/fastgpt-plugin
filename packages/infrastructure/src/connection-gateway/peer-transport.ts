import {
  GATEWAY_FORWARDED_HEADER,
  GATEWAY_TARGET_NODE_HEADER,
  type GatewayConnectionStatus,
  GatewayConnectionStatusSchema,
  type GatewayOpenStreamRequest,
  GatewayProtocolErrorCode,
  type GatewaySendFrameRequest,
  type GatewayStreamChunk,
  type OutboundEndpointStatus,
  OutboundEndpointStatusSchema,
  readGatewayNdjsonStream
} from '@fastgpt-plugin/connection-gateway-protocol';
import { z } from 'zod';

import type { GatewayConnectionRoute } from './cluster-state.port';
import { GatewayError } from './gateway-error';

const PeerDataEnvelopeSchema = z.object({
  data: z.unknown()
});
const PeerClosedResultSchema = z.object({
  closed: z.boolean()
});

/**
 * 跨 Pod 转发传输层接口（默认走内网 HTTP 直连，未来隔离网段可替换为总线中转）。
 */
export interface NodePeerTransport {
  getConnection(
    route: GatewayConnectionRoute,
    signal?: AbortSignal
  ): Promise<GatewayConnectionStatus | null>;
  send(
    route: GatewayConnectionRoute,
    input: GatewaySendFrameRequest,
    signal?: AbortSignal
  ): Promise<void>;
  stream(
    route: GatewayConnectionRoute,
    input: GatewayOpenStreamRequest,
    signal?: AbortSignal
  ): Promise<AsyncIterable<GatewayStreamChunk>>;
  close(
    route: GatewayConnectionRoute,
    reason?: string,
    signal?: AbortSignal
  ): Promise<{ closed: boolean }>;
  getOutboundEndpointStatus(
    podAddr: string,
    targetNodeId: string,
    endpointId: string,
    signal?: AbortSignal
  ): Promise<OutboundEndpointStatus | null>;
}

export type HttpNodePeerTransportOptions = {
  authToken: string;
  fetchImpl?: typeof fetch;
  onForwarded?: () => void;
};

/**
 * Pod 间内网 HTTP 直连转发：
 * - 携带 x-gw-forwarded: 1 禁止二次转发形成环路；
 * - 携带 x-gw-target-node: <nodeId> 防止旧 Pod IP 被 K8s 迅速复用时误命中新 Pod。
 */
export class HttpNodePeerTransport implements NodePeerTransport {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: HttpNodePeerTransportOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async getConnection(
    route: GatewayConnectionRoute,
    signal?: AbortSignal
  ): Promise<GatewayConnectionStatus | null> {
    this.options.onForwarded?.();
    const response = await this.fetchImpl(
      `${normalizeBaseUrl(route.podAddr)}/internal/connections/${encodeURIComponent(route.connId)}`,
      {
        method: 'GET',
        headers: this.peerHeaders(route.nodeId),
        ...(signal ? { signal } : {})
      }
    );

    if (response.status === 404) {
      return null;
    }

    if (!response.ok) {
      throw await toPeerError(response);
    }

    const body = PeerDataEnvelopeSchema.parse((await response.json()) as unknown);
    return GatewayConnectionStatusSchema.parse(body.data);
  }

  async send(
    route: GatewayConnectionRoute,
    input: GatewaySendFrameRequest,
    signal?: AbortSignal
  ): Promise<void> {
    this.options.onForwarded?.();
    const response = await this.fetchImpl(
      `${normalizeBaseUrl(route.podAddr)}/internal/connections/${encodeURIComponent(route.connId)}/send`,
      {
        method: 'POST',
        headers: {
          ...this.peerHeaders(route.nodeId),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(input),
        ...(signal ? { signal } : {})
      }
    );

    if (!response.ok) {
      throw await toPeerError(response);
    }
  }

  async stream(
    route: GatewayConnectionRoute,
    input: GatewayOpenStreamRequest,
    signal?: AbortSignal
  ): Promise<AsyncIterable<GatewayStreamChunk>> {
    this.options.onForwarded?.();
    const response = await this.fetchImpl(
      `${normalizeBaseUrl(route.podAddr)}/internal/connections/${encodeURIComponent(route.connId)}/stream`,
      {
        method: 'POST',
        headers: {
          ...this.peerHeaders(route.nodeId),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(input),
        ...(signal ? { signal } : {})
      }
    );

    if (!response.ok || !response.body) {
      throw await toPeerError(response);
    }

    return readGatewayNdjsonStream(response.body, signal);
  }

  async close(
    route: GatewayConnectionRoute,
    reason?: string,
    signal?: AbortSignal
  ): Promise<{ closed: boolean }> {
    this.options.onForwarded?.();
    const response = await this.fetchImpl(
      `${normalizeBaseUrl(route.podAddr)}/internal/connections/${encodeURIComponent(route.connId)}`,
      {
        method: 'DELETE',
        headers: {
          ...this.peerHeaders(route.nodeId),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(reason ? { reason } : {}),
        ...(signal ? { signal } : {})
      }
    );

    if (response.status === 404) {
      return { closed: false };
    }

    if (!response.ok) {
      throw await toPeerError(response);
    }

    const body = PeerDataEnvelopeSchema.parse((await response.json()) as unknown);
    return PeerClosedResultSchema.parse(body.data);
  }

  async getOutboundEndpointStatus(
    podAddr: string,
    targetNodeId: string,
    endpointId: string,
    signal?: AbortSignal
  ): Promise<OutboundEndpointStatus | null> {
    this.options.onForwarded?.();
    const response = await this.fetchImpl(
      `${normalizeBaseUrl(podAddr)}/internal/outbound/endpoints/${encodeURIComponent(endpointId)}/status`,
      {
        method: 'GET',
        headers: this.peerHeaders(targetNodeId),
        ...(signal ? { signal } : {})
      }
    );

    if (response.status === 404) {
      return null;
    }

    if (!response.ok) {
      throw await toPeerError(response);
    }

    const body = PeerDataEnvelopeSchema.parse((await response.json()) as unknown);
    return OutboundEndpointStatusSchema.parse(body.data);
  }

  private peerHeaders(targetNodeId: string): Record<string, string> {
    return {
      Authorization: `Bearer ${this.options.authToken}`,
      [GATEWAY_FORWARDED_HEADER]: '1',
      [GATEWAY_TARGET_NODE_HEADER]: targetNodeId
    };
  }
}

function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, '');
}

async function toPeerError(response: Response): Promise<GatewayError> {
  const text = await response.text().catch(() => '');
  const code =
    response.status === 404
      ? GatewayProtocolErrorCode.connectionNotFound
      : response.status === 413
        ? GatewayProtocolErrorCode.frameTooLarge
        : response.status === 429
          ? GatewayProtocolErrorCode.resourceLimitExceeded
          : response.status === 504
            ? GatewayProtocolErrorCode.streamTimeout
            : GatewayProtocolErrorCode.peerForwardFailed;

  return new GatewayError(
    code,
    response.status,
    `Peer gateway request failed (${response.status}): ${text}`
  );
}
