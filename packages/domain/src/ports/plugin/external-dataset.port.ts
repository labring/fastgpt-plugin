import z from 'zod';

import { ExternalDatasetSchema } from '../../entities/external-dataset.entity';
import type {
  ExternalDatasetDownloadDocumentResultType,
  ExternalDatasetDownloadDocumentRunInputType,
  ExternalDatasetGetChunkResultType,
  ExternalDatasetGetChunkRunInputType,
  ExternalDatasetGetDocumentResultType,
  ExternalDatasetGetDocumentRunInputType,
  ExternalDatasetListDatasetsResultType,
  ExternalDatasetListDatasetsRunInputType,
  ExternalDatasetSearchResultType,
  ExternalDatasetSearchRunInputType,
  ExternalDatasetValidateResultType,
  ExternalDatasetValidateRunInputType
} from '../../value-objects/external-dataset.vo';
import { PluginSourceSchema, UserPluginIdSchema } from '../../value-objects/plugin.vo';
import type { Result } from '../../value-objects/result.vo';

export const ExternalDatasetDetailSchema = z.object({
  ...ExternalDatasetSchema.shape,
  source: PluginSourceSchema,
  isLatestVersion: z.boolean()
});

export type ExternalDatasetDetailType = z.infer<typeof ExternalDatasetDetailSchema>;

export const ExternalDatasetDetailInputSchema = UserPluginIdSchema.extend({
  fallbackLatestVersion: z.boolean().optional()
});

export type ExternalDatasetDetailInputType = z.infer<typeof ExternalDatasetDetailInputSchema>;

export interface ExternalDatasetManagerPort {
  detail(arg0: ExternalDatasetDetailInputType): Promise<Result<ExternalDatasetDetailType>>;
  search(
    arg0: ExternalDatasetSearchRunInputType,
    options?: { signal?: AbortSignal }
  ): Promise<Result<ExternalDatasetSearchResultType>>;
  validate(
    arg0: ExternalDatasetValidateRunInputType,
    options?: { signal?: AbortSignal }
  ): Promise<Result<ExternalDatasetValidateResultType>>;
  listDatasets(
    arg0: ExternalDatasetListDatasetsRunInputType,
    options?: { signal?: AbortSignal }
  ): Promise<Result<ExternalDatasetListDatasetsResultType>>;
  getDocument(
    arg0: ExternalDatasetGetDocumentRunInputType,
    options?: { signal?: AbortSignal }
  ): Promise<Result<ExternalDatasetGetDocumentResultType>>;
  getChunk(
    arg0: ExternalDatasetGetChunkRunInputType,
    options?: { signal?: AbortSignal }
  ): Promise<Result<ExternalDatasetGetChunkResultType>>;
  downloadDocument(
    arg0: ExternalDatasetDownloadDocumentRunInputType,
    options?: { signal?: AbortSignal }
  ): Promise<Result<ExternalDatasetDownloadDocumentResultType>>;
}
