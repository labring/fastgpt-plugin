import type { PluginRuntimeConfigType } from '@domain/entities/plugin.entity';
import {
  isKnownPluginEvent,
  type PluginInvokeEventNameType,
  type PluginRuntimeInvokeOptions,
  type PluginRuntimeManagerPort
} from '@domain/ports/plugin/plugin-runtime-manager.port';
import type { ConnectionGatewayEnvelope } from '@domain/value-objects/connection-gateway.vo';
import {
  CONNECTION_GATEWAY_PLUGIN_DEBUG_CONSUMER_TYPE,
  CONNECTION_GATEWAY_PLUGIN_DEBUG_INVOKE_CAPABILITY,
  ConnectionGatewayPluginDebugResponsePayloadSchema,
  ConnectionGatewayPluginDebugStreamPayloadSchema,
  createPluginDebugCancelPayload
} from '@domain/value-objects/connection-gateway-debug.vo';
import { createError } from '@domain/value-objects/error.vo';
import type { PluginUniqueIdType } from '@domain/value-objects/plugin.vo';
import { makePluginDebugSessionSource } from '@domain/value-objects/plugin-debug-session.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import { StreamData } from '@domain/value-objects/stream.vo';
import { ErrorCode } from '@infrastructure/errors/error.registry';
import { bindAbortListener, linkAbortController } from '@shared/utils/abort';

export type ConnectionGatewayDebugRuntimeManagerOptions = {
  enabled: boolean;
  baseUrl?: string;
  authToken?: string;
  requestTimeoutMs: number;
  sourceForUser?: (input: { userId: string }) => string;
};

export type ConnectionGatewayDebugRuntimeInvokeOptions = PluginRuntimeInvokeOptions & {
  debug?: {
    tmbId?: string;
    userId?: string;
    source?: string;
  };
};

export class ConnectionGatewayDebugRuntimeManager
  implements PluginRuntimeManagerPort<PluginRuntimeConfigType, unknown>
{
  constructor(private readonly options: ConnectionGatewayDebugRuntimeManagerOptions) {}

  async register(): Promise<Result> {
    return successResult({});
  }

  async unregister(): Promise<Result> {
    return successResult({});
  }

  async getConfig(): Promise<Result<PluginRuntimeConfigType>> {
    return successResult({});
  }

  async updateConfig(): Promise<Result> {
    return successResult({});
  }

  async resetConfig(): Promise<Result> {
    return successResult({});
  }

  async status(): Promise<Result<unknown>> {
    return successResult({});
  }

  async globalStatus(): Promise<Result<unknown>> {
    return successResult({});
  }

  async shutdown(): Promise<Result> {
    return successResult({});
  }

  async invoke<
    R = unknown,
    S extends boolean = boolean,
    E extends PluginInvokeEventNameType = PluginInvokeEventNameType,
    P = unknown
  >({
    uniqueId,
    eventName,
    payload,
    returnStream,
    options
  }: {
    uniqueId: PluginUniqueIdType;
    eventName: E;
    payload: P;
    returnStream: S;
    options?: ConnectionGatewayDebugRuntimeInvokeOptions;
  }): Promise<Result<S extends true ? StreamData<R> : R>> {
    if (!isKnownPluginEvent(eventName) || !returnStream) {
      return failureResult(createError(ErrorCode.pluginRuntimeEventNotSupported));
    }

    if (!this.options.enabled || !this.options.baseUrl) {
      return failureResult(createError(ErrorCode.pluginRemoteDebugDisabled));
    }

    const source = this.resolveSource(options?.debug);
    if (!source) {
      return failureResult(
        createError(ErrorCode.pluginRuntimePluginNotFound, {
          message: 'Missing debug source for connection-gateway runtime'
        })
      );
    }

    if (options?.signal?.aborted) {
      return failureResult(
        createError(ErrorCode.pluginInvokeFailed, {
          message: 'Debug runtime invocation aborted'
        })
      );
    }

    try {
      const session = await this.findSessionBySource(source, options?.signal);
      const requestAbortController = new AbortController();
      const abortRequest = () => {
        if (!requestAbortController.signal.aborted) {
          requestAbortController.abort(options?.signal?.reason);
        }
      };
      const cleanupListeners = linkAbortController(options?.signal, requestAbortController);

      const responses = this.publishRequestAndReadStream({
        session,
        invocationId: options?.invocationId,
        timeoutMs: options?.timeout ?? this.options.requestTimeoutMs,
        source,
        pluginId: uniqueId.pluginId,
        eventName,
        payload,
        signal: requestAbortController.signal
      });

      return successResult(
        StreamData.create<R>((stream) => {
          let producerEnded = false;

          stream.onClose(() => {
            cleanupListeners();
            // 仅消费端提前关闭流时才中止网关请求，避免正常结束（end 帧）误触发 plugin-debug.cancel。
            if (!producerEnded) {
              abortRequest();
            }
          });

          void consumeGatewayResponses(responses, stream, requestAbortController.signal, () => {
            producerEnded = true;
          })
            .catch((error) => {
              producerEnded = true;
              if (requestAbortController.signal.aborted) {
                stream.close();
                return;
              }
              stream.fail(error instanceof Error ? error : new Error(String(error)));
            })
            .finally(() => {
              cleanupListeners();
            });
        }) as S extends true ? StreamData<R> : R
      );
    } catch (error) {
      return failureResult(
        createError(ErrorCode.pluginInvokeFailed, {
          cause: error
        })
      );
    }
  }

  private async findSessionBySource(
    source: string,
    signal?: AbortSignal
  ): Promise<GatewayDebugSession> {
    const status = await this.getJson<GatewayStatusResponse>(
      `/internal/sessions/by-source/${encodeURIComponent(source)}/status`,
      signal
    );
    const session = status.data.session;

    if (
      !session ||
      session.consumerType !== CONNECTION_GATEWAY_PLUGIN_DEBUG_CONSUMER_TYPE ||
      session.status !== 'connected' ||
      status.data.ownerAlive !== true
    ) {
      throw createError(ErrorCode.connectionGatewaySessionNotFound, {
        data: {
          source,
          status: session?.status,
          ownerAlive: status.data.ownerAlive
        }
      });
    }

    return session;
  }

  private async *publishRequestAndReadStream({
    session,
    invocationId,
    timeoutMs,
    source,
    pluginId,
    eventName,
    payload,
    signal
  }: {
    session: GatewayDebugSession;
    invocationId?: string;
    timeoutMs: number;
    source: string;
    pluginId: string;
    eventName: PluginInvokeEventNameType;
    payload: unknown;
    signal?: AbortSignal;
  }): AsyncIterable<ConnectionGatewayEnvelope> {
    const response = await fetch(
      `${this.baseUrl}/internal/sessions/${encodeURIComponent(session.id)}/requests:stream`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.options.authToken}`,
          'Content-Type': 'application/json'
        },
        ...(signal ? { signal } : {}),
        body: JSON.stringify({
          timeoutMs,
          cancelPayload: createPluginDebugCancelPayload('client_aborted'),
          envelope: {
            protocol: 'connection-gateway.v1',
            sessionId: session.id,
            generation: session.generation,
            requestId: invocationId,
            type: 'request',
            consumerType: session.consumerType,
            capability: CONNECTION_GATEWAY_PLUGIN_DEBUG_INVOKE_CAPABILITY,
            createdAt: Date.now(),
            payload: {
              kind: 'plugin-debug.run',
              eventName,
              payload: {
                ...toObjectPayload(payload),
                pluginId,
                source
              }
            }
          }
        })
      }
    );

    if (!response.ok || !response.body) {
      const text = await response.text();
      throw new Error(`Gateway stream request failed: ${response.status} ${text}`);
    }

    yield* readNdjsonEnvelopes(response.body, signal);
  }

  private async getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      headers: {
        Authorization: `Bearer ${this.options.authToken}`
      },
      ...(signal ? { signal } : {})
    });
    const text = await response.text();

    if (!response.ok) {
      throw new Error(`Gateway request failed: ${response.status} ${text}`);
    }

    return JSON.parse(text) as T;
  }

  private get baseUrl(): string {
    return this.options.baseUrl?.replace(/\/+$/, '') ?? '';
  }

  private resolveSource(debug: ConnectionGatewayDebugRuntimeInvokeOptions['debug']): string | null {
    if (debug?.source) {
      return debug.source;
    }

    if (debug?.tmbId) {
      return makePluginDebugSessionSource({ tmbId: debug.tmbId });
    }

    if (debug?.userId && this.options.sourceForUser) {
      return this.options.sourceForUser({ userId: debug.userId });
    }

    return null;
  }
}

function toObjectPayload(payload: unknown): Record<string, unknown> {
  return payload && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {};
}

type GatewayDebugSession = {
  id: string;
  consumerType: string;
  generation: number;
  status: string;
};

type GatewayStatusResponse = {
  data: {
    session: GatewayDebugSession | null;
    ownerAlive?: boolean;
  };
};

async function consumeGatewayResponses<R>(
  responses: AsyncIterable<ConnectionGatewayEnvelope>,
  stream: StreamData<R>,
  signal?: AbortSignal,
  onProducerEnd?: () => void
): Promise<void> {
  for await (const envelope of responses) {
    if (signal?.aborted) {
      onProducerEnd?.();
      stream.close();
      return;
    }

    if (envelope.type === 'response') {
      const response = ConnectionGatewayPluginDebugResponsePayloadSchema.parse(envelope.payload);
      if (response.kind === 'plugin-debug.error') {
        throw new Error(response.message);
      }
      continue;
    }

    if (envelope.type !== 'stream') {
      continue;
    }

    const frame = ConnectionGatewayPluginDebugStreamPayloadSchema.parse(envelope.payload);
    if (frame.event === 'chunk') {
      stream.write(frame.data as R);
      continue;
    }

    if (frame.event === 'error') {
      throw new Error(frame.message);
    }

    onProducerEnd?.();
    stream.close();
    return;
  }

  onProducerEnd?.();
  stream.close();
}

async function* readNdjsonEnvelopes(
  body: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): AsyncIterable<ConnectionGatewayEnvelope> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const cleanupAbort = bindAbortListener(signal, () => {
    void reader.cancel().catch(() => {});
  });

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
          yield JSON.parse(line) as ConnectionGatewayEnvelope;
        }
      }

      if (done) {
        const trailing = buffer.trim();
        if (trailing) {
          yield JSON.parse(trailing) as ConnectionGatewayEnvelope;
        }
        return;
      }
    }
  } finally {
    cleanupAbort();
    reader.releaseLock();
  }
}
