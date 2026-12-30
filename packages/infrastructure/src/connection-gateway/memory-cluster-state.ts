import type { GatewayRole } from '@fastgpt-plugin/connection-gateway-protocol';

import type {
  ClusterStatePort,
  GatewayConnectionRoute,
  GatewayNodeInfo
} from './cluster-state.port';

/**
 * 内存版集群状态实现：用于单副本轻量部署与单元测试（零 Redis 依赖）。
 */
export class InMemoryClusterState implements ClusterStatePort {
  private readonly nodes = new Map<string, GatewayNodeInfo>();
  private readonly routes = new Map<string, GatewayConnectionRoute>();
  private readonly leases = new Map<string, { ownerNodeId: string; expiresAt: number }>();
  private readonly subscribers = new Map<string, Set<(message: string) => void>>();

  async upsertNodeHeartbeat(
    node: Omit<GatewayNodeInfo, 'updatedAt' | 'expiresAt'>,
    ttlMs: number,
    now = Date.now()
  ): Promise<void> {
    const effectiveTtl = Math.max(1, ttlMs);
    this.nodes.set(node.nodeId, {
      ...node,
      updatedAt: now,
      expiresAt: now + effectiveTtl
    });
  }

  async listAliveNodes(role?: GatewayRole, now = Date.now()): Promise<GatewayNodeInfo[]> {
    const alive: GatewayNodeInfo[] = [];
    for (const [nodeId, node] of this.nodes.entries()) {
      if (node.expiresAt <= now) {
        this.nodes.delete(nodeId);
        continue;
      }
      if (!role || node.roles.includes(role)) {
        alive.push(node);
      }
    }

    return alive.sort((left, right) => left.nodeId.localeCompare(right.nodeId));
  }

  async removeNode(nodeId: string): Promise<void> {
    this.nodes.delete(nodeId);
  }

  async setConnectionRoute(route: GatewayConnectionRoute, ttlMs: number): Promise<void> {
    const effectiveTtl = Math.max(1, ttlMs);
    this.routes.set(route.connId, {
      ...route,
      expiresAt: Math.min(route.expiresAt, route.lastSeenAt + effectiveTtl)
    });
  }

  async setConnectionRouteIfAbsent(
    route: GatewayConnectionRoute,
    ttlMs: number,
    now = Date.now()
  ): Promise<boolean> {
    const existing = this.routes.get(route.connId);
    if (existing && existing.expiresAt > now) {
      return false;
    }
    await this.setConnectionRoute(route, ttlMs);
    return true;
  }

  async getConnectionRoute(
    connId: string,
    now = Date.now()
  ): Promise<GatewayConnectionRoute | null> {
    const route = this.routes.get(connId);
    if (!route) {
      return null;
    }
    if (route.expiresAt <= now) {
      this.routes.delete(connId);
      return null;
    }
    return route;
  }

  async renewConnectionRoute(
    connId: string,
    nodeId: string,
    ttlMs: number,
    now = Date.now()
  ): Promise<boolean> {
    const route = await this.getConnectionRoute(connId, now);
    if (!route || route.nodeId !== nodeId) {
      return false;
    }

    this.routes.set(connId, {
      ...route,
      lastSeenAt: now,
      expiresAt: now + Math.max(1, ttlMs)
    });
    return true;
  }

  async deleteConnectionRoute(connId: string, expectedNodeId?: string): Promise<boolean> {
    const route = this.routes.get(connId);
    if (!route) {
      return false;
    }
    if (expectedNodeId && route.nodeId !== expectedNodeId) {
      return false;
    }
    this.routes.delete(connId);
    return true;
  }

  async acquireLease(
    resourceKey: string,
    ownerNodeId: string,
    ttlMs: number,
    now = Date.now()
  ): Promise<boolean> {
    const existing = this.leases.get(resourceKey);
    if (existing && existing.expiresAt > now) {
      return false;
    }

    this.leases.set(resourceKey, {
      ownerNodeId,
      expiresAt: now + Math.max(1, ttlMs)
    });
    return true;
  }

  async renewLease(
    resourceKey: string,
    ownerNodeId: string,
    ttlMs: number,
    now = Date.now()
  ): Promise<boolean> {
    const existing = this.leases.get(resourceKey);
    if (!existing || existing.expiresAt <= now || existing.ownerNodeId !== ownerNodeId) {
      return false;
    }

    this.leases.set(resourceKey, {
      ownerNodeId,
      expiresAt: now + Math.max(1, ttlMs)
    });
    return true;
  }

  async releaseLease(resourceKey: string, ownerNodeId: string): Promise<boolean> {
    const existing = this.leases.get(resourceKey);
    if (!existing || existing.ownerNodeId !== ownerNodeId) {
      return false;
    }

    this.leases.delete(resourceKey);
    return true;
  }

  async getLeaseOwner(resourceKey: string, now = Date.now()): Promise<string | null> {
    const existing = this.leases.get(resourceKey);
    if (!existing) {
      return null;
    }
    if (existing.expiresAt <= now) {
      this.leases.delete(resourceKey);
      return null;
    }
    return existing.ownerNodeId;
  }

  async publishBroadcast(channel: string, message: string): Promise<void> {
    const handlers = this.subscribers.get(channel);
    if (!handlers) {
      return;
    }
    for (const handler of [...handlers]) {
      handler(message);
    }
  }

  async subscribeBroadcast(
    channel: string,
    handler: (message: string) => void
  ): Promise<() => Promise<void>> {
    let handlers = this.subscribers.get(channel);
    if (!handlers) {
      handlers = new Set();
      this.subscribers.set(channel, handlers);
    }
    handlers.add(handler);

    return async () => {
      const current = this.subscribers.get(channel);
      if (!current) {
        return;
      }
      current.delete(handler);
      if (current.size === 0) {
        this.subscribers.delete(channel);
      }
    };
  }

  async close(): Promise<void> {
    this.subscribers.clear();
  }
}
