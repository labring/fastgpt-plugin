import type { DebugPluginMetadataBundle } from '@domain/value-objects/connection-gateway-debug.vo';

export type PluginDebugActiveConnection = {
  connId: string;
  tmbId: string;
  source: string;
  keyId?: string;
  activationEventId?: string;
  connectedAt: number;
  updatedAt: number;
  metadata?: DebugPluginMetadataBundle;
};

export type PluginDebugPendingConnection = {
  connId: string;
  tmbId: string;
  source: string;
  keyId?: string;
  expiresAt: number;
};

export interface PluginDebugConnectionPort {
  registerPending(input: {
    connId: string;
    tmbId: string;
    source: string;
    keyId?: string;
    ttlMs: number;
    now?: number;
  }): Promise<void>;

  getPending(connId: string, now?: number): Promise<PluginDebugPendingConnection | null>;

  activate(input: {
    connId: string;
    activationEventId?: string;
    now?: number;
  }): Promise<{ active: PluginDebugActiveConnection; previousConnId?: string } | null>;

  updateMetadata(input: {
    connId: string;
    metadata: DebugPluginMetadataBundle;
    now?: number;
  }): Promise<boolean>;

  getActiveBySource(source: string): Promise<PluginDebugActiveConnection | null>;

  getActiveByConnId?(connId: string): Promise<PluginDebugActiveConnection | null>;

  touchActive(input: { connId: string; now?: number }): Promise<boolean>;

  deactivate(input: { connId: string }): Promise<boolean>;

  clearBySource(source: string): Promise<{ previousConnId?: string }>;
}

export type DebugConnectionLivenessChecker = (
  connId: string,
  signal?: AbortSignal
) => Promise<{ connected: boolean } | null>;

export type ResolvedDebugConnection = {
  active: PluginDebugActiveConnection;
  ownerAlive: boolean;
};
