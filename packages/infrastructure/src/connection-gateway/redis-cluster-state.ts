import type { GatewayRole } from '@fastgpt-plugin/connection-gateway-protocol';
import Redis from 'ioredis';

import {
  type ClusterStatePort,
  type GatewayConnectionRoute,
  GatewayConnectionRouteSchema,
  type GatewayNodeInfo,
  GatewayNodeInfoSchema
} from './cluster-state.port';
import { normalizeError } from './gateway-error';

/**
 * 创建不带业务 keyPrefix 的原生 Redis 客户端供 Connection Gateway 集群状态层使用。
 */
export function createGatewayRedisClient(
  redisUrl: string,
  options?: { onError?: (error: Error) => void }
): Redis {
  const client = new Redis(redisUrl, {
    retryStrategy: (times) => Math.min(times * 50, 2_000),
    connectTimeout: 10_000,
    enableOfflineQueue: true
  });
  if (options?.onError) {
    client.on('error', options.onError);
  }
  return client;
}

export type RedisClusterStateOptions = {
  prefix?: string;
  onRoundTrip?: (durationMs: number) => void;
  onError?: (error: Error) => void;
};

/**
 * 基于 Redis 的多副本集群轻状态实现：
 * - 使用 ZSET 维护活跃节点集合，零 KEYS 扫描；
 * - 路由续租/删除及分布式租约均由 Lua 原子校验 owner，防止旧节点覆盖或误删；
 * - 每个 Pod 最多复用 1 条独立 Pub/Sub 订阅连接接收集群广播。
 */
export class RedisClusterState implements ClusterStatePort {
  private readonly prefix: string;
  private subscriber: Redis | null = null;
  private readonly channelHandlers = new Map<string, Set<(message: string) => void>>();
  private readonly pendingSubscribes = new Map<string, Promise<void>>();

  constructor(
    private readonly redis: Redis,
    private readonly options: RedisClusterStateOptions = {}
  ) {
    const rawPrefix = options.prefix ?? 'gw:';
    this.prefix = rawPrefix.endsWith(':') ? rawPrefix : `${rawPrefix}:`;
  }

  async upsertNodeHeartbeat(
    node: Omit<GatewayNodeInfo, 'updatedAt' | 'expiresAt'>,
    ttlMs: number,
    now = Date.now()
  ): Promise<void> {
    const effectiveTtl = Math.max(1, ttlMs);
    const record: GatewayNodeInfo = {
      ...node,
      updatedAt: now,
      expiresAt: now + effectiveTtl
    };

    await this.measure(async () => {
      await this.redis
        .multi()
        .set(this.nodeKey(node.nodeId), JSON.stringify(record), 'PX', effectiveTtl)
        .zadd(this.nodesIndexKey(), record.expiresAt, node.nodeId)
        .zremrangebyscore(this.nodesIndexKey(), '-inf', now)
        .exec();
    });
  }

  async listAliveNodes(role?: GatewayRole, now = Date.now()): Promise<GatewayNodeInfo[]> {
    return this.measure(async () => {
      const nodeIds = await this.redis.zrangebyscore(this.nodesIndexKey(), now + 1, '+inf');
      if (nodeIds.length === 0) {
        return [];
      }

      const rawValues = await this.redis.mget(...nodeIds.map((id) => this.nodeKey(id)));
      const alive: GatewayNodeInfo[] = [];
      const staleIds: string[] = [];

      rawValues.forEach((raw, index) => {
        const nodeId = nodeIds[index]!;
        if (!raw) {
          staleIds.push(nodeId);
          return;
        }

        try {
          const parsed = GatewayNodeInfoSchema.safeParse(JSON.parse(raw) as unknown);
          if (!parsed.success || parsed.data.expiresAt <= now) {
            staleIds.push(nodeId);
            return;
          }
          if (!role || parsed.data.roles.includes(role)) {
            alive.push(parsed.data);
          }
        } catch {
          staleIds.push(nodeId);
        }
      });

      if (staleIds.length > 0) {
        await this.redis.zrem(this.nodesIndexKey(), ...staleIds).catch(() => {});
      }

      return alive.sort((left, right) => left.nodeId.localeCompare(right.nodeId));
    });
  }

  async removeNode(nodeId: string): Promise<void> {
    await this.measure(async () => {
      await this.redis
        .multi()
        .del(this.nodeKey(nodeId))
        .zrem(this.nodesIndexKey(), nodeId)
        .exec();
    });
  }

  async setConnectionRoute(route: GatewayConnectionRoute, ttlMs: number): Promise<void> {
    const effectiveTtl = Math.max(1, ttlMs);
    await this.measure(async () => {
      await this.redis.set(this.connKey(route.connId), JSON.stringify(route), 'PX', effectiveTtl);
    });
  }

  async setConnectionRouteIfAbsent(
    route: GatewayConnectionRoute,
    ttlMs: number
  ): Promise<boolean> {
    const effectiveTtl = Math.max(1, ttlMs);
    return this.measure(async () => {
      const result = await this.redis.set(
        this.connKey(route.connId),
        JSON.stringify(route),
        'PX',
        effectiveTtl,
        'NX'
      );
      return result === 'OK';
    });
  }

  async getConnectionRoute(connId: string): Promise<GatewayConnectionRoute | null> {
    return this.measure(async () => {
      const raw = await this.redis.get(this.connKey(connId));
      if (!raw) {
        return null;
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(raw) as unknown;
      } catch {
        await this.redis.del(this.connKey(connId)).catch(() => {});
        return null;
      }

      // 信任 Redis PX TTL 淘汰过期路由，禁止用本机时钟对比他节点 expiresAt 误删活跃路由。
      const parsed = GatewayConnectionRouteSchema.safeParse(parsedJson);
      if (!parsed.success) {
        await this.redis.del(this.connKey(connId)).catch(() => {});
        return null;
      }

      return parsed.data;
    });
  }

  async renewConnectionRoute(
    connId: string,
    nodeId: string,
    ttlMs: number,
    now = Date.now()
  ): Promise<boolean> {
    const effectiveTtl = Math.max(1, ttlMs);
    const expiresAt = now + effectiveTtl;

    return this.measure(async () => {
      const result = (await this.redis.eval(
        RENEW_CONN_ROUTE_SCRIPT,
        1,
        this.connKey(connId),
        nodeId,
        String(now),
        String(expiresAt),
        String(effectiveTtl)
      )) as number;

      return result === 1;
    });
  }

  async deleteConnectionRoute(connId: string, expectedNodeId?: string): Promise<boolean> {
    return this.measure(async () => {
      if (!expectedNodeId) {
        const deleted = await this.redis.del(this.connKey(connId));
        return deleted > 0;
      }

      const result = (await this.redis.eval(
        DELETE_CONN_ROUTE_IF_OWNER_SCRIPT,
        1,
        this.connKey(connId),
        expectedNodeId
      )) as number;

      return result === 1;
    });
  }

  async acquireLease(resourceKey: string, ownerNodeId: string, ttlMs: number): Promise<boolean> {
    const effectiveTtl = Math.max(1, ttlMs);
    return this.measure(async () => {
      const result = await this.redis.set(
        this.leaseKey(resourceKey),
        ownerNodeId,
        'PX',
        effectiveTtl,
        'NX'
      );
      return result === 'OK';
    });
  }

  async renewLease(resourceKey: string, ownerNodeId: string, ttlMs: number): Promise<boolean> {
    const effectiveTtl = Math.max(1, ttlMs);
    return this.measure(async () => {
      const result = (await this.redis.eval(
        RENEW_LEASE_SCRIPT,
        1,
        this.leaseKey(resourceKey),
        ownerNodeId,
        String(effectiveTtl)
      )) as number;

      return result === 1;
    });
  }

  async releaseLease(resourceKey: string, ownerNodeId: string): Promise<boolean> {
    return this.measure(async () => {
      const result = (await this.redis.eval(
        RELEASE_LEASE_SCRIPT,
        1,
        this.leaseKey(resourceKey),
        ownerNodeId
      )) as number;

      return result === 1;
    });
  }

  async getLeaseOwner(resourceKey: string): Promise<string | null> {
    return this.measure(async () => {
      return this.redis.get(this.leaseKey(resourceKey));
    });
  }

  async publishBroadcast(channel: string, message: string): Promise<void> {
    await this.measure(async () => {
      await this.redis.publish(this.broadcastChannel(channel), message);
    });
  }

  async subscribeBroadcast(
    channel: string,
    handler: (message: string) => void
  ): Promise<() => Promise<void>> {
    const fullChannel = this.broadcastChannel(channel);
    let handlers = this.channelHandlers.get(fullChannel);
    const shouldSubscribe = !handlers;
    if (!handlers) {
      handlers = new Set();
      this.channelHandlers.set(fullChannel, handlers);
    }
    handlers.add(handler);

    const rollbackHandler = () => {
      const current = this.channelHandlers.get(fullChannel);
      if (!current) {
        return;
      }
      current.delete(handler);
      if (current.size === 0) {
        this.channelHandlers.delete(fullChannel);
      }
    };

    if (shouldSubscribe) {
      const sub = this.ensureSubscriber();
      const subscribePromise = (async () => {
        await sub.subscribe(fullChannel);
      })();
      this.pendingSubscribes.set(fullChannel, subscribePromise);
      try {
        await subscribePromise;
      } catch (error) {
        rollbackHandler();
        throw error;
      } finally {
        if (this.pendingSubscribes.get(fullChannel) === subscribePromise) {
          this.pendingSubscribes.delete(fullChannel);
        }
      }
    } else {
      const pending = this.pendingSubscribes.get(fullChannel);
      if (pending) {
        try {
          await pending;
        } catch (error) {
          rollbackHandler();
          throw error;
        }
      }
    }

    return async () => {
      const current = this.channelHandlers.get(fullChannel);
      if (!current) {
        return;
      }
      current.delete(handler);
      if (current.size === 0) {
        this.channelHandlers.delete(fullChannel);
        if (this.subscriber) {
          await this.subscriber.unsubscribe(fullChannel).catch(() => {});
        }
      }
    };
  }

  async close(): Promise<void> {
    this.channelHandlers.clear();
    this.pendingSubscribes.clear();
    if (this.subscriber) {
      const sub = this.subscriber;
      this.subscriber = null;
      await sub.quit().catch(() => {});
    }
  }

  private ensureSubscriber(): Redis {
    if (this.subscriber) {
      return this.subscriber;
    }

    // 每 Pod 最多创建 1 条专用 Pub/Sub 订阅连接，供所有广播频道共享。
    const sub = this.redis.duplicate();
    // 必须显式挂载 error 监听，避免 Redis 断连时 ioredis EventEmitter 抛出未捕获异常导致进程崩溃。
    sub.on('error', (error: unknown) => {
      this.options.onError?.(normalizeError(error));
    });
    sub.on('message', (channel: string, message: string) => {
      const handlers = this.channelHandlers.get(channel);
      if (!handlers) {
        return;
      }
      for (const handler of [...handlers]) {
        try {
          handler(message);
        } catch (error) {
          this.options.onError?.(normalizeError(error));
        }
      }
    });
    this.subscriber = sub;
    return sub;
  }

  private nodesIndexKey(): string {
    return `${this.prefix}nodes`;
  }

  private nodeKey(nodeId: string): string {
    return `${this.prefix}node:${nodeId}`;
  }

  private connKey(connId: string): string {
    return `${this.prefix}conn:${connId}`;
  }

  private leaseKey(resourceKey: string): string {
    return `${this.prefix}lease:${resourceKey}`;
  }

  private broadcastChannel(channel: string): string {
    return `${this.prefix}ctrl:${channel}`;
  }

  private async measure<T>(fn: () => Promise<T>): Promise<T> {
    const startedAt = Date.now();
    try {
      return await fn();
    } finally {
      this.options.onRoundTrip?.(Date.now() - startedAt);
    }
  }
}

const RENEW_CONN_ROUTE_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then
  return 0
end
local ok, obj = pcall(cjson.decode, raw)
if not ok or type(obj) ~= 'table' or obj['nodeId'] ~= ARGV[1] then
  return 0
end
obj['lastSeenAt'] = tonumber(ARGV[2])
obj['expiresAt'] = tonumber(ARGV[3])
redis.call('SET', KEYS[1], cjson.encode(obj), 'PX', tonumber(ARGV[4]))
return 1
`;

const DELETE_CONN_ROUTE_IF_OWNER_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then
  return 0
end
local ok, obj = pcall(cjson.decode, raw)
if not ok or type(obj) ~= 'table' or obj['nodeId'] ~= ARGV[1] then
  return 0
end
redis.call('DEL', KEYS[1])
return 1
`;

const RENEW_LEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]))
end
return 0
`;

const RELEASE_LEASE_SCRIPT = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;
