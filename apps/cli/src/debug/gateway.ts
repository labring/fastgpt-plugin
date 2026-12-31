import { randomUUID } from 'node:crypto';

import {
  GATEWAY_WS_PROTOCOL,
  GatewayProtocolErrorCode,
  GatewayWsCloseCode,
  type GatewayWsServerMessage,
  GatewayWsServerMessageSchema
} from '@fastgpt-plugin/connection-gateway-protocol';

import { ConnectionGatewayPluginDebugRequestPayloadSchema } from '@domain/value-objects/connection-gateway-debug.vo';
import {
  PluginStreamMessageSchema,
  type PluginStreamMessageType
} from '@domain/value-objects/plugin-stream.vo';

import type { LocalDebugRuntime } from './runtime';
import { type DebugPluginSnapshot, runDebugPlugin } from './session';

export type DebugGatewaySession = {
  id: string;
  connId: string;
  namespace: string;
  nodeId: string;
  source?: string;
  sessionScope: {
    source?: string;
  };
};

export type DebugGatewayClientOptions = {
  gatewayUrl: string;
  connectToken: string;
  userId: string;
  teamId?: string;
  source?: string;
  fastgptBaseUrl: string;
  tokenTtlMs: number;
  reconnect?: boolean;
  reconnectIntervalMs?: number;
  resolveReconnectOptions?: () => Promise<DebugGatewayClientOptions>;
};

export type DebugGatewayTarget = {
  runtime: LocalDebugRuntime;
  snapshot: DebugPluginSnapshot;
  invokeBridge?: {
    bind(traceId: string, input: { invokeToken: string }): void;
    release(traceId: string): void;
    abortAll?(): void;
  };
};

export type DebugGatewayClient = {
  session: DebugGatewaySession;
  updateTargets(targets: DebugGatewayTarget[]): void;
  reconnect?(): void;
  close(): void;
  closed: Promise<void>;
};

const NON_RETRYABLE_ERROR_CODES = new Set<string>([
  GatewayProtocolErrorCode.connectionAlreadyExists,
  GatewayProtocolErrorCode.unsupportedProtocol
]);
const NON_RETRYABLE_CLOSE_CODES = new Set<number>([
  GatewayWsCloseCode.replacedByNewConnection,
  GatewayWsCloseCode.revoked
]);
const DEFAULT_HEARTBEAT_INTERVAL_MS = 5_000;
const DEFAULT_METADATA_ACK_TIMEOUT_MS = 15_000;

type PendingFrameAck = {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export async function connectDebugGateway({
  targets,
  options,
  onLog,
  onReconnect
}: {
  targets: DebugGatewayTarget[];
  options: DebugGatewayClientOptions;
  onLog?: (message: string) => void;
  onReconnect?: (session: DebugGatewaySession) => void;
}): Promise<DebugGatewayClient> {
  if (targets.length === 0) {
    throw new Error('Gateway debug targets cannot be empty');
  }

  if (options.reconnect) {
    return connectReconnectingDebugGateway({ targets, options, onLog, onReconnect });
  }

  return connectSingleDebugGateway({ targets, options, onLog });
}

async function connectReconnectingDebugGateway({
  targets,
  options,
  onLog,
  onReconnect
}: {
  targets: DebugGatewayTarget[];
  options: DebugGatewayClientOptions;
  onLog?: (message: string) => void;
  onReconnect?: (session: DebugGatewaySession) => void;
}): Promise<DebugGatewayClient> {
  let closed = false;
  let current: DebugGatewayClient | null = null;
  let currentSession: DebugGatewaySession | null = null;
  let latestTargets = targets;
  let hasAttemptedConnection = false;
  let currentOptions = options;
  let initialSettled = false;
  let resolveInitial!: (session: DebugGatewaySession) => void;
  let rejectInitial!: (error: unknown) => void;
  const initialConnectPromise = new Promise<DebugGatewaySession>((resolve, reject) => {
    resolveInitial = resolve;
    rejectInitial = reject;
  });
  const resolveReconnectOptions = options.resolveReconnectOptions;
  const intervalMs = Math.max(100, options.reconnectIntervalMs ?? 2_000);

  const closedPromise = (async () => {
    while (!closed) {
      try {
        const attemptOptions =
          hasAttemptedConnection && resolveReconnectOptions
            ? await resolveReconnectOptions()
            : currentOptions;
        hasAttemptedConnection = true;
        currentOptions = {
          ...attemptOptions,
          resolveReconnectOptions
        };
        current = await connectSingleDebugGateway({
          targets: latestTargets,
          options: currentOptions,
          onLog
        });
        if (currentSession) {
          onReconnect?.(current.session);
        }
        currentSession = current.session;
        if (!initialSettled) {
          initialSettled = true;
          resolveInitial(current.session);
        }
        await current.closed;
      } catch (error) {
        if (closed) {
          return;
        }

        if (isNonRetryableGatewayError(error)) {
          closed = true;
          // 首次建连即遇不可重试错误：通过 initialConnectPromise 透传原始异常，避免 closedPromise 产生 UnhandledRejection。
          if (!initialSettled) {
            initialSettled = true;
            rejectInitial(error);
            return;
          }
          throw error;
        }

        onLog?.(`Connection Gateway 调试通道断开: ${formatErrorMessage(error)}`);
      } finally {
        current = null;
      }

      if (!closed) {
        onLog?.(`将在 ${intervalMs}ms 后重连 Connection Gateway。`);
        await delay(intervalMs);
      }
    }

    if (!initialSettled) {
      initialSettled = true;
      rejectInitial(new Error('Connection Gateway debug session was closed before connecting'));
    }
  })();

  const initialSession = await initialConnectPromise;

  return {
    session: initialSession,
    updateTargets(nextTargets) {
      latestTargets = nextTargets;
      current?.updateTargets(nextTargets);
    },
    reconnect() {
      current?.close();
    },
    close() {
      closed = true;
      current?.close();
    },
    closed: closedPromise
  };
}

async function connectSingleDebugGateway({
  targets,
  options,
  onLog
}: {
  targets: DebugGatewayTarget[];
  options: DebugGatewayClientOptions;
  onLog?: (message: string) => void;
}): Promise<DebugGatewayClient> {
  const socket = await openWebSocket(options.gatewayUrl);
  let targetsByPluginId = createTargetsByPluginId(targets);
  const activeRequests = new Map<string, (reason?: string) => void>();
  const pendingFrameAcks = new Map<string, PendingFrameAck>();
  let closed = false;
  let initComplete = false;
  let authedSettled = false;
  let preReturnCloseError: Error | null = null;
  let session: DebugGatewaySession | null = null;
  let stopHeartbeat: () => void = () => undefined;
  let authedResolve: (result: { session: DebugGatewaySession; heartbeatIntervalMs: number }) => void;
  let authedReject: (error: Error) => void;
  const authed = new Promise<{ session: DebugGatewaySession; heartbeatIntervalMs: number }>(
    (resolve, reject) => {
      authedResolve = (result) => {
        if (authedSettled) return;
        authedSettled = true;
        resolve(result);
      };
      authedReject = (error) => {
        if (authedSettled) return;
        authedSettled = true;
        reject(error);
      };
    }
  );
  // 防止 sendMessage('auth') 抛错早返时 socket.close() 触发 authedReject 导致未处理拒绝。
  authed.catch(() => {});

  const rejectAllPendingAcks = (error: Error) => {
    for (const [frameId, pending] of pendingFrameAcks.entries()) {
      clearTimeout(pending.timer);
      pendingFrameAcks.delete(frameId);
      pending.reject(error);
    }
  };

  const closedPromise = new Promise<void>((resolve, reject) => {
    socket.addEventListener('close', (event) => {
      closed = true;
      stopHeartbeat();
      for (const cancel of activeRequests.values()) {
        cancel('gateway_disconnected');
      }
      activeRequests.clear();
      for (const target of targetsByPluginId.values()) {
        target.invokeBridge?.abortAll?.();
      }
      const closeCode = typeof event === 'object' && event && 'code' in event ? Number(event.code) : 1000;
      const closeReason =
        typeof event === 'object' && event && 'reason' in event && typeof event.reason === 'string'
          ? event.reason
          : '';
      const closeDetail = `code=${closeCode}${closeReason ? `, reason=${closeReason}` : ''}`;
      const closeError = NON_RETRYABLE_CLOSE_CODES.has(closeCode)
        ? createGatewayError(
            GatewayProtocolErrorCode.connectionAlreadyExists,
            `Connection closed by server (${closeDetail})`
          )
        : new Error(`Connection closed before initialization completed (${closeDetail})`);

      rejectAllPendingAcks(closeError);

      // 初始化完成返回调用方之前（包括 auth 与初始 metadata ack 窗口期）断连，统一由 connectSingleDebugGateway
      // 向上抛错并 resolve closedPromise，防止未交付调用方的 closedPromise 触发 UnhandledPromiseRejection。
      if (!initComplete) {
        preReturnCloseError = closeError;
        authedReject(closeError);
        resolve();
        return;
      }

      if (NON_RETRYABLE_CLOSE_CODES.has(closeCode)) {
        reject(closeError);
        return;
      }
      resolve();
    });
    socket.addEventListener('error', () => {
      onLog?.('Connection Gateway WebSocket 错误');
    });
  });

  socket.addEventListener('message', (event) => {
    let message: GatewayWsServerMessage;
    try {
      message = parseWsServerMessage(event.data);
    } catch (error) {
      const parseError = new Error(
        `Connection Gateway 下行消息格式非法: ${formatErrorMessage(error)}`
      );
      onLog?.(parseError.message);
      if (!initComplete) {
        preReturnCloseError = parseError;
        authedReject(parseError);
        rejectAllPendingAcks(parseError);
      }
      socket.close();
      return;
    }

    if (message.type === 'authed') {
      session = {
        id: message.connId,
        connId: message.connId,
        namespace: message.namespace,
        nodeId: message.nodeId,
        source: options.source,
        sessionScope: {
          source: options.source
        }
      };
      authedResolve({
        session,
        heartbeatIntervalMs: message.heartbeatIntervalMs
      });
      return;
    }

    if (message.type === 'heartbeat') {
      return;
    }

    if (message.type === 'frame.ack') {
      const pending = pendingFrameAcks.get(message.frameId);
      if (pending) {
        clearTimeout(pending.timer);
        pendingFrameAcks.delete(message.frameId);
        if (message.ok) {
          pending.resolve();
        } else {
          pending.reject(
            new Error(
              `Connection Gateway 业务帧确认失败 (${message.frameId}): ${message.message ?? 'unknown'}`
            )
          );
        }
        return;
      }
      if (!message.ok) {
        onLog?.(
          `Connection Gateway 业务帧确认失败 (${message.frameId}): ${message.message ?? 'unknown'}`
        );
      }
      return;
    }

    if (message.type === 'error') {
      const error = createGatewayError(message.code, message.message);
      if (!session) {
        authedReject(error);
      }
      onLog?.(`Connection Gateway 错误: ${message.code} ${message.message}`);
      return;
    }

    if (message.type === 'stream.cancel') {
      const cancel = activeRequests.get(message.streamId);
      if (cancel) {
        onLog?.(`收到远程调试取消请求: ${message.streamId}`);
        cancel(message.reason);
      }
      return;
    }

    if (message.type === 'stream.open') {
      if (!session) {
        authedReject(new Error('Gateway stream.open received before auth completed'));
        return;
      }

      void handleStreamOpen({
        socket,
        session,
        targetsByPluginId,
        activeRequests,
        streamId: message.streamId,
        payload: message.payload,
        onLog
      }).catch(async (error) => {
        if (!closed && socket.readyState === WebSocket.OPEN) {
          await sendMessage(socket, {
            protocol: GATEWAY_WS_PROTOCOL,
            type: 'stream.error',
            streamId: message.streamId,
            message: formatErrorMessage(error)
          }).catch(() => {});
        }
      });
    }
  });

  await sendMessage(socket, {
    protocol: GATEWAY_WS_PROTOCOL,
    type: 'auth',
    requestId: randomUUID(),
    token: options.connectToken
  }).catch(async (error) => {
    socket.close();
    throw error;
  });

  const { session: authedSession, heartbeatIntervalMs } = await authed;
  try {
    await sendMetadataFrame({
      socket,
      targets,
      source: options.source,
      pendingFrameAcks
    });
  } catch (error) {
    socket.close();
    throw error;
  }
  if (closed) {
    throw preReturnCloseError ?? new Error('Connection Gateway WebSocket closed during initialization');
  }

  initComplete = true;
  stopHeartbeat = startGatewayHeartbeat(
    socket,
    heartbeatIntervalMs || DEFAULT_HEARTBEAT_INTERVAL_MS
  );
  onLog?.(`已连接 Connection Gateway connId: ${authedSession.connId}`);

  return {
    session: authedSession,
    updateTargets(nextTargets) {
      targetsByPluginId = createTargetsByPluginId(nextTargets);
      void sendMetadataFrame({
        socket,
        targets: nextTargets,
        source: options.source
      }).catch((error) => {
        onLog?.(`Connection Gateway metadata 帧发送失败: ${formatErrorMessage(error)}`);
      });
      onLog?.(
        `已热更新本地调试插件: ${nextTargets.map((target) => target.snapshot.pluginId).join(', ')}`
      );
    },
    close() {
      if (!closed) {
        stopHeartbeat();
        socket.close();
      }
    },
    closed: closedPromise
  };
}

async function sendMetadataFrame({
  socket,
  targets,
  source,
  pendingFrameAcks,
  ackTimeoutMs = DEFAULT_METADATA_ACK_TIMEOUT_MS
}: {
  socket: WebSocket;
  targets: DebugGatewayTarget[];
  source?: string;
  pendingFrameAcks?: Map<string, PendingFrameAck>;
  ackTimeoutMs?: number;
}): Promise<void> {
  const frameId = randomUUID();
  let ackPromise: Promise<void> | null = null;

  if (pendingFrameAcks) {
    ackPromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingFrameAcks.delete(frameId);
        reject(
          new Error(
            `Connection Gateway metadata frame ack timed out after ${ackTimeoutMs}ms (${frameId})`
          )
        );
      }, ackTimeoutMs);
      if (typeof timer === 'object' && timer && 'unref' in timer) {
        (timer as { unref(): void }).unref();
      }
      pendingFrameAcks.set(frameId, { resolve, reject, timer });
    });
  }

  try {
    await sendMessage(socket, {
      protocol: GATEWAY_WS_PROTOCOL,
      type: 'frame',
      frameId,
      payload: {
        kind: 'plugin-debug.metadata',
        targets: makePluginDebugMetadataTargets(targets, source)
      }
    });
  } catch (error) {
    const pending = pendingFrameAcks?.get(frameId);
    if (pending) {
      clearTimeout(pending.timer);
      pendingFrameAcks?.delete(frameId);
    }
    throw error;
  }

  if (ackPromise) {
    await ackPromise;
  }
}

function startGatewayHeartbeat(socket: WebSocket, intervalMs: number): () => void {
  const timer = setInterval(() => {
    void sendMessage(socket, {
      protocol: GATEWAY_WS_PROTOCOL,
      type: 'heartbeat',
      ts: Date.now()
    }).catch(() => {
      socket.close();
    });
  }, intervalMs);

  if (typeof timer === 'object' && timer && 'unref' in timer) {
    (timer as { unref(): void }).unref();
  }

  return () => {
    clearInterval(timer);
  };
}

function createTargetsByPluginId(targets: DebugGatewayTarget[]): Map<string, DebugGatewayTarget> {
  return new Map(targets.map((target) => [target.snapshot.pluginId, target]));
}

async function handleStreamOpen({
  socket,
  session,
  targetsByPluginId,
  activeRequests,
  streamId,
  payload,
  onLog
}: {
  socket: WebSocket;
  session: DebugGatewaySession;
  targetsByPluginId: Map<string, DebugGatewayTarget>;
  activeRequests: Map<string, (reason?: string) => void>;
  streamId: string;
  payload: unknown;
  onLog?: (message: string) => void;
}): Promise<void> {
  const request = ConnectionGatewayPluginDebugRequestPayloadSchema.parse(payload);
  const source = request.payload.source ?? session.source;
  if (!source) {
    throw new Error('Gateway debug request missing source');
  }
  const pluginId = request.payload.pluginId;
  if (!pluginId) {
    throw new Error('Gateway debug request missing pluginId');
  }
  const target = targetsByPluginId.get(pluginId);
  if (!target) {
    throw new Error(`Gateway debug target not found: ${source} ${pluginId}`);
  }

  const traceId = streamId;
  onLog?.(`收到远程调试请求: ${source} ${pluginId} ${streamId}`);

  const abortController = new AbortController();
  const cancelRequest = (reason?: string) => {
    abortController.abort(reason);
    target.invokeBridge?.release(traceId);
  };
  activeRequests.set(streamId, cancelRequest);

  try {
    target.invokeBridge?.bind(traceId, {
      invokeToken: request.payload.systemVar.invokeToken
    });

    await runDebugPlugin({
      runtime: target.runtime,
      snapshot: target.snapshot,
      toolId: request.payload.childId,
      eventName: request.eventName,
      input: request.payload.input,
      remoteDatasetId: request.payload.remoteDatasetId,
      secrets: request.payload.secrets,
      systemVar: request.payload.systemVar,
      requestId: streamId,
      traceId,
      signal: abortController.signal,
      onStreamMessage: async (message: PluginStreamMessageType) => {
        if (abortController.signal.aborted) {
          return;
        }
        await sendMessage(socket, {
          protocol: GATEWAY_WS_PROTOCOL,
          type: 'stream.data',
          streamId,
          payload: PluginStreamMessageSchema.parse(message)
        });
      }
    });

    if (abortController.signal.aborted) {
      return;
    }

    await sendMessage(socket, {
      protocol: GATEWAY_WS_PROTOCOL,
      type: 'stream.end',
      streamId
    });
  } catch (error) {
    if (abortController.signal.aborted) {
      return;
    }
    throw error;
  } finally {
    activeRequests.delete(streamId);
    target.invokeBridge?.release(traceId);
  }
}

function makePluginDebugMetadataTargets(targets: DebugGatewayTarget[], source?: string) {
  return targets.map((target) => ({
    source,
    pluginId: target.snapshot.pluginId,
    version: target.snapshot.version,
    type: target.snapshot.type,
    name: target.snapshot.name,
    description: target.snapshot.description,
    author: target.snapshot.author,
    tags: target.snapshot.tags,
    permissions: target.snapshot.permissions,
    secretSchema: target.snapshot.secretSchema,
    ...(target.snapshot.inputSchema ? { inputSchema: target.snapshot.inputSchema } : {}),
    ...(target.snapshot.supportedEvents
      ? { supportedEvents: target.snapshot.supportedEvents }
      : {}),
    ...(target.snapshot.meta ? { meta: target.snapshot.meta } : {}),
    isToolSet: target.snapshot.isToolSet,
    tools: target.snapshot.tools
  }));
}

async function openWebSocket(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.addEventListener(
      'open',
      () => {
        resolve(socket);
      },
      { once: true }
    );
    socket.addEventListener(
      'error',
      () => {
        reject(new Error(`Connection Gateway WebSocket connect failed: ${url}`));
      },
      { once: true }
    );
  });
}

async function sendMessage(socket: WebSocket, message: unknown): Promise<void> {
  if (socket.readyState !== WebSocket.OPEN) {
    throw new Error('Connection Gateway WebSocket is not open');
  }

  socket.send(JSON.stringify(message));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function createGatewayError(code: string, message: string): Error {
  const error = new Error(message);
  Object.assign(error, { code });
  return error;
}

function isNonRetryableGatewayError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const code = 'code' in error ? (error as Error & { code?: string }).code : undefined;
  return typeof code === 'string' && NON_RETRYABLE_ERROR_CODES.has(code);
}

function parseWsServerMessage(data: unknown): GatewayWsServerMessage {
  const text =
    typeof data === 'string'
      ? data
      : data instanceof ArrayBuffer
        ? Buffer.from(data).toString('utf8')
        : ArrayBuffer.isView(data)
          ? Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')
          : String(data);

  return GatewayWsServerMessageSchema.parse(JSON.parse(text));
}
