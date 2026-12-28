import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

import {
  GatewayProtocolErrorCode,
  GatewayWsCloseCode,
  type GatewayWsServerMessage
} from '@fastgpt-plugin/connection-gateway-protocol';
import { type RawData, WebSocket, WebSocketServer } from 'ws';

import { GatewayError, normalizeError } from '../gateway-error';
import { ConnectionGatewayResourceLimiter } from '../resource-limiter';

import type { GatewayTransportConnection, GatewayTransportHandlers } from './transport';

export type WebSocketConnectionGatewayTransportOptions = {
  path: string;
  maxFrameBytes: number;
  slowConsumerBufferBytes: number;
  limiter: ConnectionGatewayResourceLimiter;
  handlers: GatewayTransportHandlers;
};

/**
 * 基于 ws 库的 WebSocket 传输层：
 * - 原生支持 RFC 6455 分片帧与文本/二进制帧，并限制 maxPayload；
 * - 真正落实 slowConsumerBufferBytes 背压保护（超限时记录指标并主动断开慢消费者）。
 */
export class WebSocketConnectionGatewayTransport {
  readonly transport = 'websocket' as const;
  private readonly wss: WebSocketServer;
  private readonly connections = new Set<WsGatewayConnection>();
  private accepting = true;

  constructor(private readonly options: WebSocketConnectionGatewayTransportOptions) {
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: options.maxFrameBytes
    });
  }

  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (!this.accepting) {
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    if (!this.matchesPath(request.url)) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    // 先做无副作用容量预检；真正占用配额推迟到 handleUpgrade 回调内，
    // 防止 ws 库对非法升级请求直接写 400 并销毁 socket（不抛异常也不调回调）导致配额永久泄漏。
    if (!this.options.limiter.hasConnectionCapacity()) {
      this.options.handlers.onError?.(
        null,
        new GatewayError(
          GatewayProtocolErrorCode.resourceLimitExceeded,
          429,
          `Max connections limit exceeded (${this.options.limiter.limits.maxConnections})`,
          { limit: 'maxConnections', max: this.options.limiter.limits.maxConnections }
        )
      );
      socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    try {
      this.wss.handleUpgrade(request, socket, head, (ws) => {
        try {
          this.options.limiter.acquireConnection();
        } catch (error) {
          this.options.handlers.onError?.(null, normalizeError(error));
          ws.close(GatewayWsCloseCode.goingAway, 'max connections exceeded');
          return;
        }

        const connection: WsGatewayConnection = new WsGatewayConnection({
          ws,
          remoteAddress: request.socket.remoteAddress,
          limiter: this.options.limiter,
          slowConsumerBufferBytes: this.options.slowConsumerBufferBytes,
          onMessage: (raw): Promise<void> | void => this.options.handlers.onMessage(connection, raw),
          onError: (error) => this.options.handlers.onError?.(connection, error),
          onSlowConsumer: (bufferedBytes) =>
            this.options.handlers.onSlowConsumer?.(connection, bufferedBytes),
          onBufferBytes: (bufferedBytes) => this.options.handlers.onBufferBytes?.(bufferedBytes),
          onClose: (code, reason) => {
            this.connections.delete(connection);
            this.options.limiter.releaseConnection();
            this.options.handlers.onClose?.(connection, code, reason);
          }
        });
        this.connections.add(connection);
        this.options.handlers.onConnection?.(connection);
      });
    } catch (error) {
      const normalized = normalizeError(error);
      this.options.handlers.onError?.(null, normalized);
      socket.destroy(normalized);
    }
  }

  async stop(): Promise<void> {
    this.accepting = false;
    for (const connection of [...this.connections]) {
      connection.close(GatewayWsCloseCode.goingAway, 'gateway shutting down');
    }
    this.connections.clear();
    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve());
    });
  }

  private matchesPath(url: string | undefined): boolean {
    if (!url) {
      return false;
    }

    try {
      const parsed = new URL(url, 'http://localhost');
      return parsed.pathname === this.options.path;
    } catch {
      return false;
    }
  }
}

class WsGatewayConnection implements GatewayTransportConnection {
  readonly id = randomUUID();
  readonly remoteAddress?: string;
  private closed = false;
  // 按连接串行化入向 WS 帧处理，避免并发热更新或异步重试导致帧乱序覆盖。
  private messageQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly options: {
      ws: WebSocket;
      remoteAddress?: string;
      limiter: ConnectionGatewayResourceLimiter;
      slowConsumerBufferBytes: number;
      onMessage(message: { data: Buffer; isBinary: boolean }): Promise<void> | void;
      onError(error: Error): void;
      onSlowConsumer(bufferedBytes: number): void;
      onBufferBytes(bufferedBytes: number): void;
      onClose(code: number, reason: string): void;
    }
  ) {
    this.remoteAddress = options.remoteAddress;

    options.ws.on('message', (data: RawData, isBinary: boolean) => {
      const buffer = rawDataToBuffer(data);
      this.messageQueue = this.messageQueue.then(async () => {
        try {
          await this.options.onMessage({ data: buffer, isBinary });
        } catch (error) {
          this.options.onError(normalizeError(error));
        }
      });
    });

    options.ws.on('error', (error: Error) => {
      this.options.onError(normalizeError(error));
    });

    options.ws.once('close', (code: number, reasonBuffer: Buffer) => {
      if (this.closed) {
        return;
      }
      this.closed = true;
      this.options.onClose(code, reasonBuffer.toString('utf8'));
    });
  }

  get bufferedAmount(): number {
    return this.options.ws.bufferedAmount;
  }

  async sendMessage(message: GatewayWsServerMessage): Promise<void> {
    const serialized = JSON.stringify(message);
    await this.sendRaw(serialized, { binary: false });
  }

  async sendRaw(data: string | Buffer, options?: { binary?: boolean }): Promise<void> {
    if (this.closed || this.options.ws.readyState !== WebSocket.OPEN) {
      throw new GatewayError(
        GatewayProtocolErrorCode.connectionClosed,
        409,
        'WebSocket connection is not open'
      );
    }

    const payloadBytes = this.options.limiter.assertFrameBytes(data);
    const projectedBuffered = this.options.ws.bufferedAmount + payloadBytes;
    this.options.onBufferBytes(projectedBuffered);

    // 慢消费者保护：当待发缓冲区超过阈值时主动断开，避免单个慢端拖垮 Gateway Pod 内存。
    if (projectedBuffered > this.options.slowConsumerBufferBytes) {
      this.options.onSlowConsumer(projectedBuffered);
      this.close(GatewayWsCloseCode.slowConsumer, 'slow consumer buffer exceeded');
      throw new GatewayError(
        GatewayProtocolErrorCode.slowConsumer,
        429,
        `Slow consumer buffer exceeded (${projectedBuffered} > ${this.options.slowConsumerBufferBytes})`,
        {
          bufferedBytes: projectedBuffered,
          limit: this.options.slowConsumerBufferBytes
        }
      );
    }

    await new Promise<void>((resolve, reject) => {
      this.options.ws.send(data, { binary: options?.binary ?? false }, (error) => {
        this.options.onBufferBytes(this.options.ws.bufferedAmount);
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }

  close(code: number = GatewayWsCloseCode.normal, reason = ''): void {
    if (this.closed) {
      return;
    }

    try {
      if (
        this.options.ws.readyState === WebSocket.OPEN ||
        this.options.ws.readyState === WebSocket.CONNECTING
      ) {
        this.options.ws.close(code, reason.slice(0, 120));
      } else {
        this.options.ws.terminate();
      }
    } catch {
      this.options.ws.terminate();
    }
  }
}

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) {
    return data;
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data);
  }
  return Buffer.from(data);
}

