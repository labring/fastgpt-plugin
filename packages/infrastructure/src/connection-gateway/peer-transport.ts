import {
  GATEWAY_FORWARDED_HEADER,
  GATEWAY_TARGET_NODE_HEADER,
  type GatewayConnectionStatus,
  GatewayConnectionStatusSchema,
  type GatewayOpenStreamRequest,
  GatewayProtocolErrorCode,
  type GatewaySendFrameRequest,
  type GatewayStreamChunk,
  GatewayStreamChunkSchema
} from '@fastgpt-plugin/connection-gateway-protocol';

import type { GatewayConnectionRoute } from './cluster-state.port';
import { GatewayPoolError } from './inbound-pool';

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

    const body = (await response.json()) as { data?: unknown };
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

    return readPeerNdjsonStream(response.body, signal);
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

    const body = (await response.json()) as { data?: { closed?: boolean } };
    return { closed: Boolean(body.data?.closed) };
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

async function toPeerError(response: Response): Promise<GatewayPoolError> {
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

  return new GatewayPoolError(
    code,
    response.status,
    `Peer gateway request failed (${response.status}): ${text}`
  );
}

async function* readPeerNdjsonStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): AsyncIterable<GatewayStreamChunk> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal) {
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  try {
    while (true) {
      if (signal?.aborted) {
        return;
      }

      const { done, value } = await reader.read();
      if (signal?.aborted) {
        return;
      }

      buffer += decoder.decode(value, { stream: !done });

      while (true) {
        const newlineIndex = buffer.indexOf('\n');
        if (newlineIndex < 0) {
          break;
        }
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        if (line) {
          yield GatewayStreamChunkSchema.parse(JSON.parse(line));
        }
      }

      if (done) {
        const trailing = buffer.trim();
        if (trailing) {
          yield GatewayStreamChunkSchema.parse(JSON.parse(trailing));
        }
        return;
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}
