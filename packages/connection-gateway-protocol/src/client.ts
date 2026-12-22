import {
  type OutboundEndpointStatus,
  OutboundEndpointStatusSchema,
  type OutboundEndpointUpsertRequest
} from './outbound';
import {
  type GatewayConnectionStatus,
  GatewayConnectionStatusSchema,
  type GatewayMetrics,
  GatewayMetricsSchema,
  type GatewayOpenStreamRequest,
  type GatewaySendFrameRequest,
  type GatewayStreamChunk,
  GatewayStreamChunkSchema
} from './protocol';

export type ConnectionGatewayClientOptions = {
  baseUrl: string;
  authToken: string;
  fetchImpl?: typeof fetch;
};

export class ConnectionGatewayHttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    message?: string
  ) {
    super(message ?? `Connection Gateway HTTP ${status}: ${body}`);
    this.name = 'ConnectionGatewayHttpError';
  }
}

/**
 * 业务无关的 Connection Gateway 通用客户端，供 plugin-server、FastGPT 或其他控制面复用。
 */
export class ConnectionGatewayClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: ConnectionGatewayClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async getConnection(
    connId: string,
    signal?: AbortSignal
  ): Promise<GatewayConnectionStatus | null> {
    const response = await this.fetchImpl(
      `${this.baseUrl}/internal/connections/${encodeURIComponent(connId)}`,
      {
        method: 'GET',
        headers: this.authHeaders(),
        ...(signal ? { signal } : {})
      }
    );

    if (response.status === 404) {
      return null;
    }

    const payload = await parseJsonResponse(response);
    return GatewayConnectionStatusSchema.parse(payload.data);
  }

  async send(
    connId: string,
    input: GatewaySendFrameRequest,
    signal?: AbortSignal
  ): Promise<{ accepted: true }> {
    const response = await this.fetchImpl(
      `${this.baseUrl}/internal/connections/${encodeURIComponent(connId)}/send`,
      {
        method: 'POST',
        headers: {
          ...this.authHeaders(),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(input),
        ...(signal ? { signal } : {})
      }
    );

    await parseJsonResponse(response);
    return { accepted: true };
  }

  async *stream(
    connId: string,
    input: GatewayOpenStreamRequest,
    signal?: AbortSignal
  ): AsyncIterable<GatewayStreamChunk> {
    const response = await this.fetchImpl(
      `${this.baseUrl}/internal/connections/${encodeURIComponent(connId)}/stream`,
      {
        method: 'POST',
        headers: {
          ...this.authHeaders(),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(input),
        ...(signal ? { signal } : {})
      }
    );

    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => '');
      throw new ConnectionGatewayHttpError(response.status, text);
    }

    yield* readNdjsonStreamChunks(response.body, signal);
  }

  async close(
    connId: string,
    reason?: string,
    signal?: AbortSignal
  ): Promise<{ closed: boolean }> {
    const response = await this.fetchImpl(
      `${this.baseUrl}/internal/connections/${encodeURIComponent(connId)}`,
      {
        method: 'DELETE',
        headers: {
          ...this.authHeaders(),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(reason ? { reason } : {}),
        ...(signal ? { signal } : {})
      }
    );

    if (response.status === 404) {
      return { closed: false };
    }

    const payload = await parseJsonResponse(response);
    return { closed: Boolean(payload.data?.closed) };
  }

  async getMetrics(signal?: AbortSignal): Promise<GatewayMetrics> {
    const response = await this.fetchImpl(`${this.baseUrl}/metrics`, {
      method: 'GET',
      headers: this.authHeaders(),
      ...(signal ? { signal } : {})
    });

    const payload = await parseJsonResponse(response);
    return GatewayMetricsSchema.parse(payload.data);
  }

  async upsertOutboundEndpoint(
    endpointId: string,
    input: OutboundEndpointUpsertRequest,
    signal?: AbortSignal
  ): Promise<OutboundEndpointStatus> {
    const response = await this.fetchImpl(
      `${this.baseUrl}/internal/outbound/endpoints/${encodeURIComponent(endpointId)}`,
      {
        method: 'PUT',
        headers: {
          ...this.authHeaders(),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(input),
        ...(signal ? { signal } : {})
      }
    );

    const payload = await parseJsonResponse(response);
    return OutboundEndpointStatusSchema.parse(payload.data);
  }

  async deleteOutboundEndpoint(
    endpointId: string,
    signal?: AbortSignal
  ): Promise<{ deleted: boolean }> {
    const response = await this.fetchImpl(
      `${this.baseUrl}/internal/outbound/endpoints/${encodeURIComponent(endpointId)}`,
      {
        method: 'DELETE',
        headers: this.authHeaders(),
        ...(signal ? { signal } : {})
      }
    );

    if (response.status === 404) {
      return { deleted: false };
    }

    const payload = await parseJsonResponse(response);
    return { deleted: Boolean(payload.data?.deleted) };
  }

  async getOutboundEndpointStatus(
    endpointId: string,
    signal?: AbortSignal
  ): Promise<OutboundEndpointStatus | null> {
    const response = await this.fetchImpl(
      `${this.baseUrl}/internal/outbound/endpoints/${encodeURIComponent(endpointId)}/status`,
      {
        method: 'GET',
        headers: this.authHeaders(),
        ...(signal ? { signal } : {})
      }
    );

    if (response.status === 404) {
      return null;
    }

    const payload = await parseJsonResponse(response);
    return OutboundEndpointStatusSchema.parse(payload.data);
  }

  private authHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.options.authToken}`
    };
  }
}

async function parseJsonResponse(response: Response): Promise<{ data?: any }> {
  const text = await response.text();
  if (!response.ok) {
    throw new ConnectionGatewayHttpError(response.status, text);
  }

  return text ? (JSON.parse(text) as { data?: any }) : {};
}

async function* readNdjsonStreamChunks(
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
