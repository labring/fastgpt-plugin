import z from 'zod';

import { PluginTypeEnum } from '../entities/plugin.entity';
import { PluginInvokeEventnameSchema } from '../ports/plugin/plugin-runtime-manager.port';

import { I18nStringSchema } from './i18n-string.vo';
import { SystemVarSchema } from './system-var.vo';

export const CONNECTION_GATEWAY_PLUGIN_DEBUG_NAMESPACE = 'plugin-debug';

const DebugTextSchema = z.union([z.string(), I18nStringSchema]);

export const DebugToolMetadataSchema = z.object({
  id: z.string().min(1),
  name: DebugTextSchema,
  description: DebugTextSchema,
  toolDescription: z.unknown().optional(),
  inputSchema: z.record(z.string(), z.unknown()),
  outputSchema: z.record(z.string(), z.unknown())
});
export type DebugToolMetadata = z.infer<typeof DebugToolMetadataSchema>;

export const DebugPluginMetadataSchema = z.object({
  source: z.string().min(1).optional(),
  pluginId: z.string().min(1),
  version: z.string().min(1),
  type: z.nativeEnum(PluginTypeEnum),
  name: DebugTextSchema,
  description: DebugTextSchema,
  toolDescription: z.unknown().optional(),
  author: z.string().optional(),
  tags: z.array(z.string()).optional(),
  permissions: z.array(z.string()).optional(),
  secretSchema: z.record(z.string(), z.unknown()).optional(),
  inputSchema: z.record(z.string(), z.unknown()).optional(),
  supportedEvents: z.array(z.string()).optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
  isToolSet: z.boolean(),
  tools: z.array(DebugToolMetadataSchema)
});
export type DebugPluginMetadata = z.infer<typeof DebugPluginMetadataSchema>;

export const DebugPluginMetadataBundleSchema = z.object({
  targets: z.array(DebugPluginMetadataSchema)
});
export type DebugPluginMetadataBundle = z.infer<typeof DebugPluginMetadataBundleSchema>;

export const PluginDebugMetadataFrameSchema = z.object({
  kind: z.literal('plugin-debug.metadata'),
  targets: z.array(DebugPluginMetadataSchema)
});
export type PluginDebugMetadataFrame = z.infer<typeof PluginDebugMetadataFrameSchema>;

export const ConnectionGatewayPluginDebugRequestPayloadSchema = z.object({
  kind: z.literal('plugin-debug.run'),
  eventName: PluginInvokeEventnameSchema,
  payload: z.object({
    pluginId: z.string().min(1).optional(),
    input: z.record(z.string(), z.unknown()).optional(),
    remoteDatasetId: z.string().optional(),
    secrets: z.record(z.string(), z.unknown()).optional(),
    systemVar: SystemVarSchema,
    source: z.string().optional(),
    childId: z.string().optional()
  })
});
export type ConnectionGatewayPluginDebugRequestPayload = z.infer<
  typeof ConnectionGatewayPluginDebugRequestPayloadSchema
>;
