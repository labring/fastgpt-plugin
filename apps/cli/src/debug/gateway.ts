import { randomUUID } from 'node:crypto';

import {
  type ConnectionGatewayEnvelope,
  type ConnectionGatewaySession,
  type ConnectionGatewayWsServerMessage,
  ConnectionGatewayWsServerMessageSchema
} from '@domain/value-objects/connection-gateway.vo';
import {
  CONNECTION_GATEWAY_PLUGIN_DEBUG_INVOKE_CAPABILITY,
  ConnectionGatewayPluginDebugCancelPayloadSchema,
  ConnectionGatewayPluginDebugRequestPayloadSchema
} from '@domain/value-objects/connection-gateway-debug.vo';
import { PluginStreamMessageSchema, type PluginStreamMessageType } from '@domain/value-objects/plugin-stream.vo';

import type { LocalDebugRuntime } from './runtime';
import { type DebugPluginSnapshot, runDebugPlugin } from './session';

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
  session: ConnectionGatewaySession;
  updateTargets(targets: DebugGatewayTarget[]): void;
  reconnect?(): void;
  close(): void;
  closed: Promise<void>;
};

const GATEWAY_DUPLICATE_CONNECTION_CODE = 'connection_gateway.session_already_bound';
const GATEWAY_HEARTBEAT_INTERVAL_MS = 5_000;

export async function connectDebugGateway({
  targets,
  options,
  onLog,
  onReconnect
}: {
  targets: DebugGatewayTarget[];
  options: DebugGatewayClientOptions;
  onLog?: (message: string) => void;
  onReconnect?: (session: ConnectionGatewaySession) => void;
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
  onReconnect?: (session: ConnectionGatewaySession) => void;
}): Promise<DebugGatewayClient> {
  let closed = false;
  let current: DebugGatewayClient | null = null;
  let currentSession: ConnectionGatewaySession | null = null;
  let latestTargets = targets;
  let hasAttemptedConnection = false;
  let currentOptions = options;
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
        await current.closed;
      } catch (error) {
        if (closed) {
          return;
        }

        if (isDuplicateConnectionError(error)) {
          closed = true;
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
  })();

  while (!currentSession && !closed) {
    await delay(10);
  }

  if (!currentSession) {
    throw new Error('Connection Gateway debug session was closed before connecting');
  }

  return {
    session: currentSession,
    updateTargets(targets) {
      latestTargets = targets;
      current?.updateTargets(targets);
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
  let closed = false;
  let session: ConnectionGatewaySession | null = null;
  let stopHeartbeat: () => void = () => undefined;
  let boundResolve: (session: ConnectionGatewaySession) => void;
  let boundReject: (error: Error) => void;
  const bound = new Promise<ConnectionGatewaySession>((resolve, reject) => {
    boundResolve = resolve;
    boundReject = reject;
  });

  const closedPromise = new Promise<void>((resolve) => {
    socket.addEventListener('close', () => {
      closed = true;
      stopHeartbeat();
      for (const cancel of activeRequests.values()) {
        cancel();
      }
      activeRequests.clear();
      for (const target of targetsByPluginId.values()) {
        target.invokeBridge?.abortAll?.();
      }
      resolve();
    });
    socket.addEventListener('error', () => {
      onLog?.('Connection Gateway WebSocket 错误');
    });
  });

  socket.addEventListener('message', (event) => {
    const message = parseWsServerMessage(event.data);
    if (message.type === 'bound') {
      session = message.session;
      boundResolve(message.session);
      return;
    }

    if (message.type === 'heartbeat') {
      return;
    }

    if (message.type === 'error') {
      const error = createGatewayError(message.code, message.message);
      if (!session) {
        boundReject(error);
      }
      onLog?.(`Connection Gateway 错误: ${message.code} ${message.message}`);
      return;
    }

    if (message.type === 'envelope') {
      const envelope = message.envelope;
      if (!session) {
        boundReject(new Error('Gateway envelope received before session bound'));
        return;
      }
      void handleGatewayEnvelope({
        socket,
        session,
        targetsByPluginId,
        activeRequests,
        envelope,
        onLog
      }).catch(async (error) => {
        if (
          session &&
          envelope.type === 'request' &&
          !closed &&
          socket.readyState === WebSocket.OPEN
        ) {
          await sendEnvelope(socket, makeErrorEnvelope(session, envelope, error)).catch(() => {});
        }
      });
    }
  });

  await sendMessage(socket, {
    protocol: 'connection-gateway.ws.v1',
    type: 'bind',
    requestId: randomUUID(),
    token: options.connectToken,
    metadata: makePluginDebugMetadata(targets, options.source)
  }).catch(async (error) => {
    socket.close();
    throw error;
  });

  const boundSession = await bound;
  stopHeartbeat = startGatewayHeartbeat(socket);
  onLog?.(`已连接 Connection Gateway session: ${boundSession.id}`);

  return {
    session: boundSession,
    updateTargets(targets) {
      targetsByPluginId = createTargetsByPluginId(targets);
      void updateGatewayMetadata({
        socket,
        targets,
        options,
        onLog
      });
      onLog?.(
        `已热更新本地调试插件: ${targets.map((target) => target.snapshot.pluginId).join(', ')}`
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

async function updateGatewayMetadata({
  socket,
  targets,
  options,
  onLog
}: {
  socket: WebSocket;
  targets: DebugGatewayTarget[];
  options: DebugGatewayClientOptions;
  onLog?: (message: string) => void;
}): Promise<void> {
  try {
    await sendMessage(socket, {
      protocol: 'connection-gateway.ws.v1',
      type: 'metadata',
      requestId: randomUUID(),
      metadata: makePluginDebugMetadata(targets, options.source)
    });
  } catch (error) {
    onLog?.(`Connection Gateway metadata 更新失败: ${formatErrorMessage(error)}`);
  }
}

function startGatewayHeartbeat(socket: WebSocket): () => void {
  const timer = setInterval(() => {
    void sendMessage(socket, {
      protocol: 'connection-gateway.ws.v1',
      type: 'heartbeat',
      ts: Date.now()
    }).catch(() => {
      socket.close();
    });
  }, GATEWAY_HEARTBEAT_INTERVAL_MS);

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

async function handleGatewayEnvelope({
  socket,
  session,
  targetsByPluginId,
  activeRequests,
  envelope,
  onLog
}: {
  socket: WebSocket;
  session: ConnectionGatewaySession;
  targetsByPluginId: Map<string, DebugGatewayTarget>;
  activeRequests: Map<string, (reason?: string) => void>;
  envelope: ConnectionGatewayEnvelope;
  onLog?: (message: string) => void;
}): Promise<void> {
  if (envelope.type === 'event') {
    handleCancelEvent(envelope, activeRequests, onLog);
    return;
  }

  if (envelope.type !== 'request') {
    return;
  }

  const request = ConnectionGatewayPluginDebugRequestPayloadSchema.parse(envelope.payload);
  const source = request.payload.source ?? session.sessionScope.source;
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
  const requestId = requiredRequestId(envelope);
  const traceId = envelope.traceId ?? requestId;
  onLog?.(`收到远程调试请求: ${source} ${pluginId} ${envelope.requestId ?? '-'}`);

  const abortController = new AbortController();
  const cancelRequest = (reason?: string) => {
    abortController.abort(reason);
    target.invokeBridge?.release(traceId);
  };
  activeRequests.set(requestId, cancelRequest);

  try {
    await sendEnvelope(socket, {
      protocol: 'connection-gateway.v1',
      sessionId: session.id,
      generation: session.generation,
      requestId,
      type: 'response',
      consumerType: session.consumerType,
      capability: CONNECTION_GATEWAY_PLUGIN_DEBUG_INVOKE_CAPABILITY,
      traceId: envelope.traceId,
      createdAt: Date.now(),
      payload: {
        kind: 'plugin-debug.accepted'
      }
    });

    if (abortController.signal.aborted) {
      return;
    }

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
      requestId,
      traceId,
      signal: abortController.signal,
      onStreamMessage: async (message) => {
        if (abortController.signal.aborted) {
          return;
        }
        await sendStreamChunk(socket, session, envelope, message);
      }
    });

    if (abortController.signal.aborted) {
      return;
    }

    await sendEnvelope(socket, {
      protocol: 'connection-gateway.v1',
      sessionId: session.id,
      generation: session.generation,
      requestId,
      type: 'stream',
      consumerType: session.consumerType,
      capability: CONNECTION_GATEWAY_PLUGIN_DEBUG_INVOKE_CAPABILITY,
      traceId: envelope.traceId,
      createdAt: Date.now(),
      payload: {
        kind: 'plugin-debug.stream',
        event: 'end'
      }
    });
  } catch (error) {
    if (abortController.signal.aborted) {
      return;
    }
    throw error;
  } finally {
    activeRequests.delete(requestId);
    target.invokeBridge?.release(traceId);
  }
}

function handleCancelEvent(
  envelope: ConnectionGatewayEnvelope,
  activeRequests: Map<string, (reason?: string) => void>,
  onLog?: (message: string) => void
): void {
  const cancelPayload = ConnectionGatewayPluginDebugCancelPayloadSchema.safeParse(envelope.payload);
  if (!cancelPayload.success || !envelope.requestId) {
    return;
  }

  const cancel = activeRequests.get(envelope.requestId);
  if (cancel) {
    onLog?.(`收到远程调试取消请求: ${envelope.requestId}`);
    cancel(cancelPayload.data.reason);
  }
}

async function sendStreamChunk(
  socket: WebSocket,
  session: ConnectionGatewaySession,
  request: ConnectionGatewayEnvelope,
  message: PluginStreamMessageType
): Promise<void> {
  await sendEnvelope(socket, {
    protocol: 'connection-gateway.v1',
    sessionId: session.id,
    generation: session.generation,
    requestId: requiredRequestId(request),
    type: 'stream',
    consumerType: session.consumerType,
    capability: CONNECTION_GATEWAY_PLUGIN_DEBUG_INVOKE_CAPABILITY,
    traceId: request.traceId,
    createdAt: Date.now(),
    payload: {
      kind: 'plugin-debug.stream',
      event: 'chunk',
      data: PluginStreamMessageSchema.parse(message)
    }
  });
}

function makeErrorEnvelope(
  session: ConnectionGatewaySession,
  request: ConnectionGatewayEnvelope,
  error: unknown
): ConnectionGatewayEnvelope {
  return {
    protocol: 'connection-gateway.v1',
    sessionId: session.id,
    generation: session.generation,
    requestId: request.requestId,
    type: 'stream',
    consumerType: session.consumerType,
    capability: CONNECTION_GATEWAY_PLUGIN_DEBUG_INVOKE_CAPABILITY,
    traceId: request.traceId,
    createdAt: Date.now(),
    payload: {
      kind: 'plugin-debug.stream',
      event: 'error',
      message: error instanceof Error ? error.message : String(error)
    }
  };
}

function makePluginDebugMetadata(
  targets: DebugGatewayTarget[],
  source?: string
): Record<string, unknown> {
  return {
    pluginDebug: {
      targets: targets.map((target) => ({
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
      }))
    }
  };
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

async function sendEnvelope(socket: WebSocket, envelope: ConnectionGatewayEnvelope): Promise<void> {
  await sendMessage(socket, {
    protocol: 'connection-gateway.ws.v1',
    type: 'envelope',
    envelope
  });
}

async function sendMessage(socket: WebSocket, message: unknown): Promise<void> {
  if (socket.readyState !== WebSocket.OPEN) {
    throw new Error('Connection Gateway WebSocket is not open');
  }

  socket.send(JSON.stringify(message));
}

function requiredRequestId(envelope: ConnectionGatewayEnvelope): string {
  if (!envelope.requestId) {
    throw new Error('Gateway request envelope missing requestId');
  }

  return envelope.requestId;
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

function isDuplicateConnectionError(error: unknown): boolean {
  return (
    error instanceof Error &&
    ('code' in error ? (error as Error & { code?: string }).code === GATEWAY_DUPLICATE_CONNECTION_CODE : false)
  );
}

function parseWsServerMessage(data: unknown): ConnectionGatewayWsServerMessage {
  const text =
    typeof data === 'string'
      ? data
      : data instanceof ArrayBuffer
        ? Buffer.from(data).toString('utf8')
        : ArrayBuffer.isView(data)
          ? Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')
          : String(data);

  return ConnectionGatewayWsServerMessageSchema.parse(JSON.parse(text));
}
