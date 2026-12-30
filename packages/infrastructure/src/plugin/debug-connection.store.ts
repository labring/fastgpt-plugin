import type Redis from 'ioredis';
import { z } from 'zod';

import type {
  PluginDebugActiveConnection,
  PluginDebugConnectionPort,
  PluginDebugPendingConnection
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
  keyId: z.string().min(1).optional(),
  expiresAt: z.number().int().positive()
});
type PendingRecord = z.infer<typeof PendingRecordSchema>;

const PluginDebugActiveConnectionSchema = z.object({
  connId: z.string().min(1),
  tmbId: z.string().min(1),
  source: z.string().min(1),
  keyId: z.string().min(1).optional(),
  activationEventId: z.string().min(1).optional(),
  connectedAt: z.number().int().positive(),
  updatedAt: z.number().int().positive(),
  metadata: DebugPluginMetadataBundleSchema.optional()
});

/**
 * 内存版插件远程调试连接状态存储（用于单元测试与本地开发）。
 */
export class InMemoryPluginDebugConnectionStore implements PluginDebugConnectionPort {
  private readonly pending = new Map<string, PendingRecord>();
  private readonly pendingBySource = new Map<string, Set<string>>();
  private readonly activeBySource = new Map<string, PluginDebugActiveConnection>();
  private readonly sourceByConnId = new Map<string, string>();

  async registerPending(input: {
    connId: string;
    tmbId: string;
    source: string;
    keyId?: string;
    ttlMs: number;
    now?: number;
  }): Promise<void> {
    const now = input.now ?? Date.now();
    // 同一调试源新换取的 pending 令牌立即覆盖旧 pending，防止并发 exchange 晚连顶替新连接。
    this.clearPendingForSource(input.source);
    this.pending.set(input.connId, {
      connId: input.connId,
      tmbId: input.tmbId,
      source: input.source,
      ...(input.keyId ? { keyId: input.keyId } : {}),
      expiresAt: now + Math.max(1, input.ttlMs)
    });
    this.pendingBySource.set(input.source, new Set([input.connId]));
  }

  async getPending(connId: string, now = Date.now()): Promise<PluginDebugPendingConnection | null> {
    const record = this.pending.get(connId);
    if (!record) {
      return null;
    }
    if (record.expiresAt <= now) {
      this.deletePendingRecord(record);
      return null;
    }
    return { ...record };
  }

  async activate(input: {
    connId: string;
    activationEventId?: string;
    now?: number;
  }): Promise<{ active: PluginDebugActiveConnection; previousConnId?: string } | null> {
    const now = input.now ?? Date.now();
    const record = this.pending.get(input.connId);
    if (!record || record.expiresAt <= now) {
      if (record) {
        this.deletePendingRecord(record);
      }
      return null;
    }

    this.deletePendingRecord(record);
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
      ...(record.keyId ? { keyId: record.keyId } : {}),
      ...(input.activationEventId ? { activationEventId: input.activationEventId } : {}),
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

  async getActiveByConnId(connId: string): Promise<PluginDebugActiveConnection | null> {
    const source = this.sourceByConnId.get(connId);
    if (!source) {
      return null;
    }
    const active = this.activeBySource.get(source);
    return active && active.connId === connId ? active : null;
  }

  async touchActive(input: { connId: string; now?: number }): Promise<boolean> {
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
      updatedAt: input.now ?? Date.now()
    });
    return true;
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
    // 同步失效同 source 下所有未消费的 pending 令牌，防止 revoke/refresh 后旧令牌仍能上线。
    this.clearPendingForSource(source);
    const active = this.activeBySource.get(source);
    if (!active) {
      return {};
    }

    this.activeBySource.delete(source);
    this.sourceByConnId.delete(active.connId);
    return { previousConnId: active.connId };
  }

  private clearPendingForSource(source: string): void {
    const ids = this.pendingBySource.get(source);
    if (!ids) {
      return;
    }
    for (const id of ids) {
      this.pending.delete(id);
    }
    this.pendingBySource.delete(source);
  }

  private deletePendingRecord(record: PendingRecord): void {
    this.pending.delete(record.connId);
    const ids = this.pendingBySource.get(record.source);
    if (ids) {
      ids.delete(record.connId);
      if (ids.size === 0) {
        this.pendingBySource.delete(record.source);
      }
    }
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
    keyId?: string;
    ttlMs: number;
    now?: number;
  }): Promise<void> {
    const now = input.now ?? Date.now();
    const ttlMs = Math.max(1, input.ttlMs);
    const record: PendingRecord = {
      connId: input.connId,
      tmbId: input.tmbId,
      source: input.source,
      ...(input.keyId ? { keyId: input.keyId } : {}),
      expiresAt: now + ttlMs
    };
    // 原子清理同 source 的旧 pending 令牌并写入新令牌，消除并发 exchange 乱序顶替。
    // 注意：ioredis 仅对 KEYS[] 自动加 keyPrefix，不会对 ARGV[] 加前缀，Lua 内动态拼接的 DEL 前缀必须显式带上 keyPrefix。
    await this.redis.eval(
      REGISTER_PENDING_SCRIPT,
      2,
      this.pendingKey(input.connId),
      this.pendingBySourceKey(input.source),
      JSON.stringify(record),
      String(ttlMs),
      input.connId,
      this.fullPendingKeyPrefix()
    );
  }

  async getPending(connId: string, now = Date.now()): Promise<PluginDebugPendingConnection | null> {
    const raw = await this.redis.get(this.pendingKey(connId));
    if (!raw) {
      return null;
    }

    const record = parsePendingRecord(raw);
    if (!record || record.expiresAt <= now) {
      return null;
    }
    return record;
  }

  async activate(input: {
    connId: string;
    activationEventId?: string;
    now?: number;
  }): Promise<{ active: PluginDebugActiveConnection; previousConnId?: string } | null> {
    const now = input.now ?? Date.now();
    // 单次原子 Lua 完成 pending 弹出、过期校验、SREM、替换 active-by-source 及清理旧 source-by-conn，
    // 消除 pending 删除到 active 写入窗口期内 clearBySource 漏删导致的已吊销连接激活竞态。
    const rawResult = (await this.redis.eval(
      ACTIVATE_FROM_PENDING_SCRIPT,
      2,
      this.pendingKey(input.connId),
      this.sourceByConnKey(input.connId),
      input.connId,
      String(now),
      String(this.activeTtlMs),
      this.fullPendingBySourceKeyPrefix(),
      this.fullActiveKeyPrefix(),
      this.fullSourceByConnKeyPrefix(),
      input.activationEventId ?? ''
    )) as [string, string] | null;

    if (!Array.isArray(rawResult) || typeof rawResult[0] !== 'string') {
      return null;
    }

    const active = parseActiveConnection(rawResult[0]);
    if (!active) {
      return null;
    }

    const previousConnId =
      typeof rawResult[1] === 'string' && rawResult[1].length > 0 ? rawResult[1] : undefined;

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

  async getActiveByConnId(connId: string): Promise<PluginDebugActiveConnection | null> {
    const source = await this.redis.get(this.sourceByConnKey(connId));
    if (!source) {
      return null;
    }
    const active = await this.getActiveBySource(source);
    return active && active.connId === connId ? active : null;
  }

  async touchActive(input: { connId: string; now?: number }): Promise<boolean> {
    const source = await this.redis.get(this.sourceByConnKey(input.connId));
    if (!source) {
      return false;
    }

    // 原子 CAS 续期：仅当 active-by-source 仍指向本 connId 时才刷新双方 TTL，防止长会话静默过期。
    const touched = (await this.redis.eval(
      TOUCH_ACTIVE_CAS_SCRIPT,
      2,
      this.activeKey(source),
      this.sourceByConnKey(input.connId),
      input.connId,
      String(this.activeTtlMs)
    )) as number;

    return touched === 1;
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
      2,
      this.activeKey(source),
      this.pendingBySourceKey(source),
      this.fullPendingKeyPrefix(),
      this.fullSourceByConnKeyPrefix()
    )) as string | null;

    if (typeof rawPreviousConnId !== 'string' || rawPreviousConnId.length === 0) {
      return {};
    }

    return { previousConnId: rawPreviousConnId };
  }

  private pendingKeyPrefix(): string {
    return `${KEY_PREFIX}:pending:`;
  }

  private redisKeyPrefix(): string {
    return this.redis.options?.keyPrefix ?? '';
  }

  /**
   * 供 Lua ARGV 拼接完整 Redis 键名使用（ioredis 仅对 KEYS[] 自动应用 keyPrefix）。
   */
  private fullPendingKeyPrefix(): string {
    return `${this.redisKeyPrefix()}${this.pendingKeyPrefix()}`;
  }

  private fullPendingBySourceKeyPrefix(): string {
    return `${this.redisKeyPrefix()}${KEY_PREFIX}:pending-by-source:`;
  }

  private fullActiveKeyPrefix(): string {
    return `${this.redisKeyPrefix()}${KEY_PREFIX}:active-by-source:`;
  }

  private fullSourceByConnKeyPrefix(): string {
    return `${this.redisKeyPrefix()}${KEY_PREFIX}:source-by-conn:`;
  }

  private pendingKey(connId: string): string {
    return `${this.pendingKeyPrefix()}${connId}`;
  }

  private pendingBySourceKey(source: string): string {
    return `${KEY_PREFIX}:pending-by-source:${source}`;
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

const REGISTER_PENDING_SCRIPT = `
local oldIds = redis.call('SMEMBERS', KEYS[2])
for _, oldId in ipairs(oldIds) do
  if oldId ~= ARGV[3] then
    redis.call('DEL', ARGV[4] .. oldId)
  end
end
redis.call('DEL', KEYS[2])
local ttl = tonumber(ARGV[2])
redis.call('SET', KEYS[1], ARGV[1], 'PX', ttl)
redis.call('SADD', KEYS[2], ARGV[3])
redis.call('PEXPIRE', KEYS[2], ttl)
return 1
`;

const ACTIVATE_FROM_PENDING_SCRIPT = `
local rawPending = redis.call('GET', KEYS[1])
if not rawPending then
  return nil
end
redis.call('DEL', KEYS[1])
local ok, pending = pcall(cjson.decode, rawPending)
if not ok or type(pending) ~= 'table'
  or type(pending['tmbId']) ~= 'string'
  or type(pending['source']) ~= 'string'
  or type(pending['expiresAt']) ~= 'number' then
  return nil
end
local now = tonumber(ARGV[2])
local pendingBySourceKey = ARGV[4] .. pending['source']
redis.call('SREM', pendingBySourceKey, ARGV[1])
if pending['expiresAt'] <= now then
  return nil
end
local activeKey = ARGV[5] .. pending['source']
local prevRaw = redis.call('GET', activeKey)
local prevConnId = ''
if prevRaw then
  local prevOk, prevObj = pcall(cjson.decode, prevRaw)
  if prevOk and type(prevObj) == 'table' and type(prevObj['connId']) == 'string' and prevObj['connId'] ~= ARGV[1] then
    prevConnId = prevObj['connId']
    redis.call('DEL', ARGV[6] .. prevConnId)
  end
end
local activeJson = '{"connId":' .. cjson.encode(ARGV[1])
  .. ',"tmbId":' .. cjson.encode(pending['tmbId'])
  .. ',"source":' .. cjson.encode(pending['source'])
if type(pending['keyId']) == 'string' and #pending['keyId'] > 0 then
  activeJson = activeJson .. ',"keyId":' .. cjson.encode(pending['keyId'])
end
if type(ARGV[7]) == 'string' and #ARGV[7] > 0 then
  activeJson = activeJson .. ',"activationEventId":' .. cjson.encode(ARGV[7])
end
activeJson = activeJson
  .. ',"connectedAt":' .. tostring(now)
  .. ',"updatedAt":' .. tostring(now) .. '}'
local ttl = tonumber(ARGV[3])
redis.call('SET', activeKey, activeJson, 'PX', ttl)
redis.call('SET', KEYS[2], pending['source'], 'PX', ttl)
return { activeJson, prevConnId }
`;

const TOUCH_ACTIVE_CAS_SCRIPT = `
local raw = redis.call('GET', KEYS[1])
if not raw then
  return 0
end
local ok, obj = pcall(cjson.decode, raw)
if not ok or type(obj) ~= 'table' or obj['connId'] ~= ARGV[1] then
  return 0
end
local ttl = tonumber(ARGV[2])
redis.call('PEXPIRE', KEYS[1], ttl)
redis.call('PEXPIRE', KEYS[2], ttl)
return 1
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
if type(obj['keyId']) == 'string' and #obj['keyId'] > 0 then
  nextJson = nextJson .. ',"keyId":' .. cjson.encode(obj['keyId'])
end
if type(obj['activationEventId']) == 'string' and #obj['activationEventId'] > 0 then
  nextJson = nextJson .. ',"activationEventId":' .. cjson.encode(obj['activationEventId'])
end
nextJson = nextJson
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
local oldIds = redis.call('SMEMBERS', KEYS[2])
for _, oldId in ipairs(oldIds) do
  redis.call('DEL', ARGV[1] .. oldId)
end
redis.call('DEL', KEYS[2])
local raw = redis.call('GET', KEYS[1])
if not raw then
  return nil
end
redis.call('DEL', KEYS[1])
local ok, obj = pcall(cjson.decode, raw)
if ok and type(obj) == 'table' and type(obj['connId']) == 'string' then
  redis.call('DEL', ARGV[2] .. obj['connId'])
  return obj['connId']
end
return nil
`;
