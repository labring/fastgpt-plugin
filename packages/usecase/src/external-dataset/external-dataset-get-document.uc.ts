import type { ExternalDatasetManagerPort } from '@domain/ports/plugin/external-dataset.port';
import type {
  ExternalDatasetGetDocumentResultType,
  ExternalDatasetGetDocumentRunInputType
} from '@domain/value-objects/external-dataset.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import { toUsecaseErrorLog } from '@usecase/log-error';
import type { UsecaseLogger } from '@usecase/logger.port';

export type ExternalDatasetGetDocumentUCDeps = {
  externalDatasetManager: ExternalDatasetManagerPort;
  logger: UsecaseLogger;
};

export const makeExternalDatasetGetDocumentUC =
  ({ externalDatasetManager, logger }: ExternalDatasetGetDocumentUCDeps) =>
  async (
    input: ExternalDatasetGetDocumentRunInputType,
    options?: { signal?: AbortSignal }
  ): Promise<Result<ExternalDatasetGetDocumentResultType>> => {
    const logInput = {
      pluginId: input.pluginId,
      source: input.source ?? 'system',
      ...(input.version ? { version: input.version } : {}),
      hasRemoteDatasetId: Boolean(input.remoteDatasetId),
      hasDocumentId: Boolean(input.input.documentId),
      page: input.input.page,
      pageSize: input.input.pageSize,
      hasSecrets: Boolean(input.secrets && Object.keys(input.secrets).length > 0)
    };
    logger.debug('ExternalDataset GetDocument', { input: logInput });
    const [result, error] = await externalDatasetManager.getDocument(input, options);
    if (error) {
      logger.error(
        'ExternalDataset GetDocument Error',
        toUsecaseErrorLog(error, { input: logInput })
      );
      return failureResult(error);
    }

    logger.info('ExternalDataset GetDocument Result', {
      ...logInput,
      kind: result.kind,
      ...(result.kind === 'chunks' ? { chunkCount: result.chunks.length } : {})
    });
    return successResult(result);
  };
