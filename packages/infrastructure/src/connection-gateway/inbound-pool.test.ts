import {
  GATEWAY_WS_PROTOCOL,
  GatewayProtocolErrorCode,
  type GatewayUplinkEvent,
  type GatewayWsServerMessage,
  HmacGatewayConnectToken,
  LEGACY_GATEWAY_WS_PROTOCOL
} from '@fastgpt-plugin/connection-gateway-protocol';
import { describe, expect, it, vi } from 'vitest';

import type { GatewayTransportConnection } from './transports/transport';
import { InboundPoolManager } from './inbound-pool';
import { InMemoryClusterState } from './memory-cluster-state';
import { InMemoryConnectionGatewayMetrics } from './metrics';
import { ConnectionGatewayResourceLimiter } from './resource-limiter';
import { UplinkSinkRegistry } from './uplink-sink.registry';

function createFakeTransport(id = 't-1') {
  const sent: GatewayWsServerMessage[] = [];
  let closed = false;
  let closeCode: number | undefined;
  let closeReason: string | undefined;

  const conn: GatewayTransportConnection = {
    id,
    remoteAddress: '127.0.0.1',
    bufferedAmount: 0,
    sendMessage: vi.fn(async (msg) => {
      if (closed) throw new Error('closed');
      sent.push(msg);
    }),
    sendRaw: vi.fn(async () => {}),
    close: vi.fn((code, reason) => {
      closed = true;
      closeCode = code;
      closeReason = reason;
    })
  };

  return {
    conn,
    sent,
    isClosed: () => closed,
    closeCode: () => closeCode,
    closeReason: () => closeReason
  };
}

function makePool(onDeliver?: (event: GatewayUplinkEvent) => Promise<void>) {
  const secret = 'test-secret-32-chars-minimum-value';
  const tokenVerifier = new HmacGatewayConnectToken(secret);
  const clusterState = new InMemoryClusterState();
  const uplinkSinks = new UplinkSinkRegistry();
  const events: GatewayUplinkEvent[] = [];

  uplinkSinks.register('plugin-debug', {
    type: 'test',
    deliver: async (event) => {
      events.push(event);
      await onDeliver?.(event);
    }
  });

  const limits = {
    maxConnections: 100,
    maxInFlightPerConnection: 2,
    maxFrameBytes: 64 * 1024,
    slowConsumerBufferBytes: 1024 * 1024
  };
  const limiter = new ConnectionGatewayResourceLimiter(limits);
  const metrics = new InMemoryConnectionGatewayMetrics('node-a', ['inbound'], limits);

  const pool = new InboundPoolManager({
    nodeId: 'node-a',
    podAddr: 'http://100.64.0.1:3010',
    heartbeatIntervalMs: 5_000,
    leaseTtlMs: 15_000,
    tokenVerifier,
    clusterState,
    uplinkSinks,
    limiter,
    metrics
  });

  return { pool, tokenVerifier, clusterState, events, metrics, limiter };
}

describe('InboundPoolManager', () => {
  it('authenticates gw.ws.v2, delivers uplink events with frame.ack, and streams chunks in memory', async () => {
    const { pool, tokenVerifier, clusterState, events } = makePool();
    const fake = createFakeTransport('t-1');
    const now = Date.now();
    const token = tokenVerifier.sign({
      connId: 'conn-1',
      namespace: 'plugin-debug',
      issuedAt: now,
      expiresAt: now + 60_000
    });

    await pool.handleRawMessage(fake.conn, {
      isBinary: false,
      data: Buffer.from(
        JSON.stringify({ protocol: GATEWAY_WS_PROTOCOL, type: 'auth', requestId: 'r1', token })
      )
    });

    expect(fake.sent[0]).toMatchObject({
      protocol: GATEWAY_WS_PROTOCOL,
      type: 'authed',
      connId: 'conn-1',
      namespace: 'plugin-debug',
      nodeId: 'node-a'
    });
    expect(events[0]?.kind).toBe('inbound.connected');
    expect((await clusterState.getConnectionRoute('conn-1'))?.podAddr).toBe(
      'http://100.64.0.1:3010'
    );

    // Unsolicited uplink frame with frameId gets frame.ack
    await pool.handleRawMessage(fake.conn, {
      isBinary: false,
      data: Buffer.from(
        JSON.stringify({
          protocol: GATEWAY_WS_PROTOCOL,
          type: 'frame',
          frameId: 'f-1',
          payload: { kind: 'opaque-meta', items: [1, 2] }
        })
      )
    });
    expect(events[1]?.kind).toBe('inbound.frame');
    expect(fake.sent[1]).toMatchObject({ type: 'frame.ack', frameId: 'f-1', ok: true });

    // Open in-memory stream and receive data + end without any Redis mailbox
    const opened = await pool.openStream('conn-1', {
      streamId: 's-1',
      payload: { run: 'hello' }
    });
    expect(fake.sent[2]).toMatchObject({
      type: 'stream.open',
      streamId: 's-1',
      payload: { run: 'hello' }
    });

    const collectPromise = (async () => {
      const chunks = [];
      for await (const chunk of opened.chunks) {
        chunks.push(chunk);
      }
      return chunks;
    })();

    await pool.handleRawMessage(fake.conn, {
      isBinary: false,
      data: Buffer.from(
        JSON.stringify({
          protocol: GATEWAY_WS_PROTOCOL,
          type: 'stream.data',
          streamId: 's-1',
          payload: { delta: 'a' }
        })
      )
    });
    await pool.handleRawMessage(fake.conn, {
      isBinary: false,
      data: Buffer.from(
        JSON.stringify({
          protocol: GATEWAY_WS_PROTOCOL,
          type: 'stream.end',
          streamId: 's-1'
        })
      )
    });

    expect(await collectPromise).toEqual([
      { type: 'data', streamId: 's-1', payload: { delta: 'a' } },
      { type: 'end', streamId: 's-1' }
    ]);
  });

  it('rejects legacy connection-gateway.ws.v1 protocol with a clear upgrade error', async () => {
    const { pool } = makePool();
    const fake = createFakeTransport('t-legacy');

    await pool.handleRawMessage(fake.conn, {
      isBinary: false,
      data: Buffer.from(
        JSON.stringify({
          protocol: LEGACY_GATEWAY_WS_PROTOCOL,
          type: 'bind',
          requestId: 'r-old',
          token: 'old'
        })
      )
    });

    expect(fake.sent[0]).toMatchObject({
      type: 'error',
      requestId: 'r-old',
      code: GatewayProtocolErrorCode.unsupportedProtocol
    });
    expect(fake.isClosed()).toBe(true);
  });

  it('sends stream.cancel on abort and cleans up routes + active streams on disconnect', async () => {
    const { pool, tokenVerifier, clusterState, events, limiter } = makePool();
    const fake = createFakeTransport('t-2');
    const now = Date.now();
    const token = tokenVerifier.sign({
      connId: 'conn-2',
      namespace: 'plugin-debug',
      issuedAt: now,
      expiresAt: now + 60_000
    });

    await pool.handleRawMessage(fake.conn, {
      isBinary: false,
      data: Buffer.from(
        JSON.stringify({ protocol: GATEWAY_WS_PROTOCOL, type: 'auth', requestId: 'r1', token })
      )
    });

    const controller = new AbortController();
    const opened = await pool.openStream('conn-2', {
      streamId: 's-abort',
      payload: { work: 1 },
      cancelReason: 'user_cancelled',
      signal: controller.signal
    });

    expect(limiter.getInFlightCount()).toBe(1);
    controller.abort();

    const chunks = [];
    for await (const chunk of opened.chunks) {
      chunks.push(chunk);
    }
    expect(chunks).toEqual([]);
    expect(limiter.getInFlightCount()).toBe(0);
    expect(fake.sent.at(-1)).toMatchObject({
      type: 'stream.cancel',
      streamId: 's-abort',
      reason: 'user_cancelled'
    });

    await pool.handleDisconnect(fake.conn, 1000, 'bye');
    expect(pool.hasLocalConnection('conn-2')).toBe(false);
    expect(await clusterState.getConnectionRoute('conn-2')).toBeNull();
    expect(events.at(-1)?.kind).toBe('inbound.disconnected');
  });

  it('awaits inbound.disconnected delivery and route deletion during shutdown without duplicate events', async () => {
    const { pool, tokenVerifier, clusterState, events } = makePool();
    const fake = createFakeTransport('t-shutdown');
    const now = Date.now();
    const token = tokenVerifier.sign({
      connId: 'conn-shutdown',
      namespace: 'plugin-debug',
      issuedAt: now,
      expiresAt: now + 60_000
    });

    await pool.handleRawMessage(fake.conn, {
      isBinary: false,
      data: Buffer.from(
        JSON.stringify({ protocol: GATEWAY_WS_PROTOCOL, type: 'auth', requestId: 'r-sd', token })
      )
    });

    await pool.shutdown();

    expect(fake.isClosed()).toBe(true);
    expect(await clusterState.getConnectionRoute('conn-shutdown')).toBeNull();
    expect(events.filter((e) => e.kind === 'inbound.disconnected')).toHaveLength(1);

    // Late transport onClose firing after shutdown must not emit a duplicate disconnect event
    await pool.handleDisconnect(fake.conn, 1001, 'gateway shutting down');
    expect(events.filter((e) => e.kind === 'inbound.disconnected')).toHaveLength(1);
  });

  it('rejects duplicate auth on an already-authenticated transport without leaking the original connId', async () => {
    const { pool, tokenVerifier, clusterState } = makePool();
    const fake = createFakeTransport('t-dup-auth');
    const now = Date.now();
    const token1 = tokenVerifier.sign({
      connId: 'conn-original',
      namespace: 'plugin-debug',
      issuedAt: now,
      expiresAt: now + 60_000
    });
    const token2 = tokenVerifier.sign({
      connId: 'conn-reauth',
      namespace: 'plugin-debug',
      issuedAt: now,
      expiresAt: now + 60_000
    });

    await pool.handleRawMessage(fake.conn, {
      isBinary: false,
      data: Buffer.from(
        JSON.stringify({ protocol: GATEWAY_WS_PROTOCOL, type: 'auth', requestId: 'r1', token: token1 })
      )
    });
    await pool.handleRawMessage(fake.conn, {
      isBinary: false,
      data: Buffer.from(
        JSON.stringify({ protocol: GATEWAY_WS_PROTOCOL, type: 'auth', requestId: 'r2', token: token2 })
      )
    });

    expect(fake.sent.at(-1)).toMatchObject({
      type: 'error',
      requestId: 'r2',
      code: GatewayProtocolErrorCode.connectionAlreadyExists
    });
    expect(pool.hasLocalConnection('conn-original')).toBe(true);
    expect(pool.hasLocalConnection('conn-reauth')).toBe(false);

    await pool.handleDisconnect(fake.conn, 1000, 'bye');
    expect(pool.hasLocalConnection('conn-original')).toBe(false);
    expect(await clusterState.getConnectionRoute('conn-original')).toBeNull();
  });

  it('does not emit inbound.disconnected when setConnectionRoute fails during auth', async () => {
    const { pool, tokenVerifier, clusterState, events } = makePool();
    const setRouteSpy = vi
      .spyOn(clusterState, 'setConnectionRoute')
      .mockRejectedValueOnce(new Error('redis write failed'));
    const fake = createFakeTransport('t-redis-fail');
    const now = Date.now();
    const token = tokenVerifier.sign({
      connId: 'conn-redis-fail',
      namespace: 'plugin-debug',
      issuedAt: now,
      expiresAt: now + 60_000
    });

    await pool.handleRawMessage(fake.conn, {
      isBinary: false,
      data: Buffer.from(
        JSON.stringify({ protocol: GATEWAY_WS_PROTOCOL, type: 'auth', requestId: 'r-fail', token })
      )
    });
    expect(setRouteSpy).toHaveBeenCalledTimes(1);
    expect(fake.isClosed()).toBe(true);

    // Transport close event fires after auth rejection: must NOT emit spurious inbound.disconnected
    await pool.handleDisconnect(fake.conn, 4004, 'redis write failed');
    expect(pool.hasLocalConnection('conn-redis-fail')).toBe(false);
    expect(events.filter((e) => e.kind === 'inbound.disconnected')).toHaveLength(0);
  });

  it('enforces per-connection maxFrameBytes on inbound text and binary frames', async () => {
    const { pool, tokenVerifier, events } = makePool();
    const fake = createFakeTransport('t-max-frame');
    const now = Date.now();
    const token = tokenVerifier.sign({
      connId: 'conn-small-limit',
      namespace: 'plugin-debug',
      maxFrameBytes: 128,
      issuedAt: now,
      expiresAt: now + 60_000
    });

    await pool.handleRawMessage(fake.conn, {
      isBinary: false,
      data: Buffer.from(
        JSON.stringify({ protocol: GATEWAY_WS_PROTOCOL, type: 'auth', requestId: 'r-small', token })
      )
    });
    expect(pool.hasLocalConnection('conn-small-limit')).toBe(true);

    // Oversized text frame (> 128 bytes) must be rejected with frameTooLarge and not delivered
    const bigText = JSON.stringify({
      protocol: GATEWAY_WS_PROTOCOL,
      type: 'frame',
      frameId: 'f-big',
      payload: { blob: 'x'.repeat(256) }
    });
    await pool.handleRawMessage(fake.conn, { isBinary: false, data: Buffer.from(bigText) });
    expect(fake.sent.at(-1)).toMatchObject({
      type: 'error',
      code: GatewayProtocolErrorCode.frameTooLarge
    });

    // Oversized binary frame (> 128 bytes) must also be rejected
    await pool.handleRawMessage(fake.conn, { isBinary: true, data: Buffer.alloc(200, 1) });
    expect(fake.sent.at(-1)).toMatchObject({
      type: 'error',
      code: GatewayProtocolErrorCode.frameTooLarge
    });
    expect(events.filter((e) => e.kind === 'inbound.frame')).toHaveLength(0);
  });

  it('delivers stream chunks even when Redis lease renewal fails and throttles per-frame Redis writes', async () => {
    const { pool, tokenVerifier, clusterState } = makePool();
    const fake = createFakeTransport('t-redis-hiccup');
    const now = Date.now();
    const token = tokenVerifier.sign({
      connId: 'conn-stream-resilient',
      namespace: 'plugin-debug',
      issuedAt: now,
      expiresAt: now + 60_000
    });

    await pool.handleRawMessage(fake.conn, {
      isBinary: false,
      data: Buffer.from(
        JSON.stringify({ protocol: GATEWAY_WS_PROTOCOL, type: 'auth', requestId: 'r-stream', token })
      )
    });

    const renewSpy = vi
      .spyOn(clusterState, 'renewConnectionRoute')
      .mockRejectedValue(new Error('transient redis hiccup'));

    const opened = await pool.openStream('conn-stream-resilient', {
      streamId: 's-resilient',
      payload: { hello: 1 }
    });

    await pool.handleRawMessage(fake.conn, {
      isBinary: false,
      data: Buffer.from(
        JSON.stringify({
          protocol: GATEWAY_WS_PROTOCOL,
          type: 'stream.data',
          streamId: 's-resilient',
          payload: { chunk: 1 }
        })
      )
    });
    await pool.handleRawMessage(fake.conn, {
      isBinary: false,
      data: Buffer.from(
        JSON.stringify({
          protocol: GATEWAY_WS_PROTOCOL,
          type: 'stream.end',
          streamId: 's-resilient',
          payload: { done: true }
        })
      )
    });

    const received: unknown[] = [];
    for await (const chunk of opened.chunks) {
      received.push(chunk);
    }
    expect(received).toEqual([
      { type: 'data', streamId: 's-resilient', payload: { chunk: 1 } },
      { type: 'end', streamId: 's-resilient', payload: { done: true } }
    ]);
    // Immediately after auth, stream.data/stream.end must be throttled and not hammer Redis per frame
    expect(renewSpy).toHaveBeenCalledTimes(0);

    // Explicit heartbeat still attempts renewal and responds even if Redis transiently rejects
    await pool.handleRawMessage(fake.conn, {
      isBinary: false,
      data: Buffer.from(JSON.stringify({ protocol: GATEWAY_WS_PROTOCOL, type: 'heartbeat', ts: 1 }))
    });
    expect(renewSpy).toHaveBeenCalledTimes(1);
    expect(fake.sent.at(-1)).toMatchObject({ type: 'heartbeat' });
  });
});
