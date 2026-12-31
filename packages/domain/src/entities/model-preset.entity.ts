import z from 'zod';

import { I18nStringStrictSchema } from '../value-objects/i18n-string.vo';

import { ModelItemSchema, ModelTypeSchema } from './model.entity';
import { PluginBaseSchema, PluginTypeEnum } from './plugin-base.entity';

export const ModelPresetSourceSchema = z.enum(['marketplace', 'upload']);
export type ModelPresetSourceType = z.infer<typeof ModelPresetSourceSchema>;

export const ModelPresetModelSummarySchema = z.object({
  model: z.string().min(1),
  name: z.string().min(1).optional(),
  type: ModelTypeSchema,
  maxContext: z.number().optional(),
  maxToken: z.number().optional(),
  vision: z.boolean().optional(),
  audio: z.boolean().optional(),
  video: z.boolean().optional(),
  reasoning: z.boolean().optional(),
  toolChoice: z.boolean().optional()
});
export type ModelPresetModelSummaryType = z.infer<typeof ModelPresetModelSummarySchema>;

export const ModelPresetMetaSchema = z.object({
  schemaVersion: z.number().int().positive().default(1),
  provider: z.string().min(1),
  order: z.number().int().optional(),
  modelCount: z.number().int().nonnegative(),
  models: z.array(ModelPresetModelSummarySchema)
});
export type ModelPresetMetaType = z.infer<typeof ModelPresetMetaSchema>;

export const ModelPresetPluginSchema = z.object({
  ...PluginBaseSchema.shape,
  type: z.literal(PluginTypeEnum.model),
  meta: ModelPresetMetaSchema
});
export type ModelPresetPluginType = z.output<typeof ModelPresetPluginSchema>;

export const ModelPresetProviderSchema = z.object({
  provider: z.string().min(1),
  value: I18nStringStrictSchema,
  avatar: z.string().min(1),
  order: z.number().int().optional(),
  website: z.string().optional()
});
export type ModelPresetProviderType = z.infer<typeof ModelPresetProviderSchema>;

export const ModelPresetAIProxyChannelSchema = z.object({
  channelId: z.number().int(),
  name: I18nStringStrictSchema,
  avatar: z.string().min(1),
  avatarFile: z.string().min(1).optional(),
  website: z.string().optional(),
  order: z.number().int().optional()
});
export type ModelPresetAIProxyChannelType = z.infer<typeof ModelPresetAIProxyChannelSchema>;

export const ModelPresetDataSchema = z.object({
  schemaVersion: z.number().int().positive().default(1),
  provider: ModelPresetProviderSchema,
  aiproxyChannels: z.array(ModelPresetAIProxyChannelSchema).default([]),
  models: z.array(ModelItemSchema).default([])
});
export type ModelPresetDataType = z.infer<typeof ModelPresetDataSchema>;
