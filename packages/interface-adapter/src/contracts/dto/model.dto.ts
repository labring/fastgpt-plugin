import { z } from 'zod';

import { ModelItemSchema } from '@domain/entities/model.entity';
import { ModelPresetSourceSchema } from '@domain/entities/model-preset.entity';

import { I18nStringStrictDTOSchema } from './common.dto';

export const ModelListDTOSchema = z.array(ModelItemSchema);

export const ModelProviderItemDTOSchema = z.object({
  provider: z.string(),
  value: I18nStringStrictDTOSchema,
  avatar: z.string(),
  website: z.string().url().optional()
});

export const AIProxyChannelItemDTOSchema = z.object({
  channelId: z.number(),
  name: I18nStringStrictDTOSchema,
  avatar: z.string(),
  website: z.string().optional()
});

export const ModelProviderListDTOSchema = z.object({
  modelProviders: z.array(ModelProviderItemDTOSchema),
  aiproxyChannels: z.array(AIProxyChannelItemDTOSchema)
});

export const ModelPresetProviderMetaDTOSchema = z.object({
  pluginId: z.string(),
  provider: z.string(),
  version: z.string(),
  etag: z.string(),
  source: ModelPresetSourceSchema,
  modelCount: z.number().int().nonnegative(),
  updatedAt: z.string()
});

export const ModelPresetMetaDTOSchema = z.object({
  updatedAt: z.string().optional(),
  modelCount: z.number().int().nonnegative(),
  providerCount: z.number().int().nonnegative(),
  providers: z.array(ModelPresetProviderMetaDTOSchema)
});

export const ModelPresetInstallResponseDTOSchema = z.object({
  updatedProviders: z.array(z.string()),
  meta: ModelPresetMetaDTOSchema
});

export type ModelListDTOType = z.infer<typeof ModelListDTOSchema>;
export type ModelProviderItemDTOType = z.infer<typeof ModelProviderItemDTOSchema>;
export type AIProxyChannelItemDTOType = z.infer<typeof AIProxyChannelItemDTOSchema>;
export type ModelProviderListDTOType = z.infer<typeof ModelProviderListDTOSchema>;
export type ModelPresetProviderMetaDTOType = z.infer<typeof ModelPresetProviderMetaDTOSchema>;
export type ModelPresetMetaDTOType = z.infer<typeof ModelPresetMetaDTOSchema>;
export type ModelPresetInstallResponseDTOType = z.infer<typeof ModelPresetInstallResponseDTOSchema>;
