import http from 'node:http';
import net from 'node:net';

import {
  GatewayProtocolErrorCode,
  GatewayWsCloseCode
} from '@fastgpt-plugin/connection-gateway-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket as WsClient } from 'ws';

import { GatewayError } from '../gateway-error';
import { ConnectionGatewayResourceLimiter } from '../resource-limiter';

import type { GatewayTransportConnection } from './transport';
import { WebSocketConnectionGatewayTransport } from './websocket-transport';

async function startServer(transport: WebSocketConnectionGatewayTransport) {
  const server = http.createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  server.on('upgrade', (req, socket, head) => {
    transport.handleUpgrade(req, socket, head);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('Failed to get test server address');
  }

  return {
    port: address.port,
    close: async () => {
      await transport.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

describe('WebSocketConnectionGatewayTransport (ws)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('supports text and binary messages and enforces path matching', async () => {
    const received: Array<{ text: string; isBinary: boolean }> = [];
    const limiter = new ConnectionGatewayResourceLimiter({
      maxConnections: 10,
      maxInFlightPerConnection: 10,
      maxFrameBytes: 64 * 1024,
      slowConsumerBufferBytes: 1024 * 1024
    });

    const transport = new WebSocketConnectionGatewayTransport({
      path: '/connection-gateway/v1',
      maxFrameBytes: 64 * 1024,
      slowConsumerBufferBytes: 1024 * 1024,
      limiter,
      handlers: {
        onMessage: async (conn, raw) => {
          received.push({ text: raw.data.toString('utf8'), isBinary: raw.isBinary });
          await conn.sendRaw(raw.data, { binary: raw.isBinary });
        }
      }
    });

    const srv = await startServer(transport);
    cleanups.push(srv.close);

    // Wrong path is rejected
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws = new WsClient(`ws://127.0.0.1:${srv.port}/wrong-path`);
        ws.once('open', () => resolve());
        ws.once('error', reject);
      })
    ).rejects.toThrow();

    // Valid path supports both text and binary frames
    const ws = new WsClient(`ws://127.0.0.1:${srv.port}/connection-gateway/v1`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    const echoes: Array<{ data: string; isBinary: boolean }> = [];
    const twoReceived = new Promise<void>((resolve) => {
      ws.on('message', (data, isBinary) => {
        echoes.push({ data: data.toString('utf8'), isBinary });
        if (echoes.length === 2) resolve();
      });
    });

    ws.send('hello-text');
    ws.send(Buffer.from('hello-binary'));
    await twoReceived;

    expect(received).toEqual([
      { text: 'hello-text', isBinary: false },
      { text: 'hello-binary', isBinary: true }
    ]);
    expect(echoes).toEqual([
      { data: 'hello-text', isBinary: false },
      { data: 'hello-binary', isBinary: true }
    ]);

    ws.close();
  });

  it('rejects connections exceeding maxConnections and enforces slowConsumerBufferBytes', async () => {
    const onSlowConsumer = vi.fn();
    const onClose = vi.fn();
    let serverConn: GatewayTransportConnection | null = null;

    const limiter = new ConnectionGatewayResourceLimiter({
      maxConnections: 1,
      maxInFlightPerConnection: 5,
      maxFrameBytes: 64 * 1024,
      slowConsumerBufferBytes: 16 // intentionally tiny to trigger slow consumer
    });

    const transport = new WebSocketConnectionGatewayTransport({
      path: '/gw',
      maxFrameBytes: 64 * 1024,
      slowConsumerBufferBytes: 16,
      limiter,
      handlers: {
        onConnection: (conn) => {
          serverConn = conn;
        },
        onMessage: () => {},
        onClose,
        onSlowConsumer
      }
    });

    const srv = await startServer(transport);
    cleanups.push(srv.close);

    const ws1 = new WsClient(`ws://127.0.0.1:${srv.port}/gw`);
    await new Promise<void>((resolve, reject) => {
      ws1.once('open', () => resolve());
      ws1.once('error', reject);
    });
    await vi.waitFor(() => {
      expect(serverConn).not.toBeNull();
    });

    // Second connection hits maxConnections = 1
    await expect(
      new Promise<void>((resolve, reject) => {
        const ws2 = new WsClient(`ws://127.0.0.1:${srv.port}/gw`);
        ws2.once('open', () => resolve());
        ws2.once('error', reject);
      })
    ).rejects.toThrow();

    // Sending payload > slowConsumerBufferBytes (16B) rejects with slowConsumer & closes socket
    await expect(serverConn!.sendRaw('x'.repeat(32))).rejects.toMatchObject({
      code: GatewayProtocolErrorCode.slowConsumer
    });
    expect(onSlowConsumer).toHaveBeenCalledTimes(1);

    await new Promise<void>((resolve) => {
      if (ws1.readyState === WsClient.CLOSED) return resolve();
      ws1.once('close', () => resolve());
    });
    // 客户端 close 事件可能早于服务端 TCP FIN/close 回调，等待服务端释放连接配额。
    await vi.waitFor(() => {
      expect(onClose).toHaveBeenCalledWith(serverConn, GatewayWsCloseCode.slowConsumer, expect.any(String));
      expect(limiter.getActiveConnections()).toBe(0);
    });
    expect(new GatewayError(GatewayProtocolErrorCode.slowConsumer, 429, 'slow').httpStatus).toBe(
      429
    );
  });

  it('does not leak maxConnections quota when ws rejects an invalid upgrade request', async () => {
    const limiter = new ConnectionGatewayResourceLimiter({
      maxConnections: 1,
      maxInFlightPerConnection: 5,
      maxFrameBytes: 64 * 1024,
      slowConsumerBufferBytes: 1024 * 1024
    });

    const transport = new WebSocketConnectionGatewayTransport({
      path: '/gw',
      maxFrameBytes: 64 * 1024,
      slowConsumerBufferBytes: 1024 * 1024,
      limiter,
      handlers: {
        onMessage: () => {}
      }
    });

    const srv = await startServer(transport);
    cleanups.push(srv.close);

    // Send malformed upgrade (missing Sec-WebSocket-Key / Sec-WebSocket-Version)
    const responseHead = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(srv.port, '127.0.0.1', () => {
        socket.write(
          'GET /gw HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n'
        );
      });
      let data = '';
      socket.on('data', (chunk) => {
        data += chunk.toString('utf8');
      });
      socket.on('end', () => resolve(data));
      socket.on('close', () => resolve(data));
      socket.on('error', reject);
    });

    expect(responseHead).toContain('400');
    expect(limiter.getActiveConnections()).toBe(0);

    // A subsequent valid connection must succeed (proving the single slot was not leaked)
    const ws = new WsClient(`ws://127.0.0.1:${srv.port}/gw`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    expect(limiter.getActiveConnections()).toBe(1);
    ws.close();
  });

  it('serializes incoming WebSocket messages per connection in strict arrival order', async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const limiter = new ConnectionGatewayResourceLimiter({
      maxConnections: 10,
      maxInFlightPerConnection: 10,
      maxFrameBytes: 64 * 1024,
      slowConsumerBufferBytes: 64 * 1024
    });

    const transport = new WebSocketConnectionGatewayTransport({
      path: '/gw',
      maxFrameBytes: 64 * 1024,
      slowConsumerBufferBytes: 64 * 1024,
      limiter,
      handlers: {
        onMessage: async (_conn, raw) => {
          const label = raw.data.toString('utf8');
          order.push(`start:${label}`);
          if (label === 'first') {
            await firstGate;
          }
          order.push(`end:${label}`);
        }
      }
    });

    const srv = await startServer(transport);
    cleanups.push(srv.close);

    const ws = new WsClient(`ws://127.0.0.1:${srv.port}/gw`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    ws.send('first');
    ws.send('second');

    await vi.waitFor(() => {
      expect(order).toEqual(['start:first']);
    });
    // Second frame must not start while first is still processing
    await new Promise((r) => setTimeout(r, 30));
    expect(order).toEqual(['start:first']);

    releaseFirst();
    await vi.waitFor(() => {
      expect(order).toEqual(['start:first', 'end:first', 'start:second', 'end:second']);
    });
    ws.close();
  });

  it('rejects malformed upgrade URLs with 404 without crashing or leaking connection quota', async () => {
    const limiter = new ConnectionGatewayResourceLimiter({
      maxConnections: 2,
      maxInFlightPerConnection: 10,
      maxFrameBytes: 64 * 1024,
      slowConsumerBufferBytes: 64 * 1024
    });

    const transport = new WebSocketConnectionGatewayTransport({
      path: '/gw',
      maxFrameBytes: 64 * 1024,
      slowConsumerBufferBytes: 64 * 1024,
      limiter,
      handlers: { onMessage: vi.fn() }
    });
    const srv = await startServer(transport);
    cleanups.push(srv.close);

    const responseHead = await new Promise<string>((resolve, reject) => {
      const socket = net.connect({ host: '127.0.0.1', port: srv.port }, () => {
        socket.write(
          'GET //[::1 HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
        );
      });
      let data = '';
      socket.on('data', (chunk) => {
        data += chunk.toString('utf8');
      });
      socket.on('end', () => resolve(data));
      socket.on('close', () => resolve(data));
      socket.on('error', reject);
    });

    expect(responseHead).toContain('404');
    expect(limiter.getActiveConnections()).toBe(0);
  });

  it('bounds inbound message queue depth and drops queued frames when closed', async () => {
    const processed: string[] = [];
    const errors: Error[] = [];
    const onClose = vi.fn();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const limiter = new ConnectionGatewayResourceLimiter({
      maxConnections: 10,
      maxInFlightPerConnection: 10,
      maxFrameBytes: 64 * 1024,
      slowConsumerBufferBytes: 64 * 1024
    });

    const transport = new WebSocketConnectionGatewayTransport({
      path: '/gw',
      maxFrameBytes: 64 * 1024,
      slowConsumerBufferBytes: 64 * 1024,
      maxInboundQueueMessages: 2,
      limiter,
      handlers: {
        onMessage: async (_conn, raw) => {
          const text = raw.data.toString('utf8');
          processed.push(text);
          if (text === 'msg-1') {
            await firstGate;
          }
        },
        onError: (_conn, err) => errors.push(err),
        onClose
      }
    });

    const srv = await startServer(transport);
    cleanups.push(srv.close);

    const ws = new WsClient(`ws://127.0.0.1:${srv.port}/gw`);
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });

    // Send 4 frames while msg-1 is blocked -> exceeds maxInboundQueueMessages (2) -> terminates connection
    ws.send('msg-1');
    ws.send('msg-2');
    ws.send('msg-3');
    ws.send('msg-4');

    await vi.waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
    expect(onClose).toHaveBeenCalledWith(
      expect.anything(),
      GatewayWsCloseCode.slowConsumer,
      'inbound queue limit exceeded'
    );
    expect(
      errors.some((e) => e.message.includes('Inbound message queue limit exceeded (messages=3,'))
    ).toBe(true);

    // Releasing msg-1 after close must NOT drain dropped queued messages
    releaseFirst();
    await new Promise((r) => setTimeout(r, 20));
    expect(processed).toEqual(['msg-1']);
  });
});
