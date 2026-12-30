import { randomUUID } from 'node:crypto';

import {
  GATEWAY_WS_PROTOCOL,
  type GatewayConnectionStatus,
  GatewayProtocolErrorCode,
  type GatewayStreamChunk,
  GatewayTokenError,
  GatewayWsClientMessageSchema,
  GatewayWsCloseCode,
  HmacGatewayConnectToken,
  LEGACY_GATEWAY_WS_PROTOCOL
} from '@fastgpt-plugin/connection-gateway-protocol';

import type { GatewayTransportConnection, GatewayTransportRawMessage } from './transports/transport';
import type { ClusterStatePort } from './cluster-state.port';
import { GatewayError, normalizeError } from './gateway-error';
import type { InMemoryConnectionGatewayMetrics } from './metrics';
import { ConnectionGatewayResourceLimiter } from './resource-limiter';
import type { UplinkSinkRegistry } from './uplink-sink.registry';

type StreamChannel = {
  push(chunk: GatewayStreamChunk): void;
  fail(error: Error): void;
  close(): void;
  readonly iterable: AsyncIterable<GatewayStreamChunk>;
};

type ActiveStreamEntry = {
  streamId: string;
  channel: StreamChannel;
  cleanup: () => void;
};

type LiveInboundConnection = {
  connId: string;
  namespace: string;
  transport: GatewayTransportConnection;
  connectedAt: number;
  lastSeenAt: number;
  lastLeaseRenewedAt: number;
  expiresAt: number;
  maxFrameBytes?: number;
  activeStreams: Map<string, ActiveStreamEntry>;
  renewPromise: Promise<boolean> | null;
  closed: boolean;
};

export type InboundPoolManagerOptions = {
  nodeId: string;
  podAddr: string;
  heartbeatIntervalMs: number;
  leaseTtlMs: number;
  authTimeoutMs?: number;
  sweepIntervalMs?: number;
  defaultStreamTimeoutMs?: number;
  maxStreamBufferChunks?: number;
  tokenVerifier: HmacGatewayConnectToken;
  clusterState: ClusterStatePort;
  uplinkSinks: UplinkSinkRegistry;
  limiter: ConnectionGatewayResourceLimiter;
  metrics: InMemoryConnectionGatewayMetrics;
  onError?: (error: Error, context?: Record<string, unknown>) => void;
};

const DEFAULT_AUTH_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_STREAM_BUFFER_CHUNKS = 1_024;

/**
 * 纯入向长连接池管理器（零业务语义）：
 * - 维护 O(1) 内存连接表 Map<connId, LiveInboundConnection> 与内存流多路复用表；
 * - 负责 auth 验签与握手超时、心跳续租与过期驱逐、上行事件分发、零 Redis 载荷的流式请求转发与 abort 取消。
 */
export class InboundPoolManager {
  private readonly liveByConnId = new Map<string, LiveInboundConnection>();
  private readonly connIdByTransportId = new Map<string, string>();
  private readonly authenticatingTransportIds = new Set<string>();
  private readonly authenticatingConnIds = new Set<string>();
  private readonly closedDuringAuthTransportIds = new Set<string>();
  private readonly revokedDuringAuthConnIds = new Map<
    string,
    { reason: string; closeCode: number }
  >();
  private readonly disconnectingByTransportId = new Map<string, Promise<void>>();
  private readonly pendingAuthTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private readonly authTimeoutMs: number;
  private readonly defaultStreamTimeoutMs: number;
  private readonly maxStreamBufferChunks: number;

  constructor(private readonly options: InboundPoolManagerOptions) {
    this.authTimeoutMs = options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
    this.defaultStreamTimeoutMs = options.defaultStreamTimeoutMs ?? 120_000;
    this.maxStreamBufferChunks = options.maxStreamBufferChunks ?? DEFAULT_MAX_STREAM_BUFFER_CHUNKS;
  }

  start(): void {
    if (this.sweepTimer) {
      return;
    }
    const intervalMs = Math.max(
      1_000,
      this.options.sweepIntervalMs ?? Math.floor(this.options.leaseTtlMs / 2)
    );
    this.sweepTimer = setInterval(() => {
      void this.sweepExpiredConnections();
    }, intervalMs);
    if (typeof this.sweepTimer === 'object' && 'unref' in this.sweepTimer) {
      this.sweepTimer.unref();
    }
  }

  handleConnection(transport: GatewayTransportConnection): void {
    this.clearPendingAuthTimer(transport.id);
    const timer = setTimeout(() => {
      this.pendingAuthTimers.delete(transport.id);
      if (
        this.connIdByTransportId.has(transport.id) ||
        this.authenticatingTransportIds.has(transport.id)
      ) {
        return;
      }
      void this.safeSendError(
        transport,
        undefined,
        GatewayProtocolErrorCode.unauthenticated,
        'Authentication handshake timed out'
      ).finally(() => {
        transport.close(GatewayWsCloseCode.authFailed, 'auth timeout');
      });
    }, this.authTimeoutMs);
    if (typeof timer === 'object' && 'unref' in timer) {
      timer.unref();
    }
    this.pendingAuthTimers.set(transport.id, timer);
  }

  isAuthenticating(connId: string): boolean {
    return this.authenticatingConnIds.has(connId);
  }

  async sweepExpiredConnections(now = Date.now()): Promise<number> {
    let evicted = 0;
    for (const live of [...this.liveByConnId.values()]) {
      if (live.closed || live.expiresAt > now) {
        continue;
      }
      evicted += 1;
      this.options.onError?.(
        new Error(`Evicting expired inbound connection ${live.connId}`),
        { connId: live.connId, phase: 'expiredConnectionEvict' }
      );
      live.transport.close(GatewayWsCloseCode.goingAway, 'connection lease expired');
      await this.handleDisconnect(
        live.transport,
        GatewayWsCloseCode.goingAway,
        'connection lease expired'
      );
    }
    return evicted;
  }

  hasLocalConnection(connId: string): boolean {
    const live = this.liveByConnId.get(connId);
    return Boolean(live && !live.closed);
  }

  getLocalConnectionStatus(connId: string): GatewayConnectionStatus | null {
    const live = this.liveByConnId.get(connId);
    if (!live || live.closed) {
      return null;
    }

    return {
      connId: live.connId,
      namespace: live.namespace,
      nodeId: this.options.nodeId,
      podAddr: this.options.podAddr,
      connected: true,
      connectedAt: live.connectedAt,
      lastSeenAt: live.lastSeenAt,
      expiresAt: live.expiresAt
    };
  }

  async handleRawMessage(
    transport: GatewayTransportConnection,
    raw: GatewayTransportRawMessage
  ): Promise<void> {
    const existingLive = this.getLiveByTransport(transport);
    try {
      // 入向帧同步校验单连接 maxFrameBytes（若 token 指定）与全局上限，避免超限帧绕过限制。
      this.options.limiter.assertFrameBytes(raw.data, existingLive?.maxFrameBytes);
    } catch (error) {
      const normalized = normalizeError(error);
      this.options.onError?.(normalized, {
        connId: existingLive?.connId,
        phase: 'inboundFrameSize'
      });
      await this.safeSendError(
        transport,
        undefined,
        error instanceof GatewayError ? error.code : GatewayProtocolErrorCode.frameTooLarge,
        normalized.message
      );
      return;
    }

    if (raw.isBinary) {
      if (!existingLive) {
        await this.safeSendError(
          transport,
          undefined,
          GatewayProtocolErrorCode.unauthenticated,
          'Connection must authenticate before sending binary frames'
        );
        return;
      }

      void this.renewLiveLease(existingLive);
      await this.deliverUplinkFrame(existingLive, {
        encoding: 'base64',
        data: raw.data.toString('base64')
      });
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw.data.toString('utf8')) as unknown;
    } catch {
      await this.safeSendError(
        transport,
        undefined,
        GatewayProtocolErrorCode.unsupportedProtocol,
        'Invalid JSON WebSocket message'
      );
      transport.close(GatewayWsCloseCode.protocolError, 'invalid json');
      return;
    }

    if (
      parsedJson &&
      typeof parsedJson === 'object' &&
      (parsedJson as { protocol?: unknown }).protocol === LEGACY_GATEWAY_WS_PROTOCOL
    ) {
      const requestId =
        typeof (parsedJson as { requestId?: unknown }).requestId === 'string'
          ? (parsedJson as { requestId: string }).requestId
          : undefined;
      await this.safeSendError(
        transport,
        requestId,
        GatewayProtocolErrorCode.unsupportedProtocol,
        `Legacy protocol '${LEGACY_GATEWAY_WS_PROTOCOL}' is no longer supported; please upgrade client to '${GATEWAY_WS_PROTOCOL}'`,
        LEGACY_GATEWAY_WS_PROTOCOL
      );
      transport.close(GatewayWsCloseCode.protocolError, 'upgrade to gw.ws.v2');
      return;
    }

    const parsed = GatewayWsClientMessageSchema.safeParse(parsedJson);
    if (!parsed.success) {
      await this.safeSendError(
        transport,
        undefined,
        GatewayProtocolErrorCode.unsupportedProtocol,
        `Invalid ${GATEWAY_WS_PROTOCOL} message: ${parsed.error.issues[0]?.message ?? 'schema error'}`
      );
      return;
    }

    const message = parsed.data;
    if (message.type === 'auth') {
      await this.handleAuth(transport, message.requestId, message.token);
      return;
    }

    const live = this.getLiveByTransport(transport);
    if (!live) {
      await this.safeSendError(
        transport,
        'frameId' in message ? message.frameId : undefined,
        GatewayProtocolErrorCode.unauthenticated,
        'Gateway connection is not authenticated'
      );
      return;
    }

    if (message.type === 'heartbeat') {
      const alive = await this.renewLiveLease(live, { force: true });
      if (!alive || live.closed) {
        return;
      }
      await transport.sendMessage({
        protocol: GATEWAY_WS_PROTOCOL,
        type: 'heartbeat',
        ts: Date.now()
      });
      return;
    }

    // 热数据路径采用节流且非致命的异步续租，避免每帧同步写 Redis 或 Redis 瞬断丢弃流分片。
    void this.renewLiveLease(live);

    if (message.type === 'frame') {
      await this.deliverUplinkFrame(live, message.payload, message.frameId);
      return;
    }

    const stream = live.activeStreams.get(message.streamId);
    if (!stream) {
      return;
    }

    if (message.type === 'stream.data') {
      stream.channel.push({
        type: 'data',
        streamId: message.streamId,
        payload: message.payload
      });
      return;
    }

    if (message.type === 'stream.end') {
      stream.channel.push({
        type: 'end',
        streamId: message.streamId,
        ...(message.payload !== undefined ? { payload: message.payload } : {})
      });
      stream.channel.close();
      stream.cleanup();
      return;
    }

    if (message.type === 'stream.error') {
      stream.channel.push({
        type: 'error',
        streamId: message.streamId,
        ...(message.code ? { code: message.code } : {}),
        message: message.message
      });
      stream.channel.close();
      stream.cleanup();
    }
  }

  async handleDisconnect(
    transport: GatewayTransportConnection,
    code: number,
    reason: string
  ): Promise<void> {
    this.clearPendingAuthTimer(transport.id);

    const existingDisconnect = this.disconnectingByTransportId.get(transport.id);
    if (existingDisconnect) {
      return existingDisconnect;
    }

    if (this.authenticatingTransportIds.has(transport.id)) {
      this.closedDuringAuthTransportIds.add(transport.id);
      return;
    }

    const connId = this.connIdByTransportId.get(transport.id);
    if (!connId) {
      return;
    }

    this.connIdByTransportId.delete(transport.id);
    const live = this.liveByConnId.get(connId);
    if (!live || live.transport.id !== transport.id) {
      return;
    }

    live.closed = true;
    this.liveByConnId.delete(connId);

    for (const stream of [...live.activeStreams.values()]) {
      stream.channel.fail(
        new GatewayError(
          GatewayProtocolErrorCode.connectionClosed,
          409,
          `Gateway connection closed while streaming (code=${code})`
        )
      );
      stream.cleanup();
    }

    const disconnectPromise = (async () => {
      await this.options.clusterState
        .deleteConnectionRoute(connId, this.options.nodeId)
        .catch((error) => {
          this.options.onError?.(normalizeError(error), { connId, phase: 'deleteConnectionRoute' });
        });

      await this.options.uplinkSinks
        .deliver(
          {
            id: randomUUID(),
            kind: 'inbound.disconnected',
            namespace: live.namespace,
            connectionId: connId,
            nodeId: this.options.nodeId,
            timestamp: Date.now(),
            meta: {
              closeCode: String(code),
              ...(reason ? { reason } : {})
            }
          },
          { ignoreMissing: true }
        )
        .catch((error) => {
          this.options.onError?.(normalizeError(error), { connId, phase: 'inbound.disconnected' });
        });
    })();

    this.disconnectingByTransportId.set(transport.id, disconnectPromise);
    try {
      await disconnectPromise;
    } finally {
      if (this.disconnectingByTransportId.get(transport.id) === disconnectPromise) {
        this.disconnectingByTransportId.delete(transport.id);
      }
    }
  }

  async sendFrame(
    connId: string,
    input: { frameId?: string; payload: unknown }
  ): Promise<void> {
    const live = this.requireLocalLive(connId);
    const message = {
      protocol: GATEWAY_WS_PROTOCOL,
      type: 'frame' as const,
      ...(input.frameId ? { frameId: input.frameId } : {}),
      payload: input.payload
    };
    this.options.limiter.assertFrameBytes(message, live.maxFrameBytes);
    await live.transport.sendMessage(message);
  }

  async openStream(
    connId: string,
    input: {
      streamId?: string;
      payload: unknown;
      timeoutMs?: number;
      cancelReason?: string;
      signal?: AbortSignal;
    }
  ): Promise<{ streamId: string; chunks: AsyncIterable<GatewayStreamChunk> }> {
    const live = this.requireLocalLive(connId);
    const streamId = input.streamId ?? randomUUID();

    if (input.signal?.aborted) {
      throw new GatewayError(
        GatewayProtocolErrorCode.connectionClosed,
        499,
        'Stream request aborted before opening'
      );
    }

    if (live.activeStreams.has(streamId)) {
      throw new GatewayError(
        GatewayProtocolErrorCode.connectionAlreadyExists,
        409,
        `Stream ${streamId} is already active on connection ${connId}`,
        { connId, streamId }
      );
    }

    const openMessage = {
      protocol: GATEWAY_WS_PROTOCOL,
      type: 'stream.open' as const,
      streamId,
      payload: input.payload
    };
    this.options.limiter.assertFrameBytes(openMessage, live.maxFrameBytes);
    this.options.limiter.acquireInFlight(connId);
    this.options.metrics.recordStreamStarted();

    const timeoutMs = input.timeoutMs ?? this.defaultStreamTimeoutMs;
    let cleanedUp = false;
    let cancelSent = false;

    const sendCancel = (reason?: string) => {
      if (cancelSent || live.closed) {
        return;
      }
      cancelSent = true;
      void live.transport
        .sendMessage({
          protocol: GATEWAY_WS_PROTOCOL,
          type: 'stream.cancel',
          streamId,
          ...(reason ? { reason } : {})
        })
        .catch(() => {});
    };

    const channel = createStreamChannel({
      maxBufferedChunks: this.maxStreamBufferChunks,
      onOverflow: () => {
        sendCancel('stream_buffer_exceeded');
        channel.fail(
          new GatewayError(
            GatewayProtocolErrorCode.slowConsumer,
            429,
            `Gateway stream buffer exceeded (${this.maxStreamBufferChunks} chunks)`,
            { connId, streamId, limit: this.maxStreamBufferChunks }
          )
        );
        cleanup();
      }
    });

    const timeoutTimer = setTimeout(() => {
      sendCancel('stream_timeout');
      channel.fail(
        new GatewayError(
          GatewayProtocolErrorCode.streamTimeout,
          504,
          `Gateway stream timed out after ${timeoutMs}ms`,
          { connId, streamId, timeoutMs }
        )
      );
      cleanup();
    }, timeoutMs);
    if (typeof timeoutTimer === 'object' && 'unref' in timeoutTimer) {
      timeoutTimer.unref();
    }

    const onAbort = () => {
      sendCancel(input.cancelReason ?? 'client_aborted');
      channel.close();
      cleanup();
    };

    const cleanup = () => {
      if (cleanedUp) {
        return;
      }
      cleanedUp = true;
      clearTimeout(timeoutTimer);
      input.signal?.removeEventListener('abort', onAbort);
      live.activeStreams.delete(streamId);
      this.options.limiter.releaseInFlight(connId);
      this.options.metrics.recordStreamCompleted();
    };

    input.signal?.addEventListener('abort', onAbort, { once: true });
    live.activeStreams.set(streamId, { streamId, channel, cleanup });

    try {
      await live.transport.sendMessage(openMessage);
    } catch (error) {
      cleanup();
      throw error;
    }

    const iterable: AsyncIterable<GatewayStreamChunk> = {
      async *[Symbol.asyncIterator]() {
        try {
          for await (const chunk of channel.iterable) {
            yield chunk;
          }
        } finally {
          // 消费端中途 break/return 时主动通知对端取消在途执行。
          if (!cleanedUp) {
            sendCancel(input.cancelReason ?? 'consumer_closed');
            cleanup();
          }
        }
      }
    };

    return { streamId, chunks: iterable };
  }

  async closeLocalConnection(
    connId: string,
    reason = 'closed by control plane',
    closeCode: number = resolveDefaultCloseCode(reason)
  ): Promise<boolean> {
    const live = this.liveByConnId.get(connId);
    if (live && !live.closed) {
      // 立刻发出关闭帧并同步回收本地表、在途流、Redis 路由与上行断连事件，不等待半开 TCP 30s 超时。
      live.transport.close(closeCode, reason);
      await this.handleDisconnect(live.transport, closeCode, reason);
      return true;
    }

    // 连接仍在鉴权握手期时登记撤销标记，确保 handleAuth 收尾前立即拦截并拒绝发送 authed。
    if (this.authenticatingConnIds.has(connId)) {
      this.revokedDuringAuthConnIds.set(connId, { reason, closeCode });
      return true;
    }

    return false;
  }

  async shutdown(): Promise<void> {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    for (const timer of this.pendingAuthTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingAuthTimers.clear();

    const conns = [...this.liveByConnId.values()];
    await Promise.all(
      conns.map(async (live) => {
        live.transport.close(GatewayWsCloseCode.goingAway, 'gateway shutting down');
        await this.handleDisconnect(
          live.transport,
          GatewayWsCloseCode.goingAway,
          'gateway shutting down'
        );
      })
    );
  }

  private async handleAuth(
    transport: GatewayTransportConnection,
    requestId: string,
    token: string
  ): Promise<void> {
    this.clearPendingAuthTimer(transport.id);

    // 已完成鉴权或正在鉴权的同一传输连接不允许重复 auth，避免覆盖映射导致旧 connId 泄漏。
    if (
      this.connIdByTransportId.has(transport.id) ||
      this.authenticatingTransportIds.has(transport.id)
    ) {
      await this.safeSendError(
        transport,
        requestId,
        GatewayProtocolErrorCode.connectionAlreadyExists,
        'Transport is already authenticated'
      );
      return;
    }

    let authConnId: string | null = null;
    let authNamespace: string | null = null;
    let claimedConnId: string | null = null;
    let uplinkConnected = false;
    let routeWritten = false;
    let registeredLive = false;
    this.authenticatingTransportIds.add(transport.id);
    this.closedDuringAuthTransportIds.delete(transport.id);

    try {
      const claims = this.options.tokenVerifier.verify(token);
      const existing = this.liveByConnId.get(claims.connId);
      if ((existing && !existing.closed) || this.authenticatingConnIds.has(claims.connId)) {
        throw new GatewayError(
          GatewayProtocolErrorCode.connectionAlreadyExists,
          409,
          `Connection ${claims.connId} is already active on this node`
        );
      }

      authConnId = claims.connId;
      authNamespace = claims.namespace;
      claimedConnId = claims.connId;
      this.authenticatingConnIds.add(claims.connId);
      this.revokedDuringAuthConnIds.delete(claims.connId);

      const now = Date.now();
      const expiresAt = now + this.options.leaseTtlMs;
      const live: LiveInboundConnection = {
        connId: claims.connId,
        namespace: claims.namespace,
        transport,
        connectedAt: now,
        lastSeenAt: now,
        lastLeaseRenewedAt: now,
        expiresAt,
        maxFrameBytes: claims.maxFrameBytes,
        activeStreams: new Map(),
        renewPromise: null,
        closed: false
      };

      // 先由上层控制面校验并确认 inbound.connected，再写入跨 Pod Redis 路由；
      // 避免重放或未授权令牌落到其他 Pod 时抢先覆盖/误删原活跃 Pod 的路由。
      try {
        await this.options.uplinkSinks.deliver(
          {
            id: randomUUID(),
            kind: 'inbound.connected',
            namespace: claims.namespace,
            connectionId: claims.connId,
            nodeId: this.options.nodeId,
            timestamp: now
          },
          { ignoreMissing: true }
        );
        uplinkConnected = true;
      } catch (error) {
        throw new GatewayError(
          GatewayProtocolErrorCode.uplinkDeliveryFailed,
          502,
          error instanceof Error ? error.message : 'Upstream rejected connection'
        );
      }

      const abortReasonBeforeRoute = this.checkAuthAborted(transport, claims.connId);
      if (abortReasonBeforeRoute) {
        await this.emitCompensatingDisconnect(
          claims.namespace,
          claims.connId,
          abortReasonBeforeRoute.reason,
          abortReasonBeforeRoute.closeCode
        );
        return;
      }

      const route = {
        connId: claims.connId,
        namespace: claims.namespace,
        nodeId: this.options.nodeId,
        podAddr: this.options.podAddr,
        connectedAt: now,
        lastSeenAt: now,
        expiresAt
      };
      const claimedRoute = await this.options.clusterState.setConnectionRouteIfAbsent(
        route,
        this.options.leaseTtlMs,
        now
      );
      if (!claimedRoute) {
        const existingRoute = await this.options.clusterState.getConnectionRoute(
          claims.connId,
          now
        );
        if (existingRoute && existingRoute.nodeId !== this.options.nodeId) {
          // 另一节点已持有该 connId 路由：绝不覆盖或删除他节点路由，也不向上层补发 disconnect 以免误伤原连接。
          uplinkConnected = false;
          throw new GatewayError(
            GatewayProtocolErrorCode.connectionAlreadyExists,
            409,
            `Connection ${claims.connId} is already active on node ${existingRoute.nodeId}`
          );
        }
        await this.options.clusterState.setConnectionRoute(route, this.options.leaseTtlMs);
      }
      routeWritten = true;

      // 再次检查等待 Redis 路由写入期间是否发生断连或控制面撤销。
      const abortReasonAfterRoute = this.checkAuthAborted(transport, claims.connId);
      if (abortReasonAfterRoute) {
        await this.options.clusterState
          .deleteConnectionRoute(claims.connId, this.options.nodeId)
          .catch(() => {});
        await this.emitCompensatingDisconnect(
          claims.namespace,
          claims.connId,
          abortReasonAfterRoute.reason,
          abortReasonAfterRoute.closeCode
        );
        return;
      }

      // 写入内存连接表并立刻移出 authenticating 集合，确保后续发送 authed 期间若断连或抛错，
      // handleDisconnect 能够完整回收 liveByConnId、Redis 路由并补发 inbound.disconnected。
      this.liveByConnId.set(claims.connId, live);
      this.connIdByTransportId.set(transport.id, claims.connId);
      this.authenticatingTransportIds.delete(transport.id);
      this.authenticatingConnIds.delete(claims.connId);
      claimedConnId = null;
      registeredLive = true;

      await transport.sendMessage({
        protocol: GATEWAY_WS_PROTOCOL,
        type: 'authed',
        requestId,
        connId: claims.connId,
        namespace: claims.namespace,
        nodeId: this.options.nodeId,
        heartbeatIntervalMs: this.options.heartbeatIntervalMs
      });
    } catch (error) {
      const code =
        error instanceof GatewayTokenError || error instanceof GatewayError
          ? error.code
          : GatewayProtocolErrorCode.invalidToken;
      const message = error instanceof Error ? error.message : String(error);
      if (registeredLive) {
        transport.close(GatewayWsCloseCode.authFailed, message);
        await this.handleDisconnect(transport, GatewayWsCloseCode.authFailed, message);
      } else {
        if (routeWritten && authConnId) {
          await this.options.clusterState
            .deleteConnectionRoute(authConnId, this.options.nodeId)
            .catch(() => {});
        }
        if (uplinkConnected && authConnId && authNamespace) {
          await this.emitCompensatingDisconnect(
            authNamespace,
            authConnId,
            message,
            GatewayWsCloseCode.authFailed
          );
        }
        await this.safeSendError(transport, requestId, code, message);
        transport.close(GatewayWsCloseCode.authFailed, message);
      }
    } finally {
      this.authenticatingTransportIds.delete(transport.id);
      this.closedDuringAuthTransportIds.delete(transport.id);
      if (claimedConnId) {
        this.authenticatingConnIds.delete(claimedConnId);
      }
      if (authConnId) {
        this.revokedDuringAuthConnIds.delete(authConnId);
      }
    }
  }

  private checkAuthAborted(
    transport: GatewayTransportConnection,
    connId: string
  ): { reason: string; closeCode: number } | null {
    const revoked = this.revokedDuringAuthConnIds.get(connId);
    if (revoked) {
      this.revokedDuringAuthConnIds.delete(connId);
      transport.close(revoked.closeCode, revoked.reason);
      return revoked;
    }
    if (this.closedDuringAuthTransportIds.has(transport.id)) {
      return { reason: 'closed_during_auth', closeCode: GatewayWsCloseCode.goingAway };
    }
    return null;
  }

  private async emitCompensatingDisconnect(
    namespace: string,
    connId: string,
    reason: string,
    closeCode: number
  ): Promise<void> {
    await this.options.uplinkSinks
      .deliver(
        {
          id: randomUUID(),
          kind: 'inbound.disconnected',
          namespace,
          connectionId: connId,
          nodeId: this.options.nodeId,
          timestamp: Date.now(),
          meta: {
            closeCode: String(closeCode),
            ...(reason ? { reason } : {})
          }
        },
        { ignoreMissing: true }
      )
      .catch(() => {});
  }

  private async deliverUplinkFrame(
    live: LiveInboundConnection,
    payload: unknown,
    frameId?: string
  ): Promise<void> {
    try {
      await this.options.uplinkSinks.deliver(
        {
          id: frameId ?? randomUUID(),
          kind: 'inbound.frame',
          namespace: live.namespace,
          connectionId: live.connId,
          nodeId: this.options.nodeId,
          timestamp: Date.now(),
          payload
        },
        { ignoreMissing: true }
      );

      if (frameId && !live.closed) {
        await live.transport.sendMessage({
          protocol: GATEWAY_WS_PROTOCOL,
          type: 'frame.ack',
          frameId,
          ok: true
        });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.options.onError?.(normalizeError(error), {
        connId: live.connId,
        namespace: live.namespace,
        frameId
      });
      if (frameId && !live.closed) {
        await live.transport
          .sendMessage({
            protocol: GATEWAY_WS_PROTOCOL,
            type: 'frame.ack',
            frameId,
            ok: false,
            message
          })
          .catch(() => {});
      }
    }
  }

  private async renewLiveLease(
    live: LiveInboundConnection,
    options?: { force?: boolean }
  ): Promise<boolean> {
    const now = Date.now();
    live.lastSeenAt = now;
    const minRenewIntervalMs = Math.min(5_000, Math.floor(this.options.leaseTtlMs / 3));
    if (!options?.force && now - live.lastLeaseRenewedAt < minRenewIntervalMs) {
      return !live.closed;
    }

    // 热流并发帧触发续租时复用同一在途 Promise，避免同一连接产生冗余 Redis 写风暴。
    if (live.renewPromise) {
      return live.renewPromise;
    }

    let inFlight: Promise<boolean> | null = null;
    inFlight = (async () => {
      try {
        const renewed = await this.options.clusterState.renewConnectionRoute(
          live.connId,
          this.options.nodeId,
          this.options.leaseTtlMs,
          now
        );
        if (live.closed) {
          return false;
        }

        if (renewed) {
          live.lastLeaseRenewedAt = now;
          live.expiresAt = now + this.options.leaseTtlMs;
          return true;
        }

        // renew 返回 false 时区分“归属已漂移至其他节点”与“Redis 重启/驱逐导致路由键丢失”。
        const currentRoute = await this.options.clusterState.getConnectionRoute(live.connId, now);
        if (live.closed) {
          return false;
        }

        if (currentRoute && currentRoute.nodeId !== this.options.nodeId) {
          await this.evictOwnershipLostConnection(live, currentRoute.nodeId);
          return false;
        }

        // 使用 SET NX 原子恢复缺失路由，防止并发漂移瞬间覆盖新 Owner 节点的路由。
        const nextExpiresAt = now + this.options.leaseTtlMs;
        const recovered = await this.options.clusterState.setConnectionRouteIfAbsent(
          {
            connId: live.connId,
            namespace: live.namespace,
            nodeId: this.options.nodeId,
            podAddr: this.options.podAddr,
            connectedAt: live.connectedAt,
            lastSeenAt: now,
            expiresAt: nextExpiresAt
          },
          this.options.leaseTtlMs,
          now
        );
        if (live.closed) {
          return false;
        }

        if (!recovered) {
          const raceRoute = await this.options.clusterState.getConnectionRoute(live.connId, now);
          if (raceRoute && raceRoute.nodeId !== this.options.nodeId) {
            await this.evictOwnershipLostConnection(live, raceRoute.nodeId);
            return false;
          }
        }

        live.lastLeaseRenewedAt = now;
        live.expiresAt = nextExpiresAt;
        return true;
      } catch (error) {
        this.options.onError?.(normalizeError(error), {
          connId: live.connId,
          phase: 'renewConnectionRoute'
        });
        return !live.closed;
      } finally {
        if (live.renewPromise === inFlight) {
          live.renewPromise = null;
        }
      }
    })();

    live.renewPromise = inFlight;
    return inFlight;
  }

  private async evictOwnershipLostConnection(
    live: LiveInboundConnection,
    ownerNodeId: string
  ): Promise<void> {
    this.options.onError?.(
      new Error(`Connection ${live.connId} route ownership moved to ${ownerNodeId}`),
      { connId: live.connId, ownerNodeId, phase: 'routeOwnershipLost' }
    );
    live.transport.close(
      GatewayWsCloseCode.replacedByNewConnection,
      'connection route owned by another node'
    );
    await this.handleDisconnect(
      live.transport,
      GatewayWsCloseCode.replacedByNewConnection,
      'connection route owned by another node'
    );
  }

  private clearPendingAuthTimer(transportId: string): void {
    const timer = this.pendingAuthTimers.get(transportId);
    if (timer) {
      clearTimeout(timer);
      this.pendingAuthTimers.delete(transportId);
    }
  }

  private getLiveByTransport(transport: GatewayTransportConnection): LiveInboundConnection | null {
    const connId = this.connIdByTransportId.get(transport.id);
    if (!connId) {
      return null;
    }
    const live = this.liveByConnId.get(connId);
    if (!live || live.closed) {
      return null;
    }
    return live;
  }

  private requireLocalLive(connId: string): LiveInboundConnection {
    const live = this.liveByConnId.get(connId);
    if (!live || live.closed) {
      throw new GatewayError(
        GatewayProtocolErrorCode.connectionNotFound,
        404,
        `Gateway connection not found on node: ${connId}`
      );
    }
    return live;
  }

  private async safeSendError(
    transport: GatewayTransportConnection,
    requestId: string | undefined,
    code: GatewayProtocolErrorCode,
    message: string,
    protocol: typeof GATEWAY_WS_PROTOCOL | typeof LEGACY_GATEWAY_WS_PROTOCOL = GATEWAY_WS_PROTOCOL
  ): Promise<void> {
    if (protocol === LEGACY_GATEWAY_WS_PROTOCOL) {
      // 仅对已识别出的旧版 v1 握手拒帧兼容回传旧协议号，避免旧 CLI 触发未捕获 ZodError 而看不到升级提示。
      await transport
        .sendRaw(
          JSON.stringify({
            protocol: LEGACY_GATEWAY_WS_PROTOCOL,
            type: 'error',
            ...(requestId ? { requestId } : {}),
            code,
            message
          }),
          { binary: false }
        )
        .catch(() => {});
      return;
    }

    await transport
      .sendMessage({
        protocol: GATEWAY_WS_PROTOCOL,
        type: 'error',
        ...(requestId ? { requestId } : {}),
        code,
        message
      })
      .catch(() => {});
  }
}

function resolveDefaultCloseCode(reason?: string): number {
  if (reason === 'replaced_by_new_connection') {
    return GatewayWsCloseCode.replacedByNewConnection;
  }
  return GatewayWsCloseCode.revoked;
}

function createStreamChannel(options: {
  maxBufferedChunks: number;
  onOverflow: () => void;
}): StreamChannel {
  const queue: GatewayStreamChunk[] = [];
  let waiting: ((result: IteratorResult<GatewayStreamChunk>) => void) | null = null;
  let waitingReject: ((error: Error) => void) | null = null;
  let closed = false;
  let failure: Error | null = null;

  return {
    push(chunk) {
      if (closed || failure) {
        return;
      }
      if (waiting) {
        const resolve = waiting;
        waiting = null;
        waitingReject = null;
        resolve({ value: chunk, done: false });
        return;
      }
      if (queue.length >= options.maxBufferedChunks) {
        options.onOverflow();
        return;
      }
      queue.push(chunk);
    },
    fail(error) {
      if (closed || failure) {
        return;
      }
      failure = error;
      if (waitingReject) {
        const reject = waitingReject;
        waiting = null;
        waitingReject = null;
        reject(error);
      }
    },
    close() {
      if (closed) {
        return;
      }
      closed = true;
      if (waiting) {
        const resolve = waiting;
        waiting = null;
        waitingReject = null;
        resolve({ value: undefined, done: true });
      }
    },
    iterable: {
      [Symbol.asyncIterator]() {
        return {
          next() {
            if (queue.length > 0) {
              return Promise.resolve({ value: queue.shift()!, done: false });
            }
            if (failure) {
              const err = failure;
              failure = null;
              return Promise.reject(err);
            }
            if (closed) {
              return Promise.resolve({ value: undefined, done: true });
            }
            return new Promise<IteratorResult<GatewayStreamChunk>>((resolve, reject) => {
              waiting = resolve;
              waitingReject = reject;
            });
          }
        };
      }
    }
  };
}
