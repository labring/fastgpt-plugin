import { z } from 'zod';

import { GatewayNamespaceSchema } from './protocol';

export const OutboundEndpointIdSchema = z.string().min(1).max(128);
export type OutboundEndpointId = z.infer<typeof OutboundEndpointIdSchema>;

export const OutboundDriverNameSchema = z.string().min(1).max(64);
export type OutboundDriverName = z.infer<typeof OutboundDriverNameSchema>;

export const OutboundEndpointUpsertRequestSchema = z.object({
  namespace: GatewayNamespaceSchema,
  driver: OutboundDriverNameSchema,
  enabled: z.boolean().default(true),
  config: z.record(z.string(), z.unknown()),
  meta: z.record(z.string(), z.string()).optional()
});
export type OutboundEndpointUpsertRequest = z.infer<typeof OutboundEndpointUpsertRequestSchema>;

export const OutboundEndpointRecordSchema = z.object({
  endpointId: OutboundEndpointIdSchema,
  namespace: GatewayNamespaceSchema,
  driver: OutboundDriverNameSchema,
  version: z.number().int().positive(),
  enabled: z.boolean(),
  config: z.record(z.string(), z.unknown()),
  meta: z.record(z.string(), z.string()).optional(),
  updatedAt: z.number().int().positive()
});
export type OutboundEndpointRecord = z.infer<typeof OutboundEndpointRecordSchema>;

export const OutboundEndpointStateSchema = z.enum([
  'disabled',
  'pending',
  'connecting',
  'connected',
  'reconnecting',
  'error'
]);
export type OutboundEndpointState = z.infer<typeof OutboundEndpointStateSchema>;

export const OutboundEndpointStatusSchema = z.object({
  endpointId: OutboundEndpointIdSchema,
  namespace: GatewayNamespaceSchema,
  driver: OutboundDriverNameSchema,
  version: z.number().int().positive(),
  enabled: z.boolean(),
  ownerNodeId: z.string().min(1).nullable(),
  state: OutboundEndpointStateSchema,
  lastConnectedAt: z.number().int().positive().nullable().optional(),
  lastError: z.string().nullable().optional(),
  updatedAt: z.number().int().positive()
});
export type OutboundEndpointStatus = z.infer<typeof OutboundEndpointStatusSchema>;
