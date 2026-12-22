import {
  GatewayProtocolErrorCode,
  type GatewayResourceLimits
} from '@fastgpt-plugin/connection-gateway-protocol';

export class GatewayLimitError extends Error {
  constructor(
    readonly code: GatewayProtocolErrorCode,
    readonly httpStatus: number,
    message: string,
    readonly data?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'GatewayLimitError';
  }
}

export class ConnectionGatewayResourceLimiter {
  private activeConnections = 0;
  private readonly inFlightByConnection = new Map<string, number>();

  constructor(readonly limits: GatewayResourceLimits) {}

  acquireConnection(): void {
    if (this.activeConnections >= this.limits.maxConnections) {
      throw new GatewayLimitError(
        GatewayProtocolErrorCode.resourceLimitExceeded,
        429,
        `Max connections limit exceeded (${this.limits.maxConnections})`,
        { limit: 'maxConnections', max: this.limits.maxConnections }
      );
    }
    this.activeConnections += 1;
  }

  releaseConnection(): void {
    this.activeConnections = Math.max(0, this.activeConnections - 1);
  }

  acquireInFlight(connId: string): void {
    const current = this.inFlightByConnection.get(connId) ?? 0;
    if (current >= this.limits.maxInFlightPerConnection) {
      throw new GatewayLimitError(
        GatewayProtocolErrorCode.resourceLimitExceeded,
        429,
        `Max in-flight streams limit exceeded (${this.limits.maxInFlightPerConnection})`,
        {
          limit: 'maxInFlightPerConnection',
          connId,
          max: this.limits.maxInFlightPerConnection
        }
      );
    }

    this.inFlightByConnection.set(connId, current + 1);
  }

  releaseInFlight(connId: string): void {
    const current = this.inFlightByConnection.get(connId) ?? 0;
    if (current <= 1) {
      this.inFlightByConnection.delete(connId);
      return;
    }

    this.inFlightByConnection.set(connId, current - 1);
  }

  assertFrameBytes(value: string | Buffer | unknown, overrideMaxBytes?: number): number {
    const maxBytes = overrideMaxBytes
      ? Math.min(overrideMaxBytes, this.limits.maxFrameBytes)
      : this.limits.maxFrameBytes;
    const bytes =
      typeof value === 'string'
        ? Buffer.byteLength(value, 'utf8')
        : Buffer.isBuffer(value)
          ? value.byteLength
          : Buffer.byteLength(JSON.stringify(value), 'utf8');

    if (bytes > maxBytes) {
      throw new GatewayLimitError(
        GatewayProtocolErrorCode.frameTooLarge,
        413,
        `Gateway frame exceeds max size (${bytes} > ${maxBytes})`,
        { max: maxBytes, actual: bytes }
      );
    }

    return bytes;
  }

  getActiveConnections(): number {
    return this.activeConnections;
  }

  getInFlightCount(): number {
    let count = 0;
    for (const value of this.inFlightByConnection.values()) {
      count += value;
    }
    return count;
  }
}

