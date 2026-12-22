import type {
  OutboundDriver,
  OutboundDriverConnection,
  OutboundDriverContext,
  OutboundIncomingFrame
} from './outbound-driver.port';

export type MockOutboundSessionHandle = {
  endpointId: string;
  version: number;
  emitFrame: (frame: Omit<OutboundIncomingFrame, 'ack'>) => Promise<{ acked: boolean }>;
  simulateDisconnect: (reason?: string) => void;
};

/**
 * 可控 Mock 出向驱动：用于契约测试、多副本故障漂移与零双活（maxConcurrency === 1）验证。
 */
export class MockOutboundDriver implements OutboundDriver {
  readonly name = 'mock';
  private readonly activeByEndpoint = new Map<string, Set<MockOutboundSessionHandle>>();
  readonly maxConcurrentByEndpoint = new Map<string, number>();
  connectAttempts = 0;
  failNextConnectCount = 0;

  async connect(ctx: OutboundDriverContext): Promise<OutboundDriverConnection> {
    this.connectAttempts += 1;
    if (this.failNextConnectCount > 0) {
      this.failNextConnectCount -= 1;
      throw new Error('Mock outbound connect failed');
    }

    const endpointId = ctx.record.endpointId;
    const set = this.activeByEndpoint.get(endpointId) ?? new Set<MockOutboundSessionHandle>();

    const handle: MockOutboundSessionHandle = {
      endpointId,
      version: ctx.record.version,
      emitFrame: async (frame) => {
        let acked = false;
        await ctx.onFrame({
          ...frame,
          ack: () => {
            acked = true;
          }
        });
        return { acked };
      },
      simulateDisconnect: (reason = 'mock_disconnect') => {
        set.delete(handle);
        ctx.onDisconnected(reason);
      }
    };

    set.add(handle);
    this.activeByEndpoint.set(endpointId, set);
    const prevMax = this.maxConcurrentByEndpoint.get(endpointId) ?? 0;
    if (set.size > prevMax) {
      this.maxConcurrentByEndpoint.set(endpointId, set.size);
    }

    ctx.onConnected();

    return {
      close: async () => {
        set.delete(handle);
      }
    };
  }

  getActiveHandles(endpointId: string): MockOutboundSessionHandle[] {
    return [...(this.activeByEndpoint.get(endpointId) ?? [])];
  }

  getTotalActiveCount(): number {
    let total = 0;
    for (const set of this.activeByEndpoint.values()) {
      total += set.size;
    }
    return total;
  }
}
