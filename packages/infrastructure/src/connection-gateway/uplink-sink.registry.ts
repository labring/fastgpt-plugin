import type {
  GatewayNamespace,
  GatewayUplinkEvent
} from '@fastgpt-plugin/connection-gateway-protocol';

import type { GatewayUpstreamSinkConfig } from '../env';

import { HttpUplinkSink } from './http-uplink-sink';
import type { GatewayUplinkSink } from './uplink-sink.port';

export const WILDCARD_NAMESPACE = '*';

export type UplinkSinkFactory = (config: GatewayUpstreamSinkConfig) => GatewayUplinkSink;

/**
 * 按 namespace 路由上行事件的 Sink 注册表，支持动态注册自定义 Sink 实现（如队列适配器）。
 */
export class UplinkSinkRegistry {
  private readonly sinks = new Map<string, GatewayUplinkSink>();

  register(namespace: GatewayNamespace | typeof WILDCARD_NAMESPACE, sink: GatewayUplinkSink): void {
    this.sinks.set(namespace, sink);
  }

  resolve(namespace: GatewayNamespace): GatewayUplinkSink | null {
    return this.sinks.get(namespace) ?? this.sinks.get(WILDCARD_NAMESPACE) ?? null;
  }

  async deliver(
    event: GatewayUplinkEvent,
    options?: { signal?: AbortSignal; ignoreMissing?: boolean }
  ): Promise<boolean> {
    const sink = this.resolve(event.namespace);
    if (!sink) {
      if (options?.ignoreMissing) {
        return false;
      }
      throw new Error(`No uplink sink registered for namespace: ${event.namespace}`);
    }

    await sink.deliver(event, { signal: options?.signal });
    return true;
  }

  async close(): Promise<void> {
    const uniqueSinks = new Set(this.sinks.values());
    await Promise.all([...uniqueSinks].map((sink) => sink.close?.()));
    this.sinks.clear();
  }

  static fromConfigMap(
    configs: Record<string, GatewayUpstreamSinkConfig>,
    options?: {
      defaultAuthToken?: string;
      factories?: Record<string, UplinkSinkFactory>;
    }
  ): UplinkSinkRegistry {
    const registry = new UplinkSinkRegistry();

    for (const [namespace, config] of Object.entries(configs)) {
      const customFactory = options?.factories?.[config.type];
      if (customFactory) {
        registry.register(namespace, customFactory(config));
        continue;
      }

      if (config.type === 'http') {
        registry.register(
          namespace,
          new HttpUplinkSink({
            url: config.url,
            authToken: config.authToken ?? options?.defaultAuthToken,
            hmacSecret: config.hmacSecret,
            timeoutMs: config.timeoutMs,
            maxRetries: config.maxRetries
          })
        );
      }
    }

    return registry;
  }
}
