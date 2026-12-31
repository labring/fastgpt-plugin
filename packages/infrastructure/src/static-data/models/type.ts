import { z } from "zod";

import {
  EmbeddingModelItemSchema,
  LLMModelItemSchema,
  ModelTypeEnum,
  RerankModelItemSchema,
  STTModelSchema,
  TTSModelSchema,
} from "@domain/entities/model.entity";
import type { I18nStringStrictType } from "@domain/value-objects/i18n-string.vo";

// ==================== Module-specific Schemas ====================

// 仅静态预设拒绝跨类型字段，避免拼错的限制在生成模型列表时被静默丢弃。
export const ConfigModelItemSchema = z.discriminatedUnion("type", [
  LLMModelItemSchema.strict().omit({
    provider: true,
  }).extend({
    name: z.string().optional(),
  }),
  EmbeddingModelItemSchema.strict().omit({
    provider: true,
  }).extend({
    name: z.string().optional(),
  }),
  RerankModelItemSchema.strict().omit({
    provider: true,
  }).extend({
    name: z.string().optional(),
  }),
  TTSModelSchema.strict().omit({
    provider: true,
  }).extend({
    name: z.string().optional(),
  }),
  STTModelSchema.strict().omit({
    provider: true,
  }).extend({
    name: z.string().optional(),
  }),
]);

export const ProviderConfigSchema = z.object({
  provider: z.string(),
  list: z.array(ConfigModelItemSchema),
});
export type ProviderConfigType = z.infer<typeof ProviderConfigSchema>;

export { ModelTypeEnum };

export type AIProxyChannelsType = {
  channelId: number;
  name: I18nStringStrictType;
  avatar: string;
  website: string;
}[];
