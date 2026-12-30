import type { Readable } from 'node:stream';

import z from 'zod';

import { FileCreateSchema, FileMetaSchema } from '../value-objects/file/file.vo';
import { failureResult, type Result, successResult } from '../value-objects/result.vo';
import type { StreamData } from '../value-objects/stream.vo';

export const InvokeUploadFileInputSchema = z.object({
  ...FileCreateSchema.omit({
    fileKey: true, // 不允许自定义 fileKey
    overwrite: true, // 不允许自定义是否覆盖（默认覆盖）,
    path: true
  }).shape
});

export const InvokeUploadFileOutputSchema = z.object({
  ...FileMetaSchema.omit({
    fileKey: true
  }).partial().shape,
  accessURL: z.string()
});

export type InvokeUploadFileInputType = z.infer<typeof InvokeUploadFileInputSchema>;
export type InvokeUploadFileOutputType = z.infer<typeof InvokeUploadFileOutputSchema>;

export const InvokeUserInfoOutputSchema = z.object({
  username: z.string(),
  contact: z.string().nullish(),
  memberName: z.string().nullish(),
  orgs: z.array(
    z.object({
      pathId: z.string(),
      name: z.string()
    })
  ),
  groups: z.array(z.object({ name: z.string() }))
});

export type InvokeUserInfoOutputType = z.infer<typeof InvokeUserInfoOutputSchema>;

const rawInvokeMethodEnumSchema = z.enum([
  'uploadFile',
  'userInfo',
  'wecomCorpToken',
  'chatCompletion',
  'dataset.search',
  'unknown'
  // 'teamInfo'
]);

export const InvokeMethodEnum = rawInvokeMethodEnumSchema.enum;
export const InvokeMethodEnumSchema = rawInvokeMethodEnumSchema.catch(
  InvokeMethodEnum.unknown
);
export type InvokeMethodType = z.infer<typeof InvokeMethodEnumSchema>;

export type InvokeWecomCorpTokenOutputType = {
  access_token: string;
  expires_in: number;
};

export const InvokeChatCompletionInputSchema = z.object({
  body: z.record(z.string(), z.unknown()),
  headers: z.record(z.string(), z.string()).optional()
});

export type InvokeChatCompletionInputType = z.infer<typeof InvokeChatCompletionInputSchema>;

export type InvokeChatCompletionStreamChunkType = Uint8Array | string;

export type InvokeChatCompletionStreamSourceType =
  | Readable
  | StreamData<InvokeChatCompletionStreamChunkType>;

export type InvokeChatCompletionJsonOutputType = {
  status: number;
  headers: Record<string, string>;
  body: unknown;
  stream?: undefined;
};

export type InvokeChatCompletionStreamOutputType = {
  status: number;
  headers: Record<string, string>;
  stream: InvokeChatCompletionStreamSourceType;
  body?: undefined;
};

export type InvokeChatCompletionOutputType =
  | InvokeChatCompletionJsonOutputType
  | InvokeChatCompletionStreamOutputType;

export type InvokeChatCompletionReplyMetaType = {
  status: number;
  headers: Record<string, string>;
  body?: unknown;
};

/**
 * Normalizes and validates raw `chatCompletion` arguments from channel requests.
 * Accepts either `{ body, headers? }` or a plain OpenAI request body object directly.
 */
export function parseInvokeChatCompletionInput(
  raw: unknown
): Result<InvokeChatCompletionInputType> {
  const candidate =
    raw && typeof raw === 'object' && !Array.isArray(raw) && !('body' in raw)
      ? { body: raw }
      : raw;
  const parsed = InvokeChatCompletionInputSchema.safeParse(candidate);
  if (!parsed.success) {
    return failureResult(
      {
        en: 'Invalid invoke chat completion input',
        'zh-CN': '反向调用模型参数格式错误'
      },
      parsed.error
    );
  }
  return successResult(parsed.data);
}

/**
 * Cross-repo wire contract mirrored from FastGPT:
 * - Request: `FastGPT/packages/global/openapi/plugin/invoke.ts` (`InvokeDatasetSearchBodySchema`)
 * - Response: `FastGPT/packages/global/core/dataset/search/type.ts` (`DatasetSearchResultSchema`)
 * Keep changes synchronized with FastGPT (including legacy upstream field names such as `imagePreivewUrl`).
 */
const DatasetTagNameSchema = z.string().trim().min(1).max(100);
const DatasetTagScalarSchema = z.union([z.string(), z.number()]);
const DatasetWeightSchema = z.number().min(0).max(1);
const DatasetModelIdSchema = z.string().trim().min(1);
const DatasetIdSchema = z.string().trim().min(1);
const DatasetResultSimilaritySchema = DatasetWeightSchema.default(0);

export const InvokeDatasetSearchModeSchema = z.enum([
  'embedding',
  'fullTextRecall',
  'mixedRecall'
]);
export const InvokeDatasetSearchModeEnum = InvokeDatasetSearchModeSchema.enum;
export type InvokeDatasetSearchModeType = z.infer<typeof InvokeDatasetSearchModeSchema>;

export const InvokeDatasetSearchScoreTypeSchema = z.enum([
  'embedding',
  'fullText',
  'reRank',
  'rrf'
]);
export const InvokeDatasetSearchScoreTypeEnum = InvokeDatasetSearchScoreTypeSchema.enum;
export type InvokeDatasetSearchScoreType = z.infer<typeof InvokeDatasetSearchScoreTypeSchema>;

export const InvokeDatasetSearchTagConditionSchema = z.discriminatedUnion('op', [
  z.strictObject({
    tag: DatasetTagNameSchema,
    op: z.enum(['$empty', '$notEmpty'])
  }),
  z.strictObject({
    tag: DatasetTagNameSchema,
    op: z.enum(['$eq', '$ne', '$gt', '$lt', '$gte', '$lte']),
    value: DatasetTagScalarSchema
  }),
  z.strictObject({
    tag: DatasetTagNameSchema,
    op: z.enum(['$contains', '$notContains']),
    value: z.union([z.string().min(1), z.array(z.string()).min(1)])
  }),
  z.strictObject({
    tag: DatasetTagNameSchema,
    op: z.enum(['$startsWith', '$endsWith', '$regex']),
    value: z.string().min(1)
  }),
  z.strictObject({
    tag: DatasetTagNameSchema,
    op: z.enum(['$is', '$isNot', '$in', '$notIn']),
    value: z.array(z.string())
  })
]);
export type InvokeDatasetSearchTagConditionType = z.infer<
  typeof InvokeDatasetSearchTagConditionSchema
>;

export const InvokeDatasetSearchFilterSchema = z.strictObject({
  collectionIds: z.array(DatasetIdSchema).min(1).max(500).optional(),
  createTime: z
    .strictObject({
      gte: z.iso.datetime({ offset: true }).optional(),
      lte: z.iso.datetime({ offset: true }).optional()
    })
    .refine(
      (range) => range.gte !== undefined || range.lte !== undefined,
      'Time range must not be empty'
    )
    .refine(
      (range) =>
        range.gte === undefined ||
        range.lte === undefined ||
        Date.parse(range.gte) <= Date.parse(range.lte),
      'Start time must not be later than end time'
    )
    .optional(),
  tags: z
    .strictObject({
      and: z.array(InvokeDatasetSearchTagConditionSchema).min(1).max(50).optional(),
      or: z.array(InvokeDatasetSearchTagConditionSchema).min(1).max(50).optional()
    })
    .refine(
      (tags) => tags.and !== undefined || tags.or !== undefined,
      'Tag conditions must not be empty'
    )
    .optional()
});
export type InvokeDatasetSearchFilterType = z.infer<typeof InvokeDatasetSearchFilterSchema>;

export const InvokeDatasetSearchInputSchema = z.object({
  scope: z.strictObject({
    datasetIds: z.array(DatasetIdSchema).min(1).max(100),
    filter: InvokeDatasetSearchFilterSchema.optional()
  }),
  query: z.object({
    text: z.string().trim().min(1).max(10000),
    imageKeys: z.never().optional()
  }),
  retrieval: z
    .strictObject({
      mode: InvokeDatasetSearchModeSchema.default(InvokeDatasetSearchModeEnum.embedding),
      embeddingWeight: DatasetWeightSchema.default(0.5)
    })
    .prefault({}),
  // 保持可选而不注入默认值：省略 rerank 时允许 FastGPT 服务端在跨 Embedding 联合检索下自动启用系统默认重排，
  // 显式传入 `{ enabled: false }` 时仍按显式关闭语义透传。
  rerank: z
    .discriminatedUnion('enabled', [
      z.strictObject({
        enabled: z.literal(false)
      }),
      z.strictObject({
        enabled: z.literal(true),
        modelId: DatasetModelIdSchema.optional(),
        candidateNum: z.number().int().min(10).max(100).optional(),
        weight: DatasetWeightSchema.default(0.5)
      })
    ])
    .optional(),
  queryExtension: z
    .discriminatedUnion('enabled', [
      z.strictObject({
        enabled: z.literal(false)
      }),
      z.strictObject({
        enabled: z.literal(true),
        modelId: DatasetModelIdSchema.optional(),
        background: z.string().max(100000).default('')
      })
    ])
    .default({ enabled: false }),
  result: z
    .union([
      z.strictObject({
        maxTokens: z.number().int().min(1),
        topk: z.never().optional(),
        similarity: DatasetResultSimilaritySchema
      }),
      z.strictObject({
        topk: z.number().int().min(1).max(100).default(20),
        maxTokens: z.never().optional(),
        similarity: DatasetResultSimilaritySchema
      })
    ])
    .prefault({})
});

export type InvokeDatasetSearchInputType = z.input<typeof InvokeDatasetSearchInputSchema>;
export type InvokeDatasetSearchParamsType = z.output<typeof InvokeDatasetSearchInputSchema>;

export const InvokeDatasetSearchItemSchema = z.object({
  id: z.string(),
  datasetId: z.string(),
  collectionId: z.string(),
  q: z.string(),
  a: z.string().optional(),
  imageId: z.string().optional(),
  imagePreivewUrl: z.string().optional(),
  updateTime: z
    .union([z.string(), z.date()])
    .transform((value) => (value instanceof Date ? value.toISOString() : value)),
  sourceName: z.string(),
  sourceId: z.string().optional(),
  chunkIndex: z.number(),
  indexStatus: z.string().optional(),
  indexErrorMsg: z.string().optional(),
  imageDescMap: z.record(z.string(), z.string()).optional(),
  score: z.array(
    z.object({
      type: InvokeDatasetSearchScoreTypeSchema,
      value: z.number(),
      index: z.number()
    })
  ),
  metadata: z.record(z.string(), z.unknown()).optional(),
  retrievalRank: z.number().optional(),
  synonymMappings: z.record(z.string(), z.string()).optional()
});
export type InvokeDatasetSearchItemType = z.infer<typeof InvokeDatasetSearchItemSchema>;

export const InvokeDatasetSearchOutputSchema = z.object({
  list: z.array(InvokeDatasetSearchItemSchema),
  meta: z.object({
    durationMs: z.number().nonnegative(),
    searchMode: InvokeDatasetSearchModeSchema,
    maxTokens: z.number().optional(),
    similarity: z.number(),
    usingSimilarityFilter: z.boolean(),
    usingReRank: z.boolean(),
    queryExtensionModelId: z.string().optional()
  })
});
export type InvokeDatasetSearchOutputType = z.infer<typeof InvokeDatasetSearchOutputSchema>;

/**
 * Normalizes and validates raw `dataset.search` arguments from channel or host requests.
 */
export function parseInvokeDatasetSearchInput(
  raw: unknown
): Result<InvokeDatasetSearchParamsType> {
  const parsed = InvokeDatasetSearchInputSchema.safeParse(raw);
  if (!parsed.success) {
    return failureResult(
      {
        en: 'Invalid invoke dataset search input',
        'zh-CN': '反向调用知识库检索参数格式错误'
      },
      parsed.error
    );
  }
  return successResult(parsed.data);
}

/**
 * Reverse invocation capabilities provided by the FastGPT host.
 */
export interface InvokePort {
  /** Upload a file to FastGPT */
  uploadFile(input: InvokeUploadFileInputType): Promise<Result<InvokeUploadFileOutputType>>;
  userInfo(): Promise<Result<InvokeUserInfoOutputType>>;
  getWecomCorpToken(): Promise<Result<InvokeWecomCorpTokenOutputType>>;
  /** Proxy OpenAI-compatible chat completions through FastGPT */
  chatCompletion?(
    input: InvokeChatCompletionInputType,
    options?: { signal?: AbortSignal }
  ): Promise<Result<InvokeChatCompletionOutputType>>;
  /** Search FastGPT datasets on behalf of the invoking session */
  datasetSearch?(
    input: InvokeDatasetSearchInputType,
    options?: { signal?: AbortSignal }
  ): Promise<Result<InvokeDatasetSearchOutputType>>;

  // // 信息获取
  // // TODO
  // teamInfo(): any; // 调用插件者的团队信息
}
