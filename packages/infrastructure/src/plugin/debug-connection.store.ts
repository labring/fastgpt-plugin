import type Redis from 'ioredis';
import { z } from 'zod';

import type {
  PluginDebugActiveConnection,
  PluginDebugConnectionPort
} from '@domain/ports/plugin/plugin-debug-connection.port';
import {
  type DebugPluginMetadataBundle,
  DebugPluginMetadataBundleSchema
} from '@domain/value-objects/connection-gateway-debug.vo';

const KEY_PREFIX = 'plugin-debug:conn';
const DEFAULT_ACTIVE_TTL_MS = 24 * 60 * 60_000;

const PendingRecordSchema = z.object({
  connId: z.string().min(1),
  tmbId: z.string().min(1),
  source: z.string().min(1),
  expiresAt: z.number().int().positive()
});
type PendingRecord = z.infer<typeof PendingRecordSchema>;

const PluginDebugActiveConnectionSchema = z.object({
  connId: z.string().min(1),
  tmbId: z.string().min(1),
  source: z.string().min(1),
  connectedAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
  metadata: DebugPluginMetadataBundleSchema.optional()
});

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
    // 原子弹出 pending 记录，防止同一 connId 并发重复激活。
    const rawPending = (await this.redis.eval(
      POP_PENDING_SCRIPT,
      1,
      this.pendingKey(input.connId)
    )) as string | null;
    if (!rawPending) {
      return null;
    }

    const record = parsePendingRecord(rawPending);
    if (!record || record.expiresAt <= now) {
      return null;
    }

    const active: PluginDebugActiveConnection = {
      connId: input.connId,
      tmbId: record.tmbId,
      source: record.source,
      connectedAt: now,
      updatedAt: now
    };

    // 原子替换 active-by-source 并写入 source-by-conn，返回被顶替的旧 connId。
    const rawPreviousConnId = (await this.redis.eval(
      ACTIVATE_ACTIVE_SCRIPT,
      2,
      this.activeKey(record.source),
      this.sourceByConnKey(input.connId),
      JSON.stringify(active),
      record.source,
      String(this.activeTtlMs),
      input.connId
    )) as string | null;

    const previousConnId =
      typeof rawPreviousConnId === 'string' && rawPreviousConnId.length > 0
        ? rawPreviousConnId
        : undefined;

    if (previousConnId) {
      await this.redis.del(this.sourceByConnKey(previousConnId)).catch(() => {});
    }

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

    const validatedMetadata = DebugPluginMetadataBundleSchema.parse(input.metadata);
    const updated = (await this.redis.eval(
      UPDATE_METADATA_CAS_SCRIPT,
      2,
      this.activeKey(source),
      this.sourceByConnKey(input.connId),
      input.connId,
      String(input.now ?? Date.now()),
      JSON.stringify(validatedMetadata),
      String(this.activeTtlMs)
    )) as number;

    return updated === 1;
  }

  async getActiveBySource(source: string): Promise<PluginDebugActiveConnection | null> {
    const raw = await this.redis.get(this.activeKey(source));
    if (!raw) {
      return null;
    }

    return parseActiveConnection(raw);
  }

  async deactivate(input: { connId: string }): Promise<boolean> {
    const source = await this.redis.get(this.sourceByConnKey(input.connId));
    if (!source) {
      await this.redis.del(this.sourceByConnKey(input.connId)).catch(() => {});
      return false;
    }

    // 原子 CAS 校验：仅当 active-by-source 仍指向本 connId 时才清理，防止并发覆盖新连接。
    const deleted = (await this.redis.eval(
      DEACTIVATE_CAS_SCRIPT,
      2,
      this.activeKey(source),
      this.sourceByConnKey(input.connId),
      input.connId
    )) as number;

    return deleted === 1;
  }

  async clearBySource(source: string): Promise<{ previousConnId?: string }> {
    const rawPreviousConnId = (await this.redis.eval(
      CLEAR_BY_SOURCE_SCRIPT,
      1,
      this.activeKey(source)
    )) as string | null;

    if (typeof rawPreviousConnId !== 'string' || rawPreviousConnId.length === 0) {
      return {};
    }

    await this.redis.del(this.sourceByConnKey(rawPreviousConnId)).catch(() => {});
    return { previousConnId: rawPreviousConnId };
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

function parsePendingRecord(raw: string): PendingRecord | null {
  try {
    const parsed = PendingRecordSchema.safeParse(JSON.parse(raw) as unknown);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function parseActiveConnection(raw: string): PluginDebugActiveConnection | null {
  try {
    const parsed = PluginDebugActiveConnectionSchema.safeParse(JSON.parse(raw) as unknown);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const POP_PENDING_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then
  return nil
end
redis.call('DEL', KEYS[1])
return raw
`;

const ACTIVATE_ACTIVE_SCRIPT = `
local prevRaw = redis.call('GET', KEYS[1])
local prevConnId = nil
if prevRaw then
  local ok, obj = pcall(cjson.decode, prevRaw)
  if ok and type(obj) == 'table' and type(obj['connId']) == 'string' and obj['connId'] ~= ARGV[4] then
    prevConnId = obj['connId']
  end
end
local ttl = tonumber(ARGV[3])
redis.call('SET', KEYS[1], ARGV[1], 'PX', ttl)
redis.call('SET', KEYS[2], ARGV[2], 'PX', ttl)
return prevConnId
`;

const UPDATE_METADATA_CAS_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then
  return 0
end
local ok, obj = pcall(cjson.decode, raw)
if not ok or type(obj) ~= 'table' or obj['connId'] ~= ARGV[1] then
  return 0
end
-- 直接拼接已由 JS 序列化的 metadata JSON，避免 Lua cjson 将空数组 [] 编码为 {}。
local nextJson = '{"connId":' .. cjson.encode(obj['connId'])
  .. ',"tmbId":' .. cjson.encode(obj['tmbId'])
  .. ',"source":' .. cjson.encode(obj['source'])
  .. ',"connectedAt":' .. tostring(obj['connectedAt'])
  .. ',"updatedAt":' .. tostring(tonumber(ARGV[2]))
  .. ',"metadata":' .. ARGV[3] .. '}'
local ttl = tonumber(ARGV[4])
redis.call('SET', KEYS[1], nextJson, 'PX', ttl)
redis.call('PEXPIRE', KEYS[2], ttl)
return 1
`;

const DEACTIVATE_CAS_SCRIPT = `
redis.call('DEL', KEYS[2])
local raw = redis.call('GET', KEYS[1])
if not raw then
  return 0
end
local ok, obj = pcall(cjson.decode, raw)
if not ok or type(obj) ~= 'table' or obj['connId'] ~= ARGV[1] then
  return 0
end
redis.call('DEL', KEYS[1])
return 1
`;

const CLEAR_BY_SOURCE_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then
  return nil
end
redis.call('DEL', KEYS[1])
local ok, obj = pcall(cjson.decode, raw)
if ok and type(obj) == 'table' and type(obj['connId']) == 'string' then
  return obj['connId']
end
return nil
`;
