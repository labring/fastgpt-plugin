import {
  ConnectionGatewayClient,
  ConnectionGatewayHttpError,
  GATEWAY_FORWARDED_HEADER,
  GATEWAY_TARGET_NODE_HEADER,
  type GatewayConnectionStatus,
  type GatewayOpenStreamRequest,
  GatewayProtocolErrorCode,
  type GatewaySendFrameRequest,
  type GatewayStreamChunk,
  type OutboundEndpointStatus
} from '@fastgpt-plugin/connection-gateway-protocol';

import type { GatewayConnectionRoute } from './cluster-state.port';
import { GatewayError } from './gateway-error';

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
    signal?: AbortSignal,
    closeCode?: number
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
  requestTimeoutMs?: number;
  onForwarded?: () => void;
};

const DEFAULT_PEER_REQUEST_TIMEOUT_MS = 15_000;

/**
 * Pod 间内网 HTTP 直连转发：
 * - 复用 ConnectionGatewayClient 避免重复 HTTP/envelope 样板；
 * - 携带 x-gw-forwarded: 1 禁止二次转发形成环路；
 * - 携带 x-gw-target-node: <nodeId> 防止旧 Pod IP 被 K8s 迅速复用时误命中新 Pod。
 */
export class HttpNodePeerTransport implements NodePeerTransport {
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;

  constructor(private readonly options: HttpNodePeerTransportOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_PEER_REQUEST_TIMEOUT_MS;
  }

  async getConnection(
    route: GatewayConnectionRoute,
    signal?: AbortSignal
  ): Promise<GatewayConnectionStatus | null> {
    return this.forward(
      route.podAddr,
      route.nodeId,
      (client, effectiveSignal) => client.getConnection(route.connId, effectiveSignal),
      { signal, withTimeout: true }
    );
  }

  async send(
    route: GatewayConnectionRoute,
    input: GatewaySendFrameRequest,
    signal?: AbortSignal
  ): Promise<void> {
    await this.forward(
      route.podAddr,
      route.nodeId,
      (client, effectiveSignal) => client.send(route.connId, input, effectiveSignal),
      { signal, withTimeout: true }
    );
  }

  async stream(
    route: GatewayConnectionRoute,
    input: GatewayOpenStreamRequest,
    signal?: AbortSignal
  ): Promise<AsyncIterable<GatewayStreamChunk>> {
    return this.forward(
      route.podAddr,
      route.nodeId,
      (client, effectiveSignal) =>
        client.openStream(route.connId, input, effectiveSignal, {
          connectTimeoutMs: this.requestTimeoutMs
        }),
      { signal, withTimeout: false }
    );
  }

  async close(
    route: GatewayConnectionRoute,
    reason?: string,
    signal?: AbortSignal,
    closeCode?: number
  ): Promise<{ closed: boolean }> {
    return this.forward(
      route.podAddr,
      route.nodeId,
      (client, effectiveSignal) =>
        client.close(
          route.connId,
          reason,
          effectiveSignal,
          closeCode !== undefined ? { closeCode } : undefined
        ),
      { signal, withTimeout: true }
    );
  }

  async getOutboundEndpointStatus(
    podAddr: string,
    targetNodeId: string,
    endpointId: string,
    signal?: AbortSignal
  ): Promise<OutboundEndpointStatus | null> {
    return this.forward(
      podAddr,
      targetNodeId,
      (client, effectiveSignal) => client.getOutboundEndpointStatus(endpointId, effectiveSignal),
      { signal, withTimeout: true }
    );
  }

  private async forward<T>(
    podAddr: string,
    targetNodeId: string,
    run: (client: ConnectionGatewayClient, effectiveSignal?: AbortSignal) => Promise<T>,
    options: { signal?: AbortSignal; withTimeout: boolean }
  ): Promise<T> {
    this.options.onForwarded?.();
    const client = new ConnectionGatewayClient({
      baseUrl: podAddr,
      authToken: this.options.authToken,
      fetchImpl: this.fetchImpl,
      defaultHeaders: {
        [GATEWAY_FORWARDED_HEADER]: '1',
        [GATEWAY_TARGET_NODE_HEADER]: targetNodeId
      }
    });

    const timeoutSignal = options.withTimeout
      ? AbortSignal.timeout(this.requestTimeoutMs)
      : undefined;
    const effectiveSignal =
      options.signal && timeoutSignal
        ? AbortSignal.any([options.signal, timeoutSignal])
        : (options.signal ?? timeoutSignal);

    try {
      return await run(client, effectiveSignal);
    } catch (error) {
      if (options.signal?.aborted) {
        throw error;
      }
      if (error instanceof ConnectionGatewayHttpError) {
        throw toPeerError(error);
      }
      throw new GatewayError(
        GatewayProtocolErrorCode.peerForwardFailed,
        502,
        `Peer gateway request failed (${targetNodeId}): ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }
}

function toPeerError(error: ConnectionGatewayHttpError): GatewayError {
  const code =
    error.status === 404
      ? GatewayProtocolErrorCode.connectionNotFound
      : error.status === 413
        ? GatewayProtocolErrorCode.frameTooLarge
        : error.status === 429
          ? GatewayProtocolErrorCode.resourceLimitExceeded
          : error.status === 504
            ? GatewayProtocolErrorCode.streamTimeout
            : GatewayProtocolErrorCode.peerForwardFailed;

  return new GatewayError(
    code,
    error.status,
    `Peer gateway request failed (${error.status}): ${error.body}`
  );
}
