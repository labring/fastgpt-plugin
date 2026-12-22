import type {
  GatewayMetrics,
  GatewayResourceLimits,
  GatewayRole
} from '@fastgpt-plugin/connection-gateway-protocol';

export class InMemoryConnectionGatewayMetrics {
  private activeConnections = 0;
  private inFlightStreams = 0;
  private streamBufferBytes = 0;
  private slowConsumers = 0;
  private forwardedRequests = 0;
  private redisRoundTripMs = 0;
  private ownedEndpoints = 0;
  private connectedEndpoints = 0;
  private failedDeliveries = 0;

  constructor(
    private readonly nodeId: string,
    private readonly roles: GatewayRole[],
    private readonly limits: GatewayResourceLimits
  ) {}

  snapshot(): GatewayMetrics {
    return {
      nodeId: this.nodeId,
      roles: [...this.roles],
      activeConnections: this.activeConnections,
      inFlightStreams: this.inFlightStreams,
      streamBufferBytes: this.streamBufferBytes,
      slowConsumers: this.slowConsumers,
      forwardedRequests: this.forwardedRequests,
      redisRoundTripMs: this.redisRoundTripMs,
      outbound: {
        ownedEndpoints: this.ownedEndpoints,
        connectedEndpoints: this.connectedEndpoints,
        failedDeliveries: this.failedDeliveries
      },
      limits: {
        maxConnections: this.limits.maxConnections,
        maxInFlightPerConnection: this.limits.maxInFlightPerConnection,
        maxFrameBytes: this.limits.maxFrameBytes,
        slowConsumerBufferBytes: this.limits.slowConsumerBufferBytes
      }
    };
  }

  recordConnectionOpened(): void {
    this.activeConnections += 1;
  }

  recordConnectionClosed(): void {
    this.activeConnections = Math.max(0, this.activeConnections - 1);
  }

  recordStreamStarted(): void {
    this.inFlightStreams += 1;
  }

  recordStreamCompleted(): void {
    this.inFlightStreams = Math.max(0, this.inFlightStreams - 1);
  }

  recordStreamBufferBytes(bytes: number): void {
    this.streamBufferBytes = Math.max(0, bytes);
  }

  recordSlowConsumer(): void {
    this.slowConsumers += 1;
  }

  recordForwardedRequest(): void {
    this.forwardedRequests += 1;
  }

  recordRedisRoundTrip(durationMs: number): void {
    this.redisRoundTripMs = Math.max(0, durationMs);
  }

  setOutboundCounts(counts: { ownedEndpoints: number; connectedEndpoints: number }): void {
    this.ownedEndpoints = Math.max(0, counts.ownedEndpoints);
    this.connectedEndpoints = Math.max(0, counts.connectedEndpoints);
  }

  recordOutboundDeliveryFailure(): void {
    this.failedDeliveries += 1;
  }
}

