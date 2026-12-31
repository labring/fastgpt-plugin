import z from 'zod';

import {
  ExternalDatasetEventNameSchema,
  ExternalDatasetMetaSchema
} from '../../entities/external-dataset.entity';
import { ModelPresetMetaSchema } from '../../entities/model-preset.entity';
import { ModerationMetaSchema } from '../../entities/moderation.entity';
import { PluginBaseSchema, PluginTypeEnum } from '../../entities/plugin.entity';
import { I18nStringSchema } from '../i18n-string.vo';

export const PluginManifestBaseSchema = z.object({
  ...PluginBaseSchema.omit({
    etag: true, // 上传后在服务器内自动计算 md5
    readmeUrl: true, // 不需要手动指定, 自动处理
    readmeUrls: true // 不需要手动指定, 自动处理
  }).shape,
  name: I18nStringSchema,
  description: I18nStringSchema,
  versionDescription: I18nStringSchema.optional()
});

export type PluginManifestBaseType = z.infer<typeof PluginManifestBaseSchema>;

export const ToolManifestSchema = z.object({
  ...PluginManifestBaseSchema.shape,
  type: z.literal(PluginTypeEnum.tool),

  inputSchema: z.any().optional(),
  outputSchema: z.any().optional(),
  secretSchema: z.any(), // 总是存在，

  children: z
    .array(
      z.object({
        id: z.string(),
        description: I18nStringSchema,
        name: I18nStringSchema,
        toolDescription: z.unknown().optional(),
        icon: z.string(), // 必须提供 / 自动生成
        inputSchema: z.any(),
        outputSchema: z.any()
      })
    )
    .min(1)
    .optional()
});

export type ToolManifestType = z.infer<typeof ToolManifestSchema>;

export const ModerationManifestSchema = z.object({
  ...PluginManifestBaseSchema.shape,
  type: z.literal(PluginTypeEnum.moderation),
  secretSchema: z.any(), // 总是存在
  meta: ModerationMetaSchema
});

export type ModerationManifestType = z.infer<typeof ModerationManifestSchema>;

export const ExternalDatasetManifestSchema = z.object({
  ...PluginManifestBaseSchema.shape,
  type: z.literal(PluginTypeEnum.externalDataset),
  secretSchema: z.any(),
  inputSchema: z.any(),
  supportedEvents: z
    .array(ExternalDatasetEventNameSchema)
    .min(1)
    .default(['search'])
    .refine((events) => events.includes('search'), {
      message: 'externalDataset manifest must include search event'
    }),
  meta: ExternalDatasetMetaSchema.optional()
});

export type ExternalDatasetManifestType = z.infer<typeof ExternalDatasetManifestSchema>;

export const ModelPresetManifestSchema = z.object({
  ...PluginManifestBaseSchema.shape,
  type: z.literal(PluginTypeEnum.model),
  meta: ModelPresetMetaSchema
});

export type ModelPresetManifestType = z.infer<typeof ModelPresetManifestSchema>;

export type PluginManifestType =
  | PluginManifestBaseType
  | ToolManifestType
  | ModerationManifestType
  | ExternalDatasetManifestType
  | ModelPresetManifestType;
