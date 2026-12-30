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
  maxInboundQueueMessages?: number;
  maxInboundQueueBytes?: number;
  limiter: ConnectionGatewayResourceLimiter;
  handlers: GatewayTransportHandlers;
};

const DEFAULT_MAX_INBOUND_QUEUE_MESSAGES = 256;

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
          maxInboundQueueMessages:
            this.options.maxInboundQueueMessages ?? DEFAULT_MAX_INBOUND_QUEUE_MESSAGES,
          maxInboundQueueBytes:
            this.options.maxInboundQueueBytes ??
            Math.max(this.options.maxFrameBytes * 4, this.options.slowConsumerBufferBytes),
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

  stopAccepting(): void {
    this.accepting = false;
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
  private forcedClose: { code: number; reason: string } | null = null;
  // 有界串行入向消息队列 + socket pause/resume 背压，防慢处理或恶意洪泛打爆 Pod 内存。
  private readonly pendingMessages: Array<{ data: Buffer; isBinary: boolean }> = [];
  private pendingMessageBytes = 0;
  private draining = false;
  private paused = false;
  private readonly pauseHighWaterMessages: number;
  private readonly resumeLowWaterMessages: number;
  private readonly pauseHighWaterBytes: number;
  private readonly resumeLowWaterBytes: number;

  constructor(
    private readonly options: {
      ws: WebSocket;
      remoteAddress?: string;
      limiter: ConnectionGatewayResourceLimiter;
      slowConsumerBufferBytes: number;
      maxInboundQueueMessages: number;
      maxInboundQueueBytes: number;
      onMessage(message: { data: Buffer; isBinary: boolean }): Promise<void> | void;
      onError(error: Error): void;
      onSlowConsumer(bufferedBytes: number): void;
      onBufferBytes(bufferedBytes: number): void;
      onClose(code: number, reason: string): void;
    }
  ) {
    this.remoteAddress = options.remoteAddress;
    this.pauseHighWaterMessages = Math.max(1, Math.floor(options.maxInboundQueueMessages / 2));
    this.resumeLowWaterMessages = Math.max(0, Math.floor(this.pauseHighWaterMessages / 2));
    this.pauseHighWaterBytes = Math.max(1, Math.floor(options.maxInboundQueueBytes / 2));
    this.resumeLowWaterBytes = Math.max(0, Math.floor(this.pauseHighWaterBytes / 2));

    options.ws.on('message', (data: RawData, isBinary: boolean) => {
      if (this.closed) {
        return;
      }
      const buffer = rawDataToBuffer(data);
      const nextMessages = this.pendingMessages.length + 1;
      const nextBytes = this.pendingMessageBytes + buffer.byteLength;
      if (
        nextMessages > this.options.maxInboundQueueMessages ||
        nextBytes > this.options.maxInboundQueueBytes
      ) {
        this.pendingMessages.length = 0;
        this.pendingMessageBytes = 0;
        this.options.onError(
          new GatewayError(
            GatewayProtocolErrorCode.slowConsumer,
            429,
            `Inbound message queue limit exceeded (messages=${nextMessages}, bytes=${nextBytes})`
          )
        );
        this.forceTerminate(GatewayWsCloseCode.slowConsumer, 'inbound queue limit exceeded');
        return;
      }

      this.pendingMessages.push({ data: buffer, isBinary });
      this.pendingMessageBytes = nextBytes;

      if (
        !this.paused &&
        (this.pendingMessages.length >= this.pauseHighWaterMessages ||
          this.pendingMessageBytes >= this.pauseHighWaterBytes)
      ) {
        this.paused = true;
        this.options.ws.pause();
      }

      if (!this.draining) {
        void this.drainInboundQueue();
      }
    });

    options.ws.on('error', (error: Error) => {
      this.options.onError(normalizeError(error));
    });

    options.ws.once('close', (code: number, reasonBuffer: Buffer) => {
      if (this.closed) {
        return;
      }
      this.closed = true;
      this.pendingMessages.length = 0;
      this.pendingMessageBytes = 0;
      const effectiveCode = this.forcedClose?.code ?? code;
      const effectiveReason = this.forcedClose?.reason ?? reasonBuffer.toString('utf8');
      this.options.onClose(effectiveCode, effectiveReason);
    });
  }

  private async drainInboundQueue(): Promise<void> {
    this.draining = true;
    try {
      while (!this.closed && this.pendingMessages.length > 0) {
        const next = this.pendingMessages.shift()!;
        this.pendingMessageBytes = Math.max(0, this.pendingMessageBytes - next.data.byteLength);

        if (
          this.paused &&
          this.pendingMessages.length <= this.resumeLowWaterMessages &&
          this.pendingMessageBytes <= this.resumeLowWaterBytes
        ) {
          this.paused = false;
          if (this.options.ws.readyState === WebSocket.OPEN) {
            this.options.ws.resume();
          }
        }

        try {
          await this.options.onMessage(next);
        } catch (error) {
          this.options.onError(normalizeError(error));
        }
      }
    } finally {
      this.draining = false;
      if (this.closed) {
        this.pendingMessages.length = 0;
        this.pendingMessageBytes = 0;
      }
    }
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

    // 慢消费者保护：超限时立即 terminate() 释放底层 TCP 与待发缓冲，不再排队等待 ws.close() 握手。
    if (projectedBuffered > this.options.slowConsumerBufferBytes) {
      this.options.onSlowConsumer(projectedBuffered);
      this.forceTerminate(GatewayWsCloseCode.slowConsumer, 'slow consumer buffer exceeded');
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

  private forceTerminate(code: number, reason: string): void {
    if (this.closed) {
      return;
    }
    this.forcedClose = { code, reason };
    this.options.ws.terminate();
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

