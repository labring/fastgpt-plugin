import z from 'zod';

import { I18nStringStrictSchema } from '../value-objects/i18n-string.vo';

// 模型类型枚举
export const ModelTypeSchema = z.enum(['llm', 'embedding', 'rerank', 'tts', 'stt']);
export const ModelTypeEnum = ModelTypeSchema.enum;

// 思考等级枚举（对齐 AI Proxy 思考等级配置）
export const ReasoningEffortLevelSchema = z.enum([
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh'
]);
export type ReasoningEffortLevelType = z.infer<typeof ReasoningEffortLevelSchema>;

// 价格类型 schema
const PriceSchema = z.object({
  charsPointsPrice: z.number().optional(), // 1k chars=n points; 60s=n points
  inputPrice: z.number().optional(), // 1k tokens=n points
  outputPrice: z.number().optional() // 1k tokens=n points
});

// 基础模型项类型 schema
const BaseModelItemSchema = z.object({
  provider: z.string(),
  model: z.string(),
  name: z.string()
});

// LLM 模型类型 schema
export const LLMModelItemSchema = z.object({
  ...PriceSchema.shape,
  ...BaseModelItemSchema.shape,
  type: z.literal(ModelTypeEnum.llm),
  // Model params
  maxContext: z.number(),
  maxTokens: z.number(),
  quoteMaxToken: z.number(),
  maxTemperature: z.number().optional(),

  showTopP: z.boolean().optional(),
  responseFormatList: z.array(z.string()).optional(),
  showStopSign: z.boolean().optional(),

  censor: z.boolean().optional(),
  vision: z.boolean(),
  audio: z.boolean().optional(),
  video: z.boolean().optional(),
  reasoning: z.boolean(),
  reasoningEffort: z.boolean(),
  reasoningEffortList: z.array(ReasoningEffortLevelSchema).optional(),
  toolChoice: z.boolean(),

  // diff function model
  datasetProcess: z.boolean().optional(), // dataset
  usedInClassify: z.boolean().optional(), // classify
  usedInExtractFields: z.boolean().optional(), // extract fields
  usedInToolCall: z.boolean().optional(), // tool call
  useInEvaluation: z.boolean().optional(), // evaluation

  defaultSystemChatPrompt: z.string().optional(),
  defaultConfig: z.record(z.string(), z.any()).optional(),
  fieldMap: z.record(z.string(), z.string()).optional()
});

export type LLMModelItemType = z.infer<typeof LLMModelItemSchema>;
// Embedding 模型类型 schema
export const EmbeddingModelItemSchema = z.object({
  ...PriceSchema.shape,
  ...BaseModelItemSchema.shape,
  type: z.literal(ModelTypeEnum.embedding),
  defaultToken: z.number(), // split text default token
  maxToken: z.number(), // model max token
  weight: z.number().optional(), // training weight
  hidden: z.boolean().optional(), // Disallow creation
  vision: z.boolean().optional(),
  normalization: z.boolean().optional(), // normalization processing
  defaultConfig: z.record(z.string(), z.any()).optional(), // post request config
  dbConfig: z.record(z.string(), z.any()).optional(), // Custom parameters for storage
  queryConfig: z.record(z.string(), z.any()).optional() // Custom parameters for query
});

export type EmbeddingModelItemType = z.infer<typeof EmbeddingModelItemSchema>;

const RerankLimitSchema = z.number().int().positive().optional();

// Rerank 模型类型 schema
export const RerankModelItemSchema = z.object({
  ...PriceSchema.shape,
  ...BaseModelItemSchema.shape,
  type: z.literal(ModelTypeEnum.rerank),
  batchSize: RerankLimitSchema.meta({
    description: '单次重排请求的最大片段数，按切分后的文档计数'
  }),
  maxBatchToken: RerankLimitSchema.meta({
    description: '单次重排请求的总 Token 上限，包含一次查询和本批所有片段'
  }),
  maxToken: RerankLimitSchema.meta({
    description: '查询与单个文档片段合计的 Token 上限'
  })
});

export type RerankModelItemType = z.infer<typeof RerankModelItemSchema>;

// TTS 模型类型 schema
export const TTSModelSchema = z.object({
  ...PriceSchema.shape,
  ...BaseModelItemSchema.shape,
  type: z.literal(ModelTypeEnum.tts),
  voices: z.array(
    z.object({
      label: z.string(),
      value: z.string()
    })
  )
});

export type TTSModelItemType = z.infer<typeof TTSModelSchema>;

// STT 模型类型 schema
export const STTModelSchema = z.object({
  ...PriceSchema.shape,
  ...BaseModelItemSchema.shape,
  type: z.literal(ModelTypeEnum.stt)
});

export type STTModelItemType = z.infer<typeof STTModelSchema>;

export const ModelItemSchema = z.discriminatedUnion('type', [
  LLMModelItemSchema,
  EmbeddingModelItemSchema,
  RerankModelItemSchema,
  TTSModelSchema,
  STTModelSchema
]);

export type ModelItemType = z.infer<typeof ModelItemSchema>;

export const ModelProviderSchema = z.object({
  id: z.string(),
  name: I18nStringStrictSchema,
  avatar: z.string()
});

export type ModelProviderType = z.infer<typeof ModelProviderSchema>;
