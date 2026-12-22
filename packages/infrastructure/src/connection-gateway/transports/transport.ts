import type { GatewayWsServerMessage } from '@fastgpt-plugin/connection-gateway-protocol';

export type GatewayTransportConnection = {
  readonly id: string;
  readonly remoteAddress?: string;
  readonly bufferedAmount: number;
  sendMessage(message: GatewayWsServerMessage): Promise<void>;
  sendRaw(data: string | Buffer, options?: { binary?: boolean }): Promise<void>;
  close(code?: number, reason?: string): void;
};

export type GatewayTransportRawMessage = {
  data: Buffer;
  isBinary: boolean;
};

export type GatewayTransportHandlers = {
  onConnection?(connection: GatewayTransportConnection): void;
  onMessage(
    connection: GatewayTransportConnection,
    message: GatewayTransportRawMessage
  ): Promise<void> | void;
  onClose?(connection: GatewayTransportConnection, code: number, reason: string): void;
  onError?(connection: GatewayTransportConnection | null, error: Error): void;
  onSlowConsumer?(connection: GatewayTransportConnection, bufferedBytes: number): void;
  onBufferBytes?(bufferedBytes: number): void;
};

