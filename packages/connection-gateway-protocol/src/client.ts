import { z } from 'zod';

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
  defaultHeaders?: Record<string, string>;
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
  readonly baseUrl: string;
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
      await response.body?.cancel().catch(() => {});
      return null;
    }

    const payload = await parseJsonResponse(response);
    return GatewayConnectionStatusSchema.parse(extractEnvelopeData(payload));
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

  async openStream(
    connId: string,
    input: GatewayOpenStreamRequest,
    signal?: AbortSignal,
    options?: { connectTimeoutMs?: number }
  ): Promise<AsyncIterable<GatewayStreamChunk>> {
    // 仅对建连与响应头阶段施加超时，响应头到达后立即清掉计时器避免误掐断长流。
    let connectAbortController: AbortController | undefined;
    let connectTimer: ReturnType<typeof setTimeout> | undefined;
    let fetchSignal = signal;

    if (options?.connectTimeoutMs && options.connectTimeoutMs > 0) {
      const timeoutMs = options.connectTimeoutMs;
      connectAbortController = new AbortController();
      connectTimer = setTimeout(() => {
        connectAbortController?.abort(
          new Error(`Connection Gateway stream connect timed out after ${timeoutMs}ms`)
        );
      }, timeoutMs);
      if (typeof connectTimer === 'object' && 'unref' in connectTimer) {
        connectTimer.unref();
      }
      fetchSignal = signal
        ? AbortSignal.any([signal, connectAbortController.signal])
        : connectAbortController.signal;
    }

    let response: Response;
    try {
      response = await this.fetchImpl(
        `${this.baseUrl}/internal/connections/${encodeURIComponent(connId)}/stream`,
        {
          method: 'POST',
          headers: {
            ...this.authHeaders(),
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(input),
          ...(fetchSignal ? { signal: fetchSignal } : {})
        }
      );
    } finally {
      if (connectTimer) {
        clearTimeout(connectTimer);
      }
    }

    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => '');
      throw new ConnectionGatewayHttpError(response.status, text);
    }

    return readGatewayNdjsonStream(response.body, signal);
  }

  async *stream(
    connId: string,
    input: GatewayOpenStreamRequest,
    signal?: AbortSignal
  ): AsyncIterable<GatewayStreamChunk> {
    yield* await this.openStream(connId, input, signal);
  }

  async close(
    connId: string,
    reason?: string,
    signal?: AbortSignal,
    options?: { closeCode?: number }
  ): Promise<{ closed: boolean }> {
    const body: Record<string, unknown> = {};
    if (reason) {
      body.reason = reason;
    }
    if (options?.closeCode !== undefined) {
      body.closeCode = options.closeCode;
    }
    const response = await this.fetchImpl(
      `${this.baseUrl}/internal/connections/${encodeURIComponent(connId)}`,
      {
        method: 'DELETE',
        headers: {
          ...this.authHeaders(),
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {})
      }
    );

    if (response.status === 404) {
      await response.body?.cancel().catch(() => {});
      return { closed: false };
    }

    const payload = await parseJsonResponse(response);
    return GatewayClosedResultSchema.parse(extractEnvelopeData(payload));
  }

  async getMetrics(signal?: AbortSignal): Promise<GatewayMetrics> {
    const response = await this.fetchImpl(`${this.baseUrl}/metrics`, {
      method: 'GET',
      headers: this.authHeaders(),
      ...(signal ? { signal } : {})
    });

    const payload = await parseJsonResponse(response);
    return GatewayMetricsSchema.parse(extractEnvelopeData(payload));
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
    return OutboundEndpointStatusSchema.parse(extractEnvelopeData(payload));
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
      await response.body?.cancel().catch(() => {});
      return { deleted: false };
    }

    const payload = await parseJsonResponse(response);
    return GatewayDeletedResultSchema.parse(extractEnvelopeData(payload));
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
      await response.body?.cancel().catch(() => {});
      return null;
    }

    const payload = await parseJsonResponse(response);
    return OutboundEndpointStatusSchema.parse(extractEnvelopeData(payload));
  }

  private authHeaders(): Record<string, string> {
    return {
      ...this.options.defaultHeaders,
      Authorization: `Bearer ${this.options.authToken}`
    };
  }
}

const GatewayDataEnvelopeSchema = z.object({
  data: z.unknown()
});
const GatewayClosedResultSchema = z.object({
  closed: z.boolean()
});
const GatewayDeletedResultSchema = z.object({
  deleted: z.boolean()
});

function extractEnvelopeData(payload: unknown): unknown {
  return GatewayDataEnvelopeSchema.parse(payload).data;
}

async function parseJsonResponse(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!response.ok) {
    throw new ConnectionGatewayHttpError(response.status, text);
  }

  return text ? (JSON.parse(text) as unknown) : {};
}

/**
 * 逐行解析 Connection Gateway 返回的 `application/x-ndjson` 流式分片。
 */
export async function* readGatewayNdjsonStream(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): AsyncIterable<GatewayStreamChunk> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let streamDone = false;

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
        streamDone = true;
        const trailing = buffer.trim();
        if (trailing) {
          yield GatewayStreamChunkSchema.parse(JSON.parse(trailing));
        }
        return;
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (!streamDone) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}
