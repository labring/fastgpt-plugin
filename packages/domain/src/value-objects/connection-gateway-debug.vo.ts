import z from 'zod';

import { PluginInvokeEventnameSchema } from '../ports/plugin/plugin-runtime-manager.port';

import { PluginStreamMessageSchema } from './plugin-stream.vo';
import { SystemVarSchema } from './system-var.vo';

export const CONNECTION_GATEWAY_PLUGIN_DEBUG_CONSUMER_TYPE = 'plugin-debug';
export const CONNECTION_GATEWAY_PLUGIN_DEBUG_INVOKE_CAPABILITY = 'invoke';
export const CONNECTION_GATEWAY_BIND_CAPABILITY = 'gateway.bind';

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
