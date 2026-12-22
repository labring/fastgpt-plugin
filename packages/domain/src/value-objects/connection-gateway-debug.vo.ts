import z from 'zod';

import { PluginTypeEnum } from '../entities/plugin.entity';
import { PluginInvokeEventnameSchema } from '../ports/plugin/plugin-runtime-manager.port';

import { I18nStringSchema } from './i18n-string.vo';
import { PluginStreamMessageSchema } from './plugin-stream.vo';
import { SystemVarSchema } from './system-var.vo';

export const CONNECTION_GATEWAY_PLUGIN_DEBUG_NAMESPACE = 'plugin-debug';
export const CONNECTION_GATEWAY_PLUGIN_DEBUG_CONSUMER_TYPE = 'plugin-debug';
export const CONNECTION_GATEWAY_PLUGIN_DEBUG_INVOKE_CAPABILITY = 'invoke';
export const CONNECTION_GATEWAY_BIND_CAPABILITY = 'gateway.bind';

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
    input: z.record(z.string(), z.unknown()),
    secrets: z.record(z.string(), z.unknown()).optional(),
    systemVar: SystemVarSchema,
    source: z.string().optional(),
    childId: z.string().optional()
  })
});
export type ConnectionGatewayPluginDebugRequestPayload = z.infer<
  typeof ConnectionGatewayPluginDebugRequestPayloadSchema
>;

export const ConnectionGatewayPluginDebugCancelPayloadSchema = z.object({
  kind: z.literal('plugin-debug.cancel'),
  reason: z.string().optional()
});
export type ConnectionGatewayPluginDebugCancelPayload = z.infer<
  typeof ConnectionGatewayPluginDebugCancelPayloadSchema
>;

export function createPluginDebugCancelPayload(
  reason?: string
): ConnectionGatewayPluginDebugCancelPayload {
  return {
    kind: 'plugin-debug.cancel',
    ...(reason ? { reason } : {})
  };
}

export const ConnectionGatewayPluginDebugResponsePayloadSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('plugin-debug.accepted')
  }),
  z.object({
    kind: z.literal('plugin-debug.error'),
    message: z.string(),
    code: z.string().optional(),
    data: z.unknown().optional()
  })
]);
export type ConnectionGatewayPluginDebugResponsePayload = z.infer<
  typeof ConnectionGatewayPluginDebugResponsePayloadSchema
>;

export const ConnectionGatewayPluginDebugStreamPayloadSchema = z.discriminatedUnion('event', [
  z.object({
    kind: z.literal('plugin-debug.stream'),
    event: z.literal('chunk'),
    data: PluginStreamMessageSchema
  }),
  z.object({
    kind: z.literal('plugin-debug.stream'),
    event: z.literal('end')
  }),
  z.object({
    kind: z.literal('plugin-debug.stream'),
    event: z.literal('error'),
    message: z.string()
  })
]);
export type ConnectionGatewayPluginDebugStreamPayload = z.infer<
  typeof ConnectionGatewayPluginDebugStreamPayloadSchema
>;
