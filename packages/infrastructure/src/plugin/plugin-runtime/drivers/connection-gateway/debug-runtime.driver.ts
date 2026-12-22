import {
  ConnectionGatewayClient,
  type GatewayStreamChunk
} from '@fastgpt-plugin/connection-gateway-protocol';

import type { PluginRuntimeConfigType } from '@domain/entities/plugin.entity';
import type { PluginDebugConnectionPort } from '@domain/ports/plugin/plugin-debug-connection.port';
import {
  isKnownPluginEvent,
  type PluginInvokeEventNameType,
  type PluginRuntimeInvokeOptions,
  type PluginRuntimeManagerPort
} from '@domain/ports/plugin/plugin-runtime-manager.port';
import { createError } from '@domain/value-objects/error.vo';
import type { PluginUniqueIdType } from '@domain/value-objects/plugin.vo';
import { makePluginDebugSessionSource } from '@domain/value-objects/plugin-debug-session.vo';
import { PluginStreamMessageSchema } from '@domain/value-objects/plugin-stream.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import { StreamData } from '@domain/value-objects/stream.vo';
import { ErrorCode } from '@infrastructure/errors/error.registry';
import { linkAbortController } from '@shared/utils/abort';

export type ConnectionGatewayDebugRuntimeManagerOptions = {
  enabled: boolean;
  debugConnectionStore: PluginDebugConnectionPort;
  gatewayClient?: Pick<ConnectionGatewayClient, 'getConnection' | 'stream'>;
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
  private readonly gatewayClient?: Pick<ConnectionGatewayClient, 'getConnection' | 'stream'>;

  constructor(private readonly options: ConnectionGatewayDebugRuntimeManagerOptions) {
    this.gatewayClient =
      options.gatewayClient ??
      (options.baseUrl
        ? new ConnectionGatewayClient({
            baseUrl: options.baseUrl,
            authToken: options.authToken ?? ''
          })
        : undefined);
  }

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

    if (!this.options.enabled || !this.gatewayClient) {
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
      const connId = await this.resolveLiveConnId(source, options?.signal);
      const requestAbortController = new AbortController();
      const abortRequest = () => {
        requestAbortController.abort(options?.signal?.reason);
      };
      const cleanupListeners = linkAbortController(options?.signal, requestAbortController);

      const chunks = this.gatewayClient.stream(
        connId,
        {
          streamId: options?.invocationId,
          timeoutMs: options?.timeout ?? this.options.requestTimeoutMs,
          cancelReason: 'client_aborted',
          payload: {
            kind: 'plugin-debug.run',
            eventName,
            payload: {
              ...toObjectPayload(payload),
              pluginId: uniqueId.pluginId,
              source
            }
          }
        },
        requestAbortController.signal
      );

      return successResult(
        StreamData.create<R>((stream) => {
          let producerEnded = false;

          stream.onClose(() => {
            cleanupListeners();
            // 仅消费端提前关闭流时才中止网关请求，避免正常 end 误触发 stream.cancel。
            if (!producerEnded) {
              abortRequest();
            }
          });

          void consumeGatewayStreamChunks(chunks, stream, requestAbortController.signal)
            .then(() => {
              producerEnded = true;
              stream.close();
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

  private async resolveLiveConnId(source: string, signal?: AbortSignal): Promise<string> {
    const active = await this.options.debugConnectionStore.getActiveBySource(source);
    if (!active) {
      throw createError(ErrorCode.connectionGatewaySessionNotFound, {
        data: { source }
      });
    }

    const status = await this.gatewayClient!.getConnection(active.connId, signal);
    if (!status || !status.connected) {
      throw createError(ErrorCode.connectionGatewaySessionNotFound, {
        data: {
          source,
          connId: active.connId,
          ownerAlive: false
        }
      });
    }

    return active.connId;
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

async function consumeGatewayStreamChunks<R>(
  chunks: AsyncIterable<GatewayStreamChunk>,
  stream: StreamData<R>,
  signal?: AbortSignal
): Promise<void> {
  for await (const chunk of chunks) {
    if (signal?.aborted) {
      return;
    }

    if (chunk.type === 'data') {
      const parsed = PluginStreamMessageSchema.parse(chunk.payload);
      stream.write(parsed as R);
      continue;
    }

    if (chunk.type === 'error') {
      throw new Error(chunk.message);
    }

    if (chunk.type === 'end') {
      return;
    }
  }
}

