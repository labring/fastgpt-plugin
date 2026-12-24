import type { OutboundEndpointRecord } from '@fastgpt-plugin/connection-gateway-protocol';

export type OutboundIncomingFrame = {
  eventId?: string;
  payload: unknown;
  meta?: Record<string, string>;
  /**
   * 仅当 OutboundPoolManager 确认 GatewayUplinkSink.deliver() 成功后才调用，
   * 以满足飞书/企微等平台“先落队再 3 秒内 ACK”的 at-least-once 语义。
   */
  ack: () => Promise<void> | void;
};

export type OutboundDriverContext = {
  record: OutboundEndpointRecord;
  signal: AbortSignal;
  onConnected: () => void;
  onFrame: (frame: OutboundIncomingFrame) => Promise<void>;
  onError: (error: Error) => void;
  onDisconnected: (reason?: string) => void;
};

export type OutboundDriverConnection = {
  send?(payload: unknown): Promise<void>;
  close(): Promise<void>;
};

/**
 * 出向长连接平台驱动接口（供飞书 WSClient、企微长连接、钉钉 Stream 等薄适配器实现）。
 */
export interface OutboundDriver {
  readonly name: string;
  connect(ctx: OutboundDriverContext): Promise<OutboundDriverConnection>;
}
