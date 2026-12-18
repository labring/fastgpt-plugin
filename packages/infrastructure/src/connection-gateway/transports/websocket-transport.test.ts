import { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { Socket } from 'node:net';

import { describe, expect, it, vi } from 'vitest';

import { ConnectionGatewayResourceLimiter } from '../resource-limiter';

import { WebSocketConnectionGatewayTransport } from './websocket-transport';

class FakeSocket extends EventEmitter {
  remoteAddress = '127.0.0.1';
  destroyed = false;
  writableEnded = false;
  readonly writes: Buffer[] = [];
  readonly endCalls: Buffer[] = [];

  write(data: string | Buffer, cb?: (err?: Error | null) => void): boolean {
    if (this.writableEnded) {
      const err = Object.assign(new Error('write after end'), {
        code: 'ERR_STREAM_WRITE_AFTER_END'
      });
      if (cb) cb(err);
      else throw err;
      return false;
    }
    this.writes.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
    cb?.(null);
    return true;
  }

  end(data?: string | Buffer): this {
    if (this.writableEnded) {
      throw Object.assign(new Error('write after end'), {
        code: 'ERR_STREAM_WRITE_AFTER_END'
      });
    }
    this.writableEnded = true;
    if (data !== undefined) {
      this.endCalls.push(Buffer.isBuffer(data) ? data : Buffer.from(data));
    }
    return this;
  }

  destroy(): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    this.writableEnded = true;
    this.emit('close');
    return this;
  }
}

function makeUpgradeRequest(url = '/connection-gateway/v1'): IncomingMessage {
  return {
    url,
    headers: {
      upgrade: 'websocket',
      'sec-websocket-version': '13',
      'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ=='
    }
  } as unknown as IncomingMessage;
}

function makeMaskedCloseFrame(): Buffer {
  const mask = Buffer.from([1, 2, 3, 4]);
  return Buffer.concat([Buffer.from([0x88, 0x80]), mask]);
}

describe('WebSocketConnectionGatewayTransport', () => {
  it('closes immediately and releases connection slot when peer ends half-open socket', () => {
    const limiter = new ConnectionGatewayResourceLimiter({
      maxConnections: 1,
      maxSessionsPerSubject: 10,
      maxInFlightPerSession: 10,
      maxEnvelopeBytes: 64 * 1024,
      slowConsumerBufferBytes: 64 * 1024
    });
    const onClose = vi.fn();
    const transport = new WebSocketConnectionGatewayTransport({
      path: '/connection-gateway/v1',
      maxFrameBytes: 64 * 1024,
      limiter,
      handlers: {
        onMessage: vi.fn(),
        onClose
      }
    });

    const socket = new FakeSocket();
    transport.handleUpgrade(makeUpgradeRequest(), socket as unknown as Socket, Buffer.alloc(0));

    // Simulate peer SIGKILL sending TCP FIN on an allowHalfOpen HTTP socket (emits 'end' only)
    socket.emit('end');

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(socket.destroyed).toBe(true);
    // Connection slot should be released so a second connection can acquire immediately
    const secondSocket = new FakeSocket();
    transport.handleUpgrade(
      makeUpgradeRequest(),
      secondSocket as unknown as Socket,
      Buffer.alloc(0)
    );
    expect(secondSocket.destroyed).toBe(false);
    secondSocket.destroy();
  });

  it('does not throw ERR_STREAM_WRITE_AFTER_END when peer echoes Close after server close()', () => {
    const limiter = new ConnectionGatewayResourceLimiter({
      maxConnections: 5,
      maxSessionsPerSubject: 10,
      maxInFlightPerSession: 10,
      maxEnvelopeBytes: 64 * 1024,
      slowConsumerBufferBytes: 64 * 1024
    });
    const onError = vi.fn();
    const onClose = vi.fn();
    let capturedConn: { close: (reason?: Error) => void } | null = null;
    const transport = new WebSocketConnectionGatewayTransport({
      path: '/connection-gateway/v1',
      maxFrameBytes: 64 * 1024,
      limiter,
      handlers: {
        onConnection: (conn) => {
          capturedConn = conn;
        },
        onMessage: vi.fn(),
        onError,
        onClose
      }
    });

    const socket = new FakeSocket();
    transport.handleUpgrade(makeUpgradeRequest(), socket as unknown as Socket, Buffer.alloc(0));

    capturedConn!.close(new Error('Gateway session revoked'));
    expect(socket.endCalls).toHaveLength(1);

    // Peer replies with WebSocket Close frame while socket.writableEnded is already true
    socket.emit('data', makeMaskedCloseFrame());

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[1]?.message).toBe('Gateway session revoked');
    expect(socket.endCalls).toHaveLength(1);
    expect(socket.destroyed).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
