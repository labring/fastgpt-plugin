import type { DebugPluginMetadataBundle } from '@domain/value-objects/connection-gateway-debug.vo';

export type PluginDebugActiveConnection = {
  connId: string;
  tmbId: string;
  source: string;
  connectedAt: number;
  updatedAt: number;
  metadata?: DebugPluginMetadataBundle;
};

export interface PluginDebugConnectionPort {
  registerPending(input: {
    connId: string;
    tmbId: string;
    source: string;
    ttlMs: number;
    now?: number;
  }): Promise<void>;

  activate(input: {
    connId: string;
    now?: number;
  }): Promise<{ active: PluginDebugActiveConnection; previousConnId?: string } | null>;

  updateMetadata(input: {
    connId: string;
    metadata: DebugPluginMetadataBundle;
    now?: number;
  }): Promise<boolean>;

  getActiveBySource(source: string): Promise<PluginDebugActiveConnection | null>;

  deactivate(input: { connId: string }): Promise<boolean>;

  clearBySource(source: string): Promise<{ previousConnId?: string }>;
}
