import type { GatewayUplinkEvent } from '@fastgpt-plugin/connection-gateway-protocol';

/**
 * 可插拔上行事件投递器接口（统一承载 Inbound 与 Outbound 事件）。
 * 核心内置 HTTP Webhook Sink，未来可按需插拔 Redis Stream / BullMQ / NATS / Kafka 适配器。
 */
export interface GatewayUplinkSink {
  readonly type: string;
  deliver(event: GatewayUplinkEvent, options?: { signal?: AbortSignal }): Promise<void>;
  close?(): Promise<void>;
}
