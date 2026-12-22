import type Redis from 'ioredis';

import type {
  PluginDebugActiveConnection,
  PluginDebugConnectionPort
} from '@domain/ports/plugin/plugin-debug-connection.port';
import type { DebugPluginMetadataBundle } from '@domain/value-objects/connection-gateway-debug.vo';

const KEY_PREFIX = 'plugin-debug:conn';
const DEFAULT_ACTIVE_TTL_MS = 24 * 60 * 60_000;

type PendingRecord = {
  connId: string;
  tmbId: string;
  source: string;
  expiresAt: number;
};

/**
 * 内存版插件远程调试连接状态存储（用于单元测试与本地开发）。
 */
export class InMemoryPluginDebugConnectionStore implements PluginDebugConnectionPort {
  private readonly pending = new Map<string, PendingRecord>();
  private readonly activeBySource = new Map<string, PluginDebugActiveConnection>();
  private readonly sourceByConnId = new Map<string, string>();

  async registerPending(input: {
    connId: string;
    tmbId: string;
    source: string;
    ttlMs: number;
    now?: number;
  }): Promise<void> {
    const now = input.now ?? Date.now();
    this.pending.set(input.connId, {
      connId: input.connId,
      tmbId: input.tmbId,
      source: input.source,
      expiresAt: now + Math.max(1, input.ttlMs)
    });
  }

  async activate(input: {
    connId: string;
    now?: number;
  }): Promise<{ active: PluginDebugActiveConnection; previousConnId?: string } | null> {
    const now = input.now ?? Date.now();
    const record = this.pending.get(input.connId);
    if (!record || record.expiresAt <= now) {
      this.pending.delete(input.connId);
      return null;
    }

    this.pending.delete(input.connId);
    const previous = this.activeBySource.get(record.source);
    const previousConnId =
      previous && previous.connId !== input.connId ? previous.connId : undefined;

    if (previousConnId) {
      this.sourceByConnId.delete(previousConnId);
    }

    const active: PluginDebugActiveConnection = {
      connId: input.connId,
      tmbId: record.tmbId,
      source: record.source,
      connectedAt: now,
      updatedAt: now
    };
    this.activeBySource.set(record.source, active);
    this.sourceByConnId.set(input.connId, record.source);

    return { active, previousConnId };
  }

  async updateMetadata(input: {
    connId: string;
    metadata: DebugPluginMetadataBundle;
    now?: number;
  }): Promise<boolean> {
    const source = this.sourceByConnId.get(input.connId);
    if (!source) {
      return false;
    }

    const active = this.activeBySource.get(source);
    if (!active || active.connId !== input.connId) {
      return false;
    }

    this.activeBySource.set(source, {
      ...active,
      metadata: input.metadata,
      updatedAt: input.now ?? Date.now()
    });
    return true;
  }

  async getActiveBySource(source: string): Promise<PluginDebugActiveConnection | null> {
    return this.activeBySource.get(source) ?? null;
  }

  async deactivate(input: { connId: string }): Promise<boolean> {
    const source = this.sourceByConnId.get(input.connId);
    this.sourceByConnId.delete(input.connId);
    if (!source) {
      return false;
    }

    const active = this.activeBySource.get(source);
    // CAS 保护：防止旧连接晚到的断连事件误删重连后的新连接。
    if (!active || active.connId !== input.connId) {
      return false;
    }

    this.activeBySource.delete(source);
    return true;
  }

  async clearBySource(source: string): Promise<{ previousConnId?: string }> {
    const active = this.activeBySource.get(source);
    if (!active) {
      return {};
    }

    this.activeBySource.delete(source);
    this.sourceByConnId.delete(active.connId);
    return { previousConnId: active.connId };
  }
}

/**
 * 基于 Redis 的插件远程调试连接状态存储（归属 plugin-server 业务控制面）。
 */
export class RedisPluginDebugConnectionStore implements PluginDebugConnectionPort {
  constructor(
    private readonly redis: Redis,
    private readonly activeTtlMs = DEFAULT_ACTIVE_TTL_MS
  ) {}

  async registerPending(input: {
    connId: string;
    tmbId: string;
    source: string;
    ttlMs: number;
    now?: number;
  }): Promise<void> {
    const now = input.now ?? Date.now();
    const ttlMs = Math.max(1, input.ttlMs);
    const record: PendingRecord = {
      connId: input.connId,
      tmbId: input.tmbId,
      source: input.source,
      expiresAt: now + ttlMs
    };
    await this.redis.set(this.pendingKey(input.connId), JSON.stringify(record), 'PX', ttlMs);
  }

  async activate(input: {
    connId: string;
    now?: number;
  }): Promise<{ active: PluginDebugActiveConnection; previousConnId?: string } | null> {
    const now = input.now ?? Date.now();
    const rawPending = await this.redis.get(this.pendingKey(input.connId));
    if (!rawPending) {
      return null;
    }

    const record = JSON.parse(rawPending) as PendingRecord;
    await this.redis.del(this.pendingKey(input.connId));
    if (record.expiresAt <= now) {
      return null;
    }

    const previous = await this.getActiveBySource(record.source);
    const previousConnId =
      previous && previous.connId !== input.connId ? previous.connId : undefined;

    const active: PluginDebugActiveConnection = {
      connId: input.connId,
      tmbId: record.tmbId,
      source: record.source,
      connectedAt: now,
      updatedAt: now
    };

    const multi = this.redis
      .multi()
      .set(this.activeKey(record.source), JSON.stringify(active), 'PX', this.activeTtlMs)
      .set(this.sourceByConnKey(input.connId), record.source, 'PX', this.activeTtlMs);
    if (previousConnId) {
      multi.del(this.sourceByConnKey(previousConnId));
    }
    await multi.exec();

    return { active, previousConnId };
  }

  async updateMetadata(input: {
    connId: string;
    metadata: DebugPluginMetadataBundle;
    now?: number;
  }): Promise<boolean> {
    const source = await this.redis.get(this.sourceByConnKey(input.connId));
    if (!source) {
      return false;
    }

    const active = await this.getActiveBySource(source);
    if (!active || active.connId !== input.connId) {
      return false;
    }

    const updated: PluginDebugActiveConnection = {
      ...active,
      metadata: input.metadata,
      updatedAt: input.now ?? Date.now()
    };
    await this.redis
      .multi()
      .set(this.activeKey(source), JSON.stringify(updated), 'PX', this.activeTtlMs)
      .pexpire(this.sourceByConnKey(input.connId), this.activeTtlMs)
      .exec();

    return true;
  }

  async getActiveBySource(source: string): Promise<PluginDebugActiveConnection | null> {
    const raw = await this.redis.get(this.activeKey(source));
    if (!raw) {
      return null;
    }

    try {
      return JSON.parse(raw) as PluginDebugActiveConnection;
    } catch {
      return null;
    }
  }

  async deactivate(input: { connId: string }): Promise<boolean> {
    const source = await this.redis.get(this.sourceByConnKey(input.connId));
    await this.redis.del(this.sourceByConnKey(input.connId));
    if (!source) {
      return false;
    }

    const active = await this.getActiveBySource(source);
    // CAS 保护：仅当活跃记录仍属于该 connId 时才清理。
    if (!active || active.connId !== input.connId) {
      return false;
    }

    await this.redis.del(this.activeKey(source));
    return true;
  }

  async clearBySource(source: string): Promise<{ previousConnId?: string }> {
    const active = await this.getActiveBySource(source);
    if (!active) {
      return {};
    }

    await this.redis
      .multi()
      .del(this.activeKey(source))
      .del(this.sourceByConnKey(active.connId))
      .exec();

    return { previousConnId: active.connId };
  }

  private pendingKey(connId: string): string {
    return `${KEY_PREFIX}:pending:${connId}`;
  }

  private activeKey(source: string): string {
    return `${KEY_PREFIX}:active-by-source:${source}`;
  }

  private sourceByConnKey(connId: string): string {
    return `${KEY_PREFIX}:source-by-conn:${connId}`;
  }
}
