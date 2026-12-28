import { z } from 'zod';

import { ExternalDatasetDetailSchema } from '@domain/ports/plugin/external-dataset.port';
import {
  ExternalDatasetDownloadDocumentInputSchema,
  ExternalDatasetDownloadDocumentResultSchema,
  ExternalDatasetGetChunkInputSchema,
  ExternalDatasetGetChunkResultSchema,
  ExternalDatasetGetDocumentInputSchema,
  ExternalDatasetGetDocumentResultSchema,
  ExternalDatasetListDatasetsInputSchema,
  ExternalDatasetListDatasetsResultSchema,
  ExternalDatasetSearchInputSchema,
  ExternalDatasetSearchResultSchema,
  ExternalDatasetValidateResultSchema
} from '@domain/value-objects/external-dataset.vo';

import { booleanQueryParam, PluginSourceDTOSchema, SystemVarDTOSchema } from './common.dto';

export const ExternalDatasetGetParamsDTOSchema = z.object({
  includeDisabled: booleanQueryParam(z.boolean().optional()),
  pluginId: z.string(),
  version: z.string().optional(),
  source: PluginSourceDTOSchema.optional(),
  fallbackLatestVersion: booleanQueryParam(z.boolean()).optional()
});
export type ExternalDatasetGetParamsDTOType = z.infer<typeof ExternalDatasetGetParamsDTOSchema>;

export const ExternalDatasetDetailDTOSchema = z.object({
  ...ExternalDatasetDetailSchema.shape
});
export type ExternalDatasetDetailDTOType = z.infer<typeof ExternalDatasetDetailDTOSchema>;

export const ExternalDatasetSearchInputDTOSchema = z
  .object({
    pluginId: z.string(),
    version: z.string().optional(),
    source: PluginSourceDTOSchema.optional(),
    remoteDatasetId: z.string().optional(),
    secrets: z.record(z.string(), z.unknown()).optional(),
    systemVar: SystemVarDTOSchema,
    input: ExternalDatasetSearchInputSchema
  })
  .strict();
export type ExternalDatasetSearchInputDTOType = z.infer<typeof ExternalDatasetSearchInputDTOSchema>;

export const ExternalDatasetSearchResultDTOSchema = ExternalDatasetSearchResultSchema;
export type ExternalDatasetSearchResultDTOType = z.infer<
  typeof ExternalDatasetSearchResultDTOSchema
>;

export const ExternalDatasetValidateInputDTOSchema = z
  .object({
    pluginId: z.string(),
    version: z.string().optional(),
    source: PluginSourceDTOSchema.optional(),
    remoteDatasetId: z.string().optional(),
    secrets: z.record(z.string(), z.unknown()).optional(),
    systemVar: SystemVarDTOSchema
  })
  .strict();
export type ExternalDatasetValidateInputDTOType = z.infer<
  typeof ExternalDatasetValidateInputDTOSchema
>;

export const ExternalDatasetValidateResultDTOSchema = ExternalDatasetValidateResultSchema;
export type ExternalDatasetValidateResultDTOType = z.infer<
  typeof ExternalDatasetValidateResultDTOSchema
>;

export const ExternalDatasetListDatasetsInputDTOSchema = z
  .object({
    pluginId: z.string(),
    version: z.string().optional(),
    source: PluginSourceDTOSchema.optional(),
    secrets: z.record(z.string(), z.unknown()).optional(),
    systemVar: SystemVarDTOSchema,
    input: ExternalDatasetListDatasetsInputSchema.optional()
  })
  .strict();
export type ExternalDatasetListDatasetsInputDTOType = z.infer<
  typeof ExternalDatasetListDatasetsInputDTOSchema
>;

export const ExternalDatasetListDatasetsResultDTOSchema = ExternalDatasetListDatasetsResultSchema;
export type ExternalDatasetListDatasetsResultDTOType = z.infer<
  typeof ExternalDatasetListDatasetsResultDTOSchema
>;

export const ExternalDatasetGetDocumentInputDTOSchema = z
  .object({
    pluginId: z.string(),
    version: z.string().optional(),
    source: PluginSourceDTOSchema.optional(),
    remoteDatasetId: z.string().optional(),
    secrets: z.record(z.string(), z.unknown()).optional(),
    systemVar: SystemVarDTOSchema,
    input: ExternalDatasetGetDocumentInputSchema
  })
  .strict();
export type ExternalDatasetGetDocumentInputDTOType = z.infer<
  typeof ExternalDatasetGetDocumentInputDTOSchema
>;

export const ExternalDatasetGetDocumentResultDTOSchema = ExternalDatasetGetDocumentResultSchema;
export type ExternalDatasetGetDocumentResultDTOType = z.infer<
  typeof ExternalDatasetGetDocumentResultDTOSchema
>;

export const ExternalDatasetGetChunkInputDTOSchema = z
  .object({
    pluginId: z.string(),
    version: z.string().optional(),
    source: PluginSourceDTOSchema.optional(),
    remoteDatasetId: z.string().optional(),
    secrets: z.record(z.string(), z.unknown()).optional(),
    systemVar: SystemVarDTOSchema,
    input: ExternalDatasetGetChunkInputSchema
  })
  .strict();
export type ExternalDatasetGetChunkInputDTOType = z.infer<
  typeof ExternalDatasetGetChunkInputDTOSchema
>;

export const ExternalDatasetGetChunkResultDTOSchema = ExternalDatasetGetChunkResultSchema;
export type ExternalDatasetGetChunkResultDTOType = z.infer<
  typeof ExternalDatasetGetChunkResultDTOSchema
>;

export const ExternalDatasetDownloadDocumentInputDTOSchema = z
  .object({
    pluginId: z.string(),
    version: z.string().optional(),
    source: PluginSourceDTOSchema.optional(),
    remoteDatasetId: z.string().optional(),
    secrets: z.record(z.string(), z.unknown()).optional(),
    systemVar: SystemVarDTOSchema,
    input: ExternalDatasetDownloadDocumentInputSchema
  })
  .strict();
export type ExternalDatasetDownloadDocumentInputDTOType = z.infer<
  typeof ExternalDatasetDownloadDocumentInputDTOSchema
>;

export const ExternalDatasetDownloadDocumentResultDTOSchema =
  ExternalDatasetDownloadDocumentResultSchema;
export type ExternalDatasetDownloadDocumentResultDTOType = z.infer<
  typeof ExternalDatasetDownloadDocumentResultDTOSchema
>;
