import z from 'zod';

import { PluginSourceSchema } from './plugin.vo';
import { PluginRuntimeSystemVarSchema, SystemVarSchema } from './system-var.vo';

/**
 * 第三方只读知识库（externalDataset）标准检索与管理契约。
 *
 * - search（必填）：执行只读召回，返回标准化分块列表；上游无分数时省略 score，严禁伪造。
 * - validate（可选）：校验连接与凭证可达性。
 * - listDatasets（可选）：列举多库平台的远端知识库，供前端两步式选择 remoteDatasetId。
 */

export const ExternalDatasetSearchInputSchema = z
  .object({
    query: z.string().min(1),
    topK: z.number().int().positive().max(200).optional(),
    maxTokens: z.number().int().positive().optional(),
    scoreThreshold: z.number().min(0).max(1).optional(),
    filter: z.record(z.string(), z.unknown()).optional(),
    imageUrls: z.array(z.string().url()).optional()
  })
  .strict();

export type ExternalDatasetSearchInputType = z.infer<typeof ExternalDatasetSearchInputSchema>;

export const ExternalDatasetChunkSchema = z.object({
  id: z.string().optional(),
  documentId: z.string().min(1).optional(),
  content: z.string(),
  title: z.string().optional(),
  sourceName: z.string().optional(),
  sourceUrl: z.string().optional(),
  score: z.number().optional(),
  chunkIndex: z.number().int().optional(),
  metadata: z.record(z.string(), z.unknown()).optional()
});

export type ExternalDatasetChunkType = z.infer<typeof ExternalDatasetChunkSchema>;

export const ExternalDatasetSearchResultSchema = z.object({
  chunks: z.array(ExternalDatasetChunkSchema),
  requestId: z.string().optional()
});

export type ExternalDatasetSearchResultType = z.infer<typeof ExternalDatasetSearchResultSchema>;

export const ExternalDatasetValidateResultSchema = z.object({
  ok: z.boolean(),
  message: z.string().optional()
});

export type ExternalDatasetValidateResultType = z.infer<typeof ExternalDatasetValidateResultSchema>;

export const ExternalDatasetListDatasetsInputSchema = z
  .object({
    keyword: z.string().optional(),
    page: z.number().int().positive().optional(),
    pageSize: z.number().int().positive().max(100).optional()
  })
  .strict();

export type ExternalDatasetListDatasetsInputType = z.infer<
  typeof ExternalDatasetListDatasetsInputSchema
>;

export const ExternalDatasetRemoteItemSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  description: z.string().optional()
});

export type ExternalDatasetRemoteItemType = z.infer<typeof ExternalDatasetRemoteItemSchema>;

export const ExternalDatasetListDatasetsResultSchema = z.object({
  datasets: z.array(ExternalDatasetRemoteItemSchema),
  hasMore: z.boolean().optional()
});

export type ExternalDatasetListDatasetsResultType = z.infer<
  typeof ExternalDatasetListDatasetsResultSchema
>;

export const ExternalDatasetGetDocumentInputSchema = z
  .object({
    documentId: z.string().min(1),
    chunkId: z.string().min(1).optional(),
    chunkIndex: z.number().int().nonnegative().optional(),
    page: z.number().int().positive().optional(),
    pageSize: z.number().int().positive().max(100).optional()
  })
  .strict();

export type ExternalDatasetGetDocumentInputType = z.infer<
  typeof ExternalDatasetGetDocumentInputSchema
>;

export const ExternalDatasetDocumentChunkSchema = z.object({
  id: z.string().optional(),
  content: z.string(),
  chunkIndex: z.number().int().optional(),
  title: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional()
});

export type ExternalDatasetDocumentChunkType = z.infer<typeof ExternalDatasetDocumentChunkSchema>;

export const ExternalDatasetGetDocumentResultSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('chunks'),
    documentId: z.string().min(1),
    title: z.string().optional(),
    sourceUrl: z.string().optional(),
    chunks: z.array(ExternalDatasetDocumentChunkSchema),
    total: z.number().int().nonnegative().optional(),
    page: z.number().int().positive().optional(),
    pageSize: z.number().int().positive().optional(),
    hasMore: z.boolean().optional()
  }),
  z.object({
    kind: z.literal('text'),
    documentId: z.string().min(1),
    title: z.string().optional(),
    sourceUrl: z.string().optional(),
    content: z.string().max(2 * 1024 * 1024),
    mimeType: z.enum(['text/plain', 'text/markdown']).optional()
  }),
  z.object({
    kind: z.literal('url'),
    documentId: z.string().min(1),
    title: z.string().optional(),
    url: z
      .string()
      .url()
      .refine((val) => /^https?:\/\//i.test(val.trim()), {
        message: 'Only http(s) URLs are allowed'
      })
  })
]);

export type ExternalDatasetGetDocumentResultType = z.infer<
  typeof ExternalDatasetGetDocumentResultSchema
>;

/* ------------ Runtime event payloads (PluginRuntimeManager -> PluginFactory) -------------- */

export const ExternalDatasetSearchPayloadSchema = z.object({
  input: ExternalDatasetSearchInputSchema,
  remoteDatasetId: z.string().optional(),
  secrets: z.record(z.string(), z.unknown()).optional(),
  systemVar: PluginRuntimeSystemVarSchema
});
export type ExternalDatasetSearchPayloadType = z.infer<typeof ExternalDatasetSearchPayloadSchema>;

export const ExternalDatasetValidatePayloadSchema = z.object({
  remoteDatasetId: z.string().optional(),
  secrets: z.record(z.string(), z.unknown()).optional(),
  systemVar: PluginRuntimeSystemVarSchema
});
export type ExternalDatasetValidatePayloadType = z.infer<
  typeof ExternalDatasetValidatePayloadSchema
>;

export const ExternalDatasetListDatasetsPayloadSchema = z.object({
  input: ExternalDatasetListDatasetsInputSchema.optional(),
  secrets: z.record(z.string(), z.unknown()).optional(),
  systemVar: PluginRuntimeSystemVarSchema
});
export type ExternalDatasetListDatasetsPayloadType = z.infer<
  typeof ExternalDatasetListDatasetsPayloadSchema
>;

export const ExternalDatasetGetDocumentPayloadSchema = z.object({
  input: ExternalDatasetGetDocumentInputSchema,
  remoteDatasetId: z.string().optional(),
  secrets: z.record(z.string(), z.unknown()).optional(),
  systemVar: PluginRuntimeSystemVarSchema
});
export type ExternalDatasetGetDocumentPayloadType = z.infer<
  typeof ExternalDatasetGetDocumentPayloadSchema
>;

/* ------------ Manager / HTTP run inputs -------------- */

const emptyToUndefined = (value: unknown) => (value === '' ? undefined : value);

export const ExternalDatasetSearchRunInputSchema = z.object({
  pluginId: z.string(),
  version: z.preprocess(emptyToUndefined, z.string().optional()),
  source: PluginSourceSchema.optional(),
  remoteDatasetId: z.preprocess(emptyToUndefined, z.string().optional()),
  input: ExternalDatasetSearchInputSchema,
  secrets: z.record(z.string(), z.unknown()).optional(),
  systemVar: SystemVarSchema
});
export type ExternalDatasetSearchRunInputType = z.infer<typeof ExternalDatasetSearchRunInputSchema>;

export const ExternalDatasetValidateRunInputSchema = z.object({
  pluginId: z.string(),
  version: z.preprocess(emptyToUndefined, z.string().optional()),
  source: PluginSourceSchema.optional(),
  remoteDatasetId: z.preprocess(emptyToUndefined, z.string().optional()),
  secrets: z.record(z.string(), z.unknown()).optional(),
  systemVar: SystemVarSchema
});
export type ExternalDatasetValidateRunInputType = z.infer<
  typeof ExternalDatasetValidateRunInputSchema
>;

export const ExternalDatasetListDatasetsRunInputSchema = z.object({
  pluginId: z.string(),
  version: z.preprocess(emptyToUndefined, z.string().optional()),
  source: PluginSourceSchema.optional(),
  input: ExternalDatasetListDatasetsInputSchema.optional(),
  secrets: z.record(z.string(), z.unknown()).optional(),
  systemVar: SystemVarSchema
});
export type ExternalDatasetListDatasetsRunInputType = z.infer<
  typeof ExternalDatasetListDatasetsRunInputSchema
>;

export const ExternalDatasetGetDocumentRunInputSchema = z.object({
  pluginId: z.string(),
  version: z.preprocess(emptyToUndefined, z.string().optional()),
  source: PluginSourceSchema.optional(),
  remoteDatasetId: z.preprocess(emptyToUndefined, z.string().optional()),
  input: ExternalDatasetGetDocumentInputSchema,
  secrets: z.record(z.string(), z.unknown()).optional(),
  systemVar: SystemVarSchema
});
export type ExternalDatasetGetDocumentRunInputType = z.infer<
  typeof ExternalDatasetGetDocumentRunInputSchema
>;
