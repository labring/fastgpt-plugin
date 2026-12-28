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
  tokenVerifier: HmacGatewayConnectToken;
  clusterState: ClusterStatePort;
  uplinkSinks: UplinkSinkRegistry;
  limiter: ConnectionGatewayResourceLimiter;
  metrics: InMemoryConnectionGatewayMetrics;
  onError?: (error: Error, context?: Record<string, unknown>) => void;
};

const DEFAULT_AUTH_TIMEOUT_MS = 10_000;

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
  private readonly pendingAuthTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private readonly authTimeoutMs: number;
  private readonly defaultStreamTimeoutMs: number;

  constructor(private readonly options: InboundPoolManagerOptions) {
    this.authTimeoutMs = options.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
    this.defaultStreamTimeoutMs = options.defaultStreamTimeoutMs ?? 120_000;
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
        `Legacy protocol '${LEGACY_GATEWAY_WS_PROTOCOL}' is no longer supported; please upgrade client to '${GATEWAY_WS_PROTOCOL}'`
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

    await this.options.clusterState.deleteConnectionRoute(connId, this.options.nodeId).catch((error) => {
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

    const channel = createStreamChannel();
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
    closeCode: number = GatewayWsCloseCode.revoked
  ): Promise<boolean> {
    const live = this.liveByConnId.get(connId);
    if (!live || live.closed) {
      return false;
    }

    live.transport.close(closeCode, reason);
    return true;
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

    let claimedConnId: string | null = null;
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

      claimedConnId = claims.connId;
      this.authenticatingConnIds.add(claims.connId);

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
        closed: false
      };

      // 先落 Redis 路由再投递 inbound.connected，成功后再写入内存连接表；
      // 这样 Redis 写入或上层拒连失败时，transport.close 不会误发 inbound.disconnected。
      await this.options.clusterState.setConnectionRoute(
        {
          connId: claims.connId,
          namespace: claims.namespace,
          nodeId: this.options.nodeId,
          podAddr: this.options.podAddr,
          connectedAt: now,
          lastSeenAt: now,
          expiresAt
        },
        this.options.leaseTtlMs
      );

      // 先将 connected 通知给上层控制面（允许控制面校验 pending 记录并顶替旧连接），再回 authed。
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
      } catch (error) {
        await this.options.clusterState
          .deleteConnectionRoute(claims.connId, this.options.nodeId)
          .catch(() => {});
        throw new GatewayError(
          GatewayProtocolErrorCode.uplinkDeliveryFailed,
          502,
          error instanceof Error ? error.message : 'Upstream rejected connection'
        );
      }

      // 若在等待 Redis / uplink 期间底层 WS 已断开，立刻回滚路由并补发 inbound.disconnected。
      if (this.closedDuringAuthTransportIds.has(transport.id)) {
        await this.options.clusterState
          .deleteConnectionRoute(claims.connId, this.options.nodeId)
          .catch(() => {});
        await this.options.uplinkSinks
          .deliver(
            {
              id: randomUUID(),
              kind: 'inbound.disconnected',
              namespace: claims.namespace,
              connectionId: claims.connId,
              nodeId: this.options.nodeId,
              timestamp: Date.now(),
              meta: { reason: 'closed_during_auth' }
            },
            { ignoreMissing: true }
          )
          .catch(() => {});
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
        await this.safeSendError(transport, requestId, code, message);
        transport.close(GatewayWsCloseCode.authFailed, message);
      }
    } finally {
      this.authenticatingTransportIds.delete(transport.id);
      this.closedDuringAuthTransportIds.delete(transport.id);
      if (claimedConnId) {
        this.authenticatingConnIds.delete(claimedConnId);
      }
    }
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
        this.options.onError?.(
          new Error(`Connection ${live.connId} route ownership moved to ${currentRoute.nodeId}`),
          { connId: live.connId, ownerNodeId: currentRoute.nodeId, phase: 'routeOwnershipLost' }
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
        return false;
      }

      const nextExpiresAt = now + this.options.leaseTtlMs;
      await this.options.clusterState.setConnectionRoute(
        {
          connId: live.connId,
          namespace: live.namespace,
          nodeId: this.options.nodeId,
          podAddr: this.options.podAddr,
          connectedAt: live.connectedAt,
          lastSeenAt: now,
          expiresAt: nextExpiresAt
        },
        this.options.leaseTtlMs
      );
      live.lastLeaseRenewedAt = now;
      live.expiresAt = nextExpiresAt;
      return true;
    } catch (error) {
      this.options.onError?.(normalizeError(error), {
        connId: live.connId,
        phase: 'renewConnectionRoute'
      });
      return !live.closed;
    }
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
    message: string
  ): Promise<void> {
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

function createStreamChannel(): StreamChannel {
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
