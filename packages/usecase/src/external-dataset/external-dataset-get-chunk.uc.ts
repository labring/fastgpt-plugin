import type { ExternalDatasetManagerPort } from '@domain/ports/plugin/external-dataset.port';
import type {
  ExternalDatasetGetChunkResultType,
  ExternalDatasetGetChunkRunInputType
} from '@domain/value-objects/external-dataset.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import { logUsecaseError } from '@usecase/log-error';
import type { UsecaseLogger } from '@usecase/logger.port';

export type ExternalDatasetGetChunkUCDeps = {
  externalDatasetManager: ExternalDatasetManagerPort;
  logger: UsecaseLogger;
};

export const makeExternalDatasetGetChunkUC =
  ({ externalDatasetManager, logger }: ExternalDatasetGetChunkUCDeps) =>
  async (
    input: ExternalDatasetGetChunkRunInputType,
    options?: { signal?: AbortSignal }
  ): Promise<Result<ExternalDatasetGetChunkResultType>> => {
    const logInput = {
      pluginId: input.pluginId,
      source: input.source ?? 'system',
      ...(input.version ? { version: input.version } : {}),
      hasRemoteDatasetId: Boolean(input.remoteDatasetId),
      hasDocumentId: Boolean(input.input.documentId),
      hasChunkId: Boolean(input.input.chunkId),
      hasSecrets: Boolean(input.secrets && Object.keys(input.secrets).length > 0)
    };
    logger.debug('ExternalDataset GetChunk', { input: logInput });
    const [result, error] = await externalDatasetManager.getChunk(input, options);
    if (error) {
      logUsecaseError(logger, 'ExternalDataset GetChunk Error', error, { input: logInput });
      return failureResult(error);
    }

    logger.info('ExternalDataset GetChunk Result', {
      ...logInput,
      contentLength: result.content.length
    });
    return successResult(result);
  };
