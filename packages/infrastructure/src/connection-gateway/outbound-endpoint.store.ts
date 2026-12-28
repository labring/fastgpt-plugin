import {
  OutboundEndpointIdSchema,
  type OutboundEndpointRecord,
  OutboundEndpointRecordSchema,
  type OutboundEndpointUpsertRequest,
  OutboundEndpointUpsertRequestSchema
} from '@fastgpt-plugin/connection-gateway-protocol';
import type Redis from 'ioredis';

export interface OutboundEndpointStorePort {
  upsert(
    endpointId: string,
    input: OutboundEndpointUpsertRequest,
    now?: number
  ): Promise<OutboundEndpointRecord>;
  remove(endpointId: string): Promise<boolean>;
  get(endpointId: string): Promise<OutboundEndpointRecord | null>;
  list(): Promise<OutboundEndpointRecord[]>;
}

export class InMemoryOutboundEndpointStore implements OutboundEndpointStorePort {
  private readonly records = new Map<string, OutboundEndpointRecord>();
  // 保留单调递增版本水位，避免删除后迅速重建导致 version 重置为 1 跳过热更新。
  private readonly lastVersionByEndpoint = new Map<string, number>();

  async upsert(
    endpointId: string,
    input: OutboundEndpointUpsertRequest,
    now = Date.now()
  ): Promise<OutboundEndpointRecord> {
    const validEndpointId = OutboundEndpointIdSchema.parse(endpointId);
    const parsed = OutboundEndpointUpsertRequestSchema.parse(input);
    const existing = this.records.get(validEndpointId);
    const prevVersion = Math.max(
      existing?.version ?? 0,
      this.lastVersionByEndpoint.get(validEndpointId) ?? 0
    );
    const nextVersion = prevVersion + 1;
    this.lastVersionByEndpoint.set(validEndpointId, nextVersion);
    const record: OutboundEndpointRecord = {
      endpointId: validEndpointId,
      namespace: parsed.namespace,
      driver: parsed.driver,
      version: nextVersion,
      enabled: parsed.enabled,
      config: parsed.config,
      ...(parsed.meta ? { meta: parsed.meta } : {}),
      updatedAt: now
    };
    this.records.set(validEndpointId, record);
    return record;
  }

  async remove(endpointId: string): Promise<boolean> {
    return this.records.delete(endpointId);
  }

  async get(endpointId: string): Promise<OutboundEndpointRecord | null> {
    return this.records.get(endpointId) ?? null;
  }

  async list(): Promise<OutboundEndpointRecord[]> {
    return [...this.records.values()].sort((a, b) => a.endpointId.localeCompare(b.endpointId));
  }
}

export class RedisOutboundEndpointStore implements OutboundEndpointStorePort {
  private readonly hashKey: string;
  private readonly versionHashKey: string;

  constructor(
    private readonly redis: Redis,
    prefix = 'gw:'
  ) {
    const normalized = prefix.endsWith(':') ? prefix : `${prefix}:`;
    this.hashKey = `${normalized}outbound:endpoints`;
    this.versionHashKey = `${normalized}outbound:endpoint-versions`;
  }

  async upsert(
    endpointId: string,
    input: OutboundEndpointUpsertRequest,
    now = Date.now()
  ): Promise<OutboundEndpointRecord> {
    const validEndpointId = OutboundEndpointIdSchema.parse(endpointId);
    const parsed = OutboundEndpointUpsertRequestSchema.parse(input);
    // 原子单调递增 version（跨删除重建持续递增）并持久化记录，避免并发 PUT 或删后重建漏触发热重建。
    const nextVersion = Number(
      await this.redis.eval(
        UPSERT_ENDPOINT_SCRIPT,
        2,
        this.hashKey,
        this.versionHashKey,
        validEndpointId,
        parsed.namespace,
        parsed.driver,
        parsed.enabled ? '1' : '0',
        JSON.stringify(parsed.config),
        parsed.meta ? JSON.stringify(parsed.meta) : '',
        String(now)
      )
    );

    return {
      endpointId: validEndpointId,
      namespace: parsed.namespace,
      driver: parsed.driver,
      version: nextVersion,
      enabled: parsed.enabled,
      config: parsed.config,
      ...(parsed.meta ? { meta: parsed.meta } : {}),
      updatedAt: now
    };
  }

  async remove(endpointId: string): Promise<boolean> {
    const deleted = await this.redis.hdel(this.hashKey, endpointId);
    return deleted > 0;
  }

  async get(endpointId: string): Promise<OutboundEndpointRecord | null> {
    const raw = await this.redis.hget(this.hashKey, endpointId);
    if (!raw) {
      return null;
    }

    try {
      return OutboundEndpointRecordSchema.parse(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  async list(): Promise<OutboundEndpointRecord[]> {
    const all = await this.redis.hgetall(this.hashKey);
    const records: OutboundEndpointRecord[] = [];
    for (const raw of Object.values(all)) {
      try {
        records.push(OutboundEndpointRecordSchema.parse(JSON.parse(raw)));
      } catch {
        // Ignore corrupted entries rather than blocking all other endpoints.
      }
    }
    return records.sort((a, b) => a.endpointId.localeCompare(b.endpointId));
  }
}

const UPSERT_ENDPOINT_SCRIPT = `
local existingRaw = redis.call('HGET', KEYS[1], ARGV[1])
local prevVersion = tonumber(redis.call('HGET', KEYS[2], ARGV[1])) or 0
if existingRaw then
  local ok, obj = pcall(cjson.decode, existingRaw)
  if ok and type(obj) == 'table' and type(obj['version']) == 'number' and obj['version'] > prevVersion then
    prevVersion = obj['version']
  end
end
local nextVersion = prevVersion + 1
redis.call('HSET', KEYS[2], ARGV[1], tostring(nextVersion))
local enabledLiteral = ARGV[4] == '1' and 'true' or 'false'
local metaFragment = ''
if ARGV[6] ~= '' then
  metaFragment = ',"meta":' .. ARGV[6]
end
-- 直接拼接已由 JS 序列化的 config/meta JSON，避免 Lua cjson 将空数组 [] 转为 {}。
local payload = '{"endpointId":' .. cjson.encode(ARGV[1])
  .. ',"namespace":' .. cjson.encode(ARGV[2])
  .. ',"driver":' .. cjson.encode(ARGV[3])
  .. ',"version":' .. tostring(nextVersion)
  .. ',"enabled":' .. enabledLiteral
  .. ',"config":' .. ARGV[5]
  .. metaFragment
  .. ',"updatedAt":' .. tostring(tonumber(ARGV[7])) .. '}'
redis.call('HSET', KEYS[1], ARGV[1], payload)
return nextVersion
`;
