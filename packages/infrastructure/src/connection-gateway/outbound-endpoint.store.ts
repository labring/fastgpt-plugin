import {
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

  async upsert(
    endpointId: string,
    input: OutboundEndpointUpsertRequest,
    now = Date.now()
  ): Promise<OutboundEndpointRecord> {
    const parsed = OutboundEndpointUpsertRequestSchema.parse(input);
    const existing = this.records.get(endpointId);
    const record: OutboundEndpointRecord = {
      endpointId,
      namespace: parsed.namespace,
      driver: parsed.driver,
      version: (existing?.version ?? 0) + 1,
      enabled: parsed.enabled,
      config: parsed.config,
      ...(parsed.meta ? { meta: parsed.meta } : {}),
      updatedAt: now
    };
    this.records.set(endpointId, record);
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

  constructor(
    private readonly redis: Redis,
    prefix = 'gw:'
  ) {
    const normalized = prefix.endsWith(':') ? prefix : `${prefix}:`;
    this.hashKey = `${normalized}outbound:endpoints`;
  }

  async upsert(
    endpointId: string,
    input: OutboundEndpointUpsertRequest,
    now = Date.now()
  ): Promise<OutboundEndpointRecord> {
    const parsed = OutboundEndpointUpsertRequestSchema.parse(input);
    const existing = await this.get(endpointId);
    const record: OutboundEndpointRecord = {
      endpointId,
      namespace: parsed.namespace,
      driver: parsed.driver,
      version: (existing?.version ?? 0) + 1,
      enabled: parsed.enabled,
      config: parsed.config,
      ...(parsed.meta ? { meta: parsed.meta } : {}),
      updatedAt: now
    };
    await this.redis.hset(this.hashKey, endpointId, JSON.stringify(record));
    return record;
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
