import {
  GATEWAY_WS_PROTOCOL,
  GatewayProtocolErrorCode,
  type GatewayUplinkEvent,
  GatewayWsCloseCode,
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
    sendRaw: vi.fn(async (data, options) => {
      if (closed) throw new Error('closed');
      if (!options?.binary) {
        const text = typeof data === 'string' ? data : data.toString('utf8');
        sent.push(JSON.parse(text) as GatewayWsServerMessage);
      }
    }),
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

  return { pool, tokenVerifier, clusterState, uplinkSinks, events, metrics, limiter };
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

  it('rejects legacy connection-gateway.ws.v1 protocol with a v1-compatible upgrade error frame', async () => {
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
      protocol: LEGACY_GATEWAY_WS_PROTOCOL,
      type: 'error',
      requestId: 'r-old',
      code: GatewayProtocolErrorCode.unsupportedProtocol
    });
    expect(fake.isClosed()).toBe(true);
    expect(fake.closeCode()).toBe(GatewayWsCloseCode.protocolError);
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

  it('emits compensating inbound.disconnected when Redis route write fails after uplink connected, and does not touch other-node routes on uplink rejection', async () => {
    const { pool, tokenVerifier, clusterState, events, uplinkSinks } = makePool();
    const now = Date.now();

    // Case 1: Redis write fails AFTER inbound.connected succeeded -> emit compensating inbound.disconnected
    const setRouteSpy = vi
      .spyOn(clusterState, 'setConnectionRouteIfAbsent')
      .mockRejectedValueOnce(new Error('redis write failed'));
    const fake = createFakeTransport('t-redis-fail');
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
    expect(pool.hasLocalConnection('conn-redis-fail')).toBe(false);
    expect(events.filter((e) => e.kind === 'inbound.disconnected')).toHaveLength(1);

    // Case 2: Uplink rejects duplicate token -> existing route on another node stays completely untouched
    await clusterState.setConnectionRoute(
      {
        connId: 'conn-owned-by-b',
        namespace: 'plugin-debug',
        nodeId: 'node-b',
        podAddr: 'http://10.0.0.2:3010',
        connectedAt: now,
        lastSeenAt: now,
        expiresAt: now + 60_000
      },
      60_000
    );
    uplinkSinks.register('plugin-debug', {
      type: 'test-reject',
      deliver: async () => {
        throw new Error('403 rejected');
      }
    });
    const fakeReplay = createFakeTransport('t-replay');
    const replayToken = tokenVerifier.sign({
      connId: 'conn-owned-by-b',
      namespace: 'plugin-debug',
      issuedAt: now,
      expiresAt: now + 60_000
    });
    await pool.handleRawMessage(fakeReplay.conn, {
      isBinary: false,
      data: Buffer.from(
        JSON.stringify({
          protocol: GATEWAY_WS_PROTOCOL,
          type: 'auth',
          requestId: 'r-replay',
          token: replayToken
        })
      )
    });
    expect(fakeReplay.isClosed()).toBe(true);
    expect((await clusterState.getConnectionRoute('conn-owned-by-b'))?.nodeId).toBe('node-b');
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

  it('rolls back live maps, Redis route, and emits inbound.disconnected when sending authed fails', async () => {
    const { pool, tokenVerifier, clusterState, events } = makePool();
    const fake = createFakeTransport('t-authed-send-fail');
    vi.spyOn(fake.conn, 'sendMessage').mockRejectedValueOnce(new Error('socket write failed'));
    const now = Date.now();
    const token = tokenVerifier.sign({
      connId: 'conn-authed-fail',
      namespace: 'plugin-debug',
      issuedAt: now,
      expiresAt: now + 60_000
    });

    await pool.handleRawMessage(fake.conn, {
      isBinary: false,
      data: Buffer.from(
        JSON.stringify({ protocol: GATEWAY_WS_PROTOCOL, type: 'auth', requestId: 'r-af', token })
      )
    });

    expect(fake.isClosed()).toBe(true);
    expect(pool.hasLocalConnection('conn-authed-fail')).toBe(false);
    expect(await clusterState.getConnectionRoute('conn-authed-fail')).toBeNull();
    expect(events.filter((e) => e.kind === 'inbound.disconnected')).toHaveLength(1);

    // Same connId can reconnect cleanly without hitting 409 connectionAlreadyExists
    const fake2 = createFakeTransport('t-authed-retry');
    await pool.handleRawMessage(fake2.conn, {
      isBinary: false,
      data: Buffer.from(
        JSON.stringify({ protocol: GATEWAY_WS_PROTOCOL, type: 'auth', requestId: 'r-ok', token })
      )
    });
    expect(pool.hasLocalConnection('conn-authed-fail')).toBe(true);
  });

  it('evicts local connection if Redis route moved to another node, and rebuilds route if key went missing', async () => {
    const { pool, tokenVerifier, clusterState } = makePool();
    const fake = createFakeTransport('t-renew-check');
    const now = Date.now();
    const token = tokenVerifier.sign({
      connId: 'conn-renew-check',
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

    // Case 1: Redis route disappeared (e.g. Redis restart/eviction) -> heartbeat rebuilds route
    await clusterState.deleteConnectionRoute('conn-renew-check');
    expect(await clusterState.getConnectionRoute('conn-renew-check')).toBeNull();
    await pool.handleRawMessage(fake.conn, {
      isBinary: false,
      data: Buffer.from(JSON.stringify({ protocol: GATEWAY_WS_PROTOCOL, type: 'heartbeat', ts: 2 }))
    });
    expect((await clusterState.getConnectionRoute('conn-renew-check'))?.nodeId).toBe('node-a');
    expect(pool.hasLocalConnection('conn-renew-check')).toBe(true);

    // Case 2: Route ownership moved to node-b -> heartbeat detects false renew and evicts local socket
    await clusterState.setConnectionRoute(
      {
        connId: 'conn-renew-check',
        namespace: 'plugin-debug',
        nodeId: 'node-b',
        podAddr: 'http://10.0.0.2:3010',
        connectedAt: now,
        lastSeenAt: now,
        expiresAt: now + 60_000
      },
      60_000
    );
    await pool.handleRawMessage(fake.conn, {
      isBinary: false,
      data: Buffer.from(JSON.stringify({ protocol: GATEWAY_WS_PROTOCOL, type: 'heartbeat', ts: 3 }))
    });
    expect(fake.isClosed()).toBe(true);
    expect(pool.hasLocalConnection('conn-renew-check')).toBe(false);
    // Must not delete node-b's route
    expect((await clusterState.getConnectionRoute('conn-renew-check'))?.nodeId).toBe('node-b');
  });

  it('rejects duplicate active streamId with 409, enforces auth timeout, and sweeps expired connections', async () => {
    const clusterState = new InMemoryClusterState();
    const uplinkSinks = new UplinkSinkRegistry();
    const tokenVerifier = new HmacGatewayConnectToken('pool-test-secret-32-chars-minimum');
    const limits = {
      maxConnections: 10,
      maxInFlightPerConnection: 5,
      maxFrameBytes: 64 * 1024,
      slowConsumerBufferBytes: 1024 * 1024
    };
    const pool = new InboundPoolManager({
      nodeId: 'node-a',
      podAddr: 'http://10.0.0.1:3010',
      heartbeatIntervalMs: 5_000,
      leaseTtlMs: 1_000,
      authTimeoutMs: 40,
      tokenVerifier,
      clusterState,
      uplinkSinks,
      limiter: new ConnectionGatewayResourceLimiter(limits),
      metrics: new InMemoryConnectionGatewayMetrics('node-a', ['inbound'], limits)
    });

    // 1. Auth timeout closes unauthenticated socket
    const idleUnauth = createFakeTransport('t-unauth-timeout');
    pool.handleConnection(idleUnauth.conn);
    await vi.waitFor(() => {
      expect(idleUnauth.isClosed()).toBe(true);
    });
    expect(idleUnauth.sent.at(-1)).toMatchObject({
      type: 'error',
      code: GatewayProtocolErrorCode.unauthenticated
    });

    // 2. Duplicate streamId rejected with 409
    const authed = createFakeTransport('t-dup-stream');
    const now = Date.now();
    const token = tokenVerifier.sign({
      connId: 'conn-dup-stream',
      namespace: 'plugin-debug',
      issuedAt: now,
      expiresAt: now + 60_000
    });
    await pool.handleRawMessage(authed.conn, {
      isBinary: false,
      data: Buffer.from(
        JSON.stringify({ protocol: GATEWAY_WS_PROTOCOL, type: 'auth', requestId: 'r-dup', token })
      )
    });
    await pool.openStream('conn-dup-stream', { streamId: 'same-id', payload: { a: 1 } });
    await expect(
      pool.openStream('conn-dup-stream', { streamId: 'same-id', payload: { a: 2 } })
    ).rejects.toMatchObject({
      httpStatus: 409,
      code: GatewayProtocolErrorCode.connectionAlreadyExists
    });

    // 3. Sweep evicts expired connection
    const evicted = await pool.sweepExpiredConnections(Date.now() + 5_000);
    expect(evicted).toBe(1);
    expect(authed.isClosed()).toBe(true);
    expect(pool.hasLocalConnection('conn-dup-stream')).toBe(false);
    await pool.shutdown();
  });

  it('immediately cleans up state in closeLocalConnection and intercepts revoke during auth', async () => {
    const clusterState = new InMemoryClusterState();
    const events: GatewayUplinkEvent[] = [];
    let releaseAuthGate!: () => void;
    const authGate = new Promise<void>((resolve) => {
      releaseAuthGate = resolve;
    });
    let holdNextConnect = false;

    const uplinkSinks = new UplinkSinkRegistry();
    uplinkSinks.register('plugin-debug', {
      type: 'test',
      deliver: async (event) => {
        events.push(event);
        if (event.kind === 'inbound.connected' && holdNextConnect) {
          holdNextConnect = false;
          await authGate;
        }
      }
    });

    const tokenVerifier = new HmacGatewayConnectToken('pool-test-secret-32-chars-minimum');
    const limits = {
      maxConnections: 10,
      maxInFlightPerConnection: 5,
      maxFrameBytes: 64 * 1024,
      slowConsumerBufferBytes: 1024 * 1024
    };
    const pool = new InboundPoolManager({
      nodeId: 'node-a',
      podAddr: 'http://10.0.0.1:3010',
      heartbeatIntervalMs: 5_000,
      leaseTtlMs: 15_000,
      maxStreamBufferChunks: 2,
      tokenVerifier,
      clusterState,
      uplinkSinks,
      limiter: new ConnectionGatewayResourceLimiter(limits),
      metrics: new InMemoryConnectionGatewayMetrics('node-a', ['inbound'], limits)
    });

    const now = Date.now();
    // 1. closeLocalConnection immediately cleans up even if transport.close never emits onClose
    const liveFake = createFakeTransport('t-close-immediate');
    const liveToken = tokenVerifier.sign({
      connId: 'conn-close-immediate',
      namespace: 'plugin-debug',
      issuedAt: now,
      expiresAt: now + 60_000
    });
    await pool.handleRawMessage(liveFake.conn, {
      isBinary: false,
      data: Buffer.from(
        JSON.stringify({ protocol: GATEWAY_WS_PROTOCOL, type: 'auth', requestId: 'r1', token: liveToken })
      )
    });
    const closed = await pool.closeLocalConnection('conn-close-immediate', 'revoked');
    expect(closed).toBe(true);
    expect(liveFake.closeCode()).toBe(GatewayWsCloseCode.revoked);
    expect(liveFake.closeReason()).toBe('revoked');
    expect(pool.hasLocalConnection('conn-close-immediate')).toBe(false);
    expect(await clusterState.getConnectionRoute('conn-close-immediate')).toBeNull();
    expect(
      events.filter((e) => e.kind === 'inbound.disconnected' && e.connectionId === 'conn-close-immediate')
    ).toHaveLength(1);

    // 1b. replaced_by_new_connection defaults closeCode to 4001 (replacedByNewConnection)
    const replacedFake = createFakeTransport('t-close-replaced');
    const replacedToken = tokenVerifier.sign({
      connId: 'conn-close-replaced',
      namespace: 'plugin-debug',
      issuedAt: now,
      expiresAt: now + 60_000
    });
    await pool.handleRawMessage(replacedFake.conn, {
      isBinary: false,
      data: Buffer.from(
        JSON.stringify({ protocol: GATEWAY_WS_PROTOCOL, type: 'auth', requestId: 'r1b', token: replacedToken })
      )
    });
    expect(
      await pool.closeLocalConnection('conn-close-replaced', 'replaced_by_new_connection')
    ).toBe(true);
    expect(replacedFake.closeCode()).toBe(GatewayWsCloseCode.replacedByNewConnection);
    expect(replacedFake.closeReason()).toBe('replaced_by_new_connection');

    // 2. Revoke while handleAuth is awaiting inbound.connected prevents authed and emits compensating disconnect
    holdNextConnect = true;
    const authFake = createFakeTransport('t-revoke-mid-auth');
    const authToken = tokenVerifier.sign({
      connId: 'conn-revoke-mid-auth',
      namespace: 'plugin-debug',
      issuedAt: now,
      expiresAt: now + 60_000
    });
    const authPromise = pool.handleRawMessage(authFake.conn, {
      isBinary: false,
      data: Buffer.from(
        JSON.stringify({ protocol: GATEWAY_WS_PROTOCOL, type: 'auth', requestId: 'r2', token: authToken })
      )
    });
    await vi.waitFor(() => {
      expect(pool.isAuthenticating('conn-revoke-mid-auth')).toBe(true);
    });
    expect(await pool.closeLocalConnection('conn-revoke-mid-auth', 'revoked_mid_auth')).toBe(true);
    releaseAuthGate();
    await authPromise;

    expect(authFake.isClosed()).toBe(true);
    expect(authFake.sent.some((m) => (m as { type?: string }).type === 'authed')).toBe(false);
    expect(pool.hasLocalConnection('conn-revoke-mid-auth')).toBe(false);
    expect(await clusterState.getConnectionRoute('conn-revoke-mid-auth')).toBeNull();
    expect(
      events.filter((e) => e.kind === 'inbound.disconnected' && e.connectionId === 'conn-revoke-mid-auth')
    ).toHaveLength(1);

    // 3. Bounded stream channel fails & cancels when unread chunks exceed maxStreamBufferChunks (2)
    const streamFake = createFakeTransport('t-stream-cap');
    const streamToken = tokenVerifier.sign({
      connId: 'conn-stream-cap',
      namespace: 'plugin-debug',
      issuedAt: now,
      expiresAt: now + 60_000
    });
    await pool.handleRawMessage(streamFake.conn, {
      isBinary: false,
      data: Buffer.from(
        JSON.stringify({ protocol: GATEWAY_WS_PROTOCOL, type: 'auth', requestId: 'r3', token: streamToken })
      )
    });
    const opened = await pool.openStream('conn-stream-cap', { streamId: 's-cap', payload: {} });
    for (let i = 0; i < 3; i += 1) {
      await pool.handleRawMessage(streamFake.conn, {
        isBinary: false,
        data: Buffer.from(
          JSON.stringify({
            protocol: GATEWAY_WS_PROTOCOL,
            type: 'stream.data',
            streamId: 's-cap',
            payload: { i }
          })
        )
      });
    }
    expect(
      streamFake.sent.some(
        (m) =>
          (m as { type?: string; reason?: string }).type === 'stream.cancel' &&
          (m as { reason?: string }).reason === 'stream_buffer_exceeded'
      )
    ).toBe(true);
    const receivedChunks: unknown[] = [];
    const consumeOverflow = async () => {
      for await (const chunk of opened.chunks) {
        receivedChunks.push(chunk);
      }
    };
    await expect(consumeOverflow()).rejects.toMatchObject({
      code: GatewayProtocolErrorCode.slowConsumer
    });
    expect(receivedChunks).toHaveLength(2);
  });
});
