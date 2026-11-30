import { randomUUID } from 'node:crypto';

import type { ConnectionGatewayTokenVerifierPort } from '@domain/ports/connection-gateway/connection-token.port';
import type { ConnectionGatewayMailboxPort } from '@domain/ports/connection-gateway/mailbox.port';
import type { ConnectionGatewayMetricsPort } from '@domain/ports/connection-gateway/metrics.port';
import type { ConnectionGatewaySessionRegistryPort } from '@domain/ports/connection-gateway/session-registry.port';
import {
  type ConnectionGatewayEnvelope,
  ConnectionGatewayEnvelopeSchema,
  type ConnectionGatewaySession,
  type ConnectionGatewaySessionStatusView,
} from '@domain/value-objects/connection-gateway.vo';
import { createError } from '@domain/value-objects/error.vo';
import { bindAbortListener } from '@shared/utils/abort';

import { ErrorCode } from '../errors/error.registry';

import { ConnectionGatewayResourceLimiter } from './resource-limiter';

type GatewayLogEntry = ConnectionGatewaySessionStatusView['logs'][number];

export type ConnectionGatewayServiceOptions = {
  nodeId: string;
  sessionTtlMs: number;
  ownerLeaseTtlMs: number;
  mailboxBlockMs: number;
  mailboxMaxLen: number;
};

export type ConnectionGatewayServiceDeps = {
  tokenVerifier: ConnectionGatewayTokenVerifierPort;
  sessionRegistry: ConnectionGatewaySessionRegistryPort;
  mailbox: ConnectionGatewayMailboxPort;
  metrics: ConnectionGatewayMetricsPort;
  limiter: ConnectionGatewayResourceLimiter;
  options: ConnectionGatewayServiceOptions;
};

export class ConnectionGatewayService {
  private readonly logs = new Map<string, GatewayLogEntry[]>();

  constructor(private readonly deps: ConnectionGatewayServiceDeps) {}

  metrics() {
    return this.deps.metrics.snapshot();
  }

  async bindConnection(input: {
    token: string;
    metadata?: Record<string, unknown>;
    now?: number;
  }): Promise<ConnectionGatewaySession> {
    const now = input.now ?? Date.now();
    const claims = await this.deps.tokenVerifier.verify({
      token: input.token,
      expectedTransport: 'websocket',
      requiredCapability: 'gateway.bind',
      now
    });
    const sessions = await this.deps.sessionRegistry.listBySubject(claims.subject);
    this.deps.limiter.assertSessionBudget(claims.subject, sessions.length);

    const expiresAt = now + this.deps.options.ownerLeaseTtlMs;
    const session = await this.deps.sessionRegistry.create({
      id: randomUUID(),
      consumerType: claims.consumerType,
      subject: claims.subject,
      sessionScope: claims.sessionScope,
      transport: claims.transport,
      capabilities: claims.capabilities,
      ownerNodeId: this.deps.options.nodeId,
      status: 'connected',
      expiresAt,
      metadata: input.metadata,
      now
    });

    await this.deps.mailbox.expire(session.id, this.deps.options.sessionTtlMs);
    this.deps.metrics.recordSessionOpened();
    this.pushLog(session.id, 'info', 'Gateway WebSocket session bound', {
      consumerType: session.consumerType,
      subject: session.subject,
      transport: session.transport,
      generation: session.generation
    });

    return session;
  }

  async getStatus(sessionId: string): Promise<ConnectionGatewaySessionStatusView> {
    const session = await this.deps.sessionRegistry.get(sessionId);
    const mailboxLag = await this.deps.mailbox.lag(sessionId);
    this.deps.metrics.recordMailboxLag(mailboxLag);

    return {
      session,
      ownerAlive: Boolean(
        session && session.status === 'connected' && session.expiresAt > Date.now()
      ),
      mailboxLag,
      logs: this.logs.get(sessionId) ?? []
    };
  }

  async getLatestStatusBySource(source: string): Promise<ConnectionGatewaySessionStatusView> {
    const sessions = await this.deps.sessionRegistry.listBySource(source);
    const session =
      sessions
        .filter((item) => item.status === 'connected')
        .sort((a, b) => b.lastSeenAt - a.lastSeenAt)[0] ??
      sessions.sort((a, b) => b.lastSeenAt - a.lastSeenAt)[0] ??
      null;

    if (!session) {
      return {
        session: null,
        ownerAlive: false,
        mailboxLag: 0,
        logs: []
      };
    }

    return this.getStatus(session.id);
  }

  async publishRequest(input: {
    sessionId: string;
    envelope: ConnectionGatewayEnvelope;
  }): Promise<{ messageId: string; accepted: true }> {
    const envelope = ConnectionGatewayEnvelopeSchema.parse(input.envelope);
    this.deps.limiter.assertEnvelopeBytes(envelope);

    const session = await this.assertEnvelopeSession(input.sessionId, envelope);

    this.deps.limiter.acquireInFlight(session.id);
    this.deps.metrics.recordRequestStarted(session.id);

    try {
      const messageId = await this.deps.mailbox.publish(session.id, envelope);
      await this.deps.mailbox.trim(session.id, this.deps.options.mailboxMaxLen);
      await this.deps.mailbox.expire(session.id, this.deps.options.sessionTtlMs);
      const lag = await this.deps.mailbox.lag(session.id);
      this.deps.metrics.recordMailboxLag(lag);
      this.pushLog(session.id, 'debug', 'Gateway envelope published', {
        messageId,
        type: envelope.type,
        requestId: envelope.requestId
      });

      return { messageId, accepted: true };
    } finally {
      this.deps.metrics.recordRequestCompleted(session.id);
      this.deps.limiter.releaseInFlight(session.id);
    }
  }

  async publishRequestAndWait(input: {
    sessionId: string;
    envelope: ConnectionGatewayEnvelope;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<{
    requestId: string;
    responses: AsyncIterable<ConnectionGatewayEnvelope>;
  }> {
    const requestId = input.envelope.requestId ?? randomUUID();
    const envelope = ConnectionGatewayEnvelopeSchema.parse({
      ...input.envelope,
      requestId
    });
    const replyMailboxId = this.getReplyMailboxId(input.sessionId, requestId);

    if (input.signal?.aborted) {
      throw createGatewayAbortError(input.signal.reason);
    }

    await this.deps.mailbox.expire(replyMailboxId, this.deps.options.sessionTtlMs);

    if (input.signal?.aborted) {
      throw createGatewayAbortError(input.signal.reason);
    }

    await this.publishRequest({
      sessionId: input.sessionId,
      envelope
    });

    return {
      requestId,
      responses: this.readReplyEnvelopes({
        sessionId: input.sessionId,
        requestId,
        timeoutMs: input.timeoutMs ?? this.deps.options.sessionTtlMs,
        signal: input.signal
      })
    };
  }

  async cancelRequest(input: {
    sessionId: string;
    envelope: ConnectionGatewayEnvelope;
    requestId: string;
    payload: unknown;
  }): Promise<void> {
    try {
      await this.publishRequest({
        sessionId: input.sessionId,
        envelope: {
          protocol: 'connection-gateway.v1',
          sessionId: input.sessionId,
          generation: input.envelope.generation,
          requestId: input.requestId,
          type: 'event',
          consumerType: input.envelope.consumerType,
          capability: input.envelope.capability,
          ...(input.envelope.traceId ? { traceId: input.envelope.traceId } : {}),
          createdAt: Date.now(),
          payload: input.payload
        }
      });
    } catch {
      // Best-effort cancellation: ignore if the session is already closed or expired.
    }
  }

  async publishResponse(input: {
    sessionId: string;
    envelope: ConnectionGatewayEnvelope;
  }): Promise<{ messageId: string; accepted: true }> {
    const envelope = ConnectionGatewayEnvelopeSchema.parse(input.envelope);
    this.deps.limiter.assertEnvelopeBytes(envelope);
    await this.assertEnvelopeSession(input.sessionId, envelope);

    if (!envelope.requestId) {
      throw createError(ErrorCode.connectionGatewayInvalidToken, {
        message: 'Gateway response envelope requires requestId'
      });
    }

    const replyMailboxId = this.getReplyMailboxId(input.sessionId, envelope.requestId);
    const messageId = await this.deps.mailbox.publish(replyMailboxId, envelope);
    await this.deps.mailbox.expire(replyMailboxId, this.deps.options.sessionTtlMs);
    this.pushLog(input.sessionId, 'debug', 'Gateway response envelope published', {
      messageId,
      type: envelope.type,
      requestId: envelope.requestId
    });

    return { messageId, accepted: true };
  }

  async closeSession(sessionId: string, reason?: string): Promise<boolean> {
    const session = await this.deps.sessionRegistry.get(sessionId);
    const closed = await this.deps.sessionRegistry.updateStatus({
      sessionId,
      ownerNodeId: this.deps.options.nodeId,
      status: 'closed'
    });

    if (closed) {
      if (session?.status !== 'closed') {
        this.deps.metrics.recordSessionClosed();
      }
      this.pushLog(sessionId, 'warn', 'Gateway session closed', {
        ...(reason ? { reason } : {})
      });
    }

    return closed;
  }

  async readSessionRequests(input: {
    sessionId: string;
    afterId?: string;
    blockMs?: number;
    count?: number;
  }) {
    return this.deps.mailbox.read({
      sessionId: input.sessionId,
      afterId: input.afterId,
      blockMs: input.blockMs ?? this.deps.options.mailboxBlockMs,
      count: input.count
    });
  }

  async ackSessionRequests(sessionId: string, messageIds: string[]): Promise<void> {
    await this.deps.mailbox.ack(sessionId, messageIds);
  }

  async deleteSession(sessionId: string): Promise<void> {
    const session = await this.deps.sessionRegistry.get(sessionId);
    await this.deps.sessionRegistry.remove(sessionId);
    if (session) {
      if (session.status !== 'closed') {
        this.deps.metrics.recordSessionClosed();
      }
      this.pushLog(sessionId, 'info', 'Gateway session deleted');
    }
  }

  async updateSessionMetadata(input: {
    sessionId: string;
    metadata: Record<string, unknown>;
  }): Promise<ConnectionGatewaySession> {
    const session = await this.deps.sessionRegistry.updateMetadata({
      sessionId: input.sessionId,
      metadata: input.metadata
    });

    if (!session) {
      throw createError(ErrorCode.connectionGatewaySessionNotFound);
    }

    this.pushLog(session.id, 'info', 'Gateway session metadata updated');
    return session;
  }

  async renewOwnerLease(sessionId: string, now = Date.now()): Promise<boolean> {
    const renewed = await this.deps.sessionRegistry.renewOwnerLease({
      sessionId,
      ownerNodeId: this.deps.options.nodeId,
      expiresAt: now + this.deps.options.ownerLeaseTtlMs,
      now
    });

    if (renewed) {
      this.pushLog(sessionId, 'debug', 'Gateway owner lease renewed');
    }

    return renewed;
  }

  private async assertEnvelopeSession(
    sessionId: string,
    envelope: ConnectionGatewayEnvelope,
    options: { requireCapability?: boolean; requireConnected?: boolean } = {}
  ): Promise<ConnectionGatewaySession> {
    const session = await this.deps.sessionRegistry.get(sessionId);
    if (!session) {
      throw createError(ErrorCode.connectionGatewaySessionNotFound);
    }

    if (session.expiresAt <= Date.now()) {
      this.deps.metrics.recordOwnerLeaseExpiry();
      throw createError(ErrorCode.connectionGatewaySessionOwnerExpired);
    }

    if (options.requireConnected !== false && session.status !== 'connected') {
      throw createError(ErrorCode.connectionGatewaySessionOwnerExpired, {
        message: `Gateway session is ${session.status}`,
        data: {
          status: session.status
        }
      });
    }

    if (envelope.sessionId !== session.id) {
      throw createError(ErrorCode.connectionGatewaySessionNotFound);
    }

    if (envelope.generation !== session.generation) {
      throw createError(ErrorCode.connectionGatewayStaleGeneration, {
        data: {
          expectedGeneration: session.generation,
          actualGeneration: envelope.generation
        }
      });
    }

    if (envelope.consumerType !== session.consumerType) {
      throw createError(ErrorCode.connectionGatewayInvalidToken, {
        data: {
          expectedConsumerType: session.consumerType,
          actualConsumerType: envelope.consumerType
        }
      });
    }

    if (
      options.requireCapability !== false &&
      envelope.capability &&
      !session.capabilities.includes(envelope.capability)
    ) {
      throw createError(ErrorCode.connectionGatewayCapabilityDenied, {
        data: { capability: envelope.capability }
      });
    }

    return session;
  }

  private async *readReplyEnvelopes(input: {
    sessionId: string;
    requestId: string;
    timeoutMs: number;
    signal?: AbortSignal;
  }): AsyncIterable<ConnectionGatewayEnvelope> {
    const replyMailboxId = this.getReplyMailboxId(input.sessionId, input.requestId);
    const deadline = Date.now() + input.timeoutMs;
    let afterId: string | undefined = '0-0';

    while (Date.now() < deadline) {
      if (input.signal?.aborted) {
        return;
      }

      const remainingMs = Math.max(1, deadline - Date.now());
      const readPromise = this.deps.mailbox.read({
        sessionId: replyMailboxId,
        afterId,
        blockMs: Math.min(this.deps.options.mailboxBlockMs, remainingMs),
        count: 10
      });
      const messages: Awaited<typeof readPromise> | null = await readMailboxWithAbort(
        readPromise,
        input.signal
      );

      if (!messages || input.signal?.aborted) {
        return;
      }

      if (messages.length === 0) {
        continue;
      }

      afterId = messages[messages.length - 1].id;
      await this.deps.mailbox.ack(
        replyMailboxId,
        messages.map((message) => message.id)
      );

      for (const message of messages) {
        if (input.signal?.aborted) {
          return;
        }

        yield message.envelope;

        if (isTerminalReplyEnvelope(message.envelope)) {
          return;
        }
      }
    }

    if (input.signal?.aborted) {
      return;
    }

    throw createError(ErrorCode.connectionGatewaySessionOwnerExpired, {
      message: 'Gateway request timed out waiting for response',
      data: {
        sessionId: input.sessionId,
        requestId: input.requestId,
        timeoutMs: input.timeoutMs
      }
    });
  }

  private getReplyMailboxId(sessionId: string, requestId: string): string {
    return `reply:${sessionId}:${requestId}`;
  }

  private pushLog(
    sessionId: string,
    level: GatewayLogEntry['level'],
    message: string,
    data?: GatewayLogEntry['data']
  ): void {
    const logs = this.logs.get(sessionId) ?? [];
    logs.push({
      ts: Date.now(),
      level,
      message,
      ...(data ? { data } : {})
    });
    this.logs.set(sessionId, logs.slice(-100));
  }
}

function createGatewayAbortError(reason?: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }

  const error = new Error(
    typeof reason === 'string' && reason.length > 0 ? reason : 'Request aborted'
  );
  error.name = 'AbortError';
  return error;
}

function readMailboxWithAbort<T>(
  readPromise: Promise<T>,
  signal?: AbortSignal
): Promise<T | null> {
  if (!signal) {
    return readPromise;
  }

  return new Promise<T | null>((resolve, reject) => {
    let settled = false;
    const finish = (cb: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupAbort();
      cb();
    };

    const cleanupAbort = bindAbortListener(signal, () => {
      void readPromise.catch(() => {});
      finish(() => resolve(null));
    });

    if (settled) {
      return;
    }

    readPromise.then(
      (value) => finish(() => resolve(value)),
      (error) =>
        finish(() => {
          if (signal.aborted) {
            resolve(null);
            return;
          }
          reject(error);
        })
    );
  });
}

function isTerminalReplyEnvelope(envelope: ConnectionGatewayEnvelope): boolean {
  if (envelope.type === 'response') {
    if (!envelope.payload || typeof envelope.payload !== 'object') {
      return true;
    }

    const payload = envelope.payload as { kind?: unknown };
    return payload.kind !== 'plugin-debug.accepted';
  }

  if (envelope.type !== 'stream' || !envelope.payload || typeof envelope.payload !== 'object') {
    return false;
  }

  const payload = envelope.payload as { event?: unknown };
  return payload.event === 'end' || payload.event === 'error';
}
