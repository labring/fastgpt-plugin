import type { ExternalDatasetManagerPort } from '@domain/ports/plugin/external-dataset.port';
import type {
  ExternalDatasetGetChunksResultType,
  ExternalDatasetGetChunksRunInputType
} from '@domain/value-objects/external-dataset.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import { logUsecaseError } from '@usecase/log-error';
import type { UsecaseLogger } from '@usecase/logger.port';

export type ExternalDatasetGetChunksUCDeps = {
  externalDatasetManager: ExternalDatasetManagerPort;
  logger: UsecaseLogger;
};

export const makeExternalDatasetGetChunksUC =
  ({ externalDatasetManager, logger }: ExternalDatasetGetChunksUCDeps) =>
  async (
    input: ExternalDatasetGetChunksRunInputType,
    options?: { signal?: AbortSignal }
  ): Promise<Result<ExternalDatasetGetChunksResultType>> => {
    const logInput = {
      pluginId: input.pluginId,
      source: input.source ?? 'system',
      ...(input.version ? { version: input.version } : {}),
      hasRemoteDatasetId: Boolean(input.remoteDatasetId),
      itemCount: input.input.items.length,
      hasSecrets: Boolean(input.secrets && Object.keys(input.secrets).length > 0)
    };
    logger.debug('ExternalDataset GetChunks', { input: logInput });
    const [result, error] = await externalDatasetManager.getChunks(input, options);
    if (error) {
      logUsecaseError(logger, 'ExternalDataset GetChunks Error', error, { input: logInput });
      return failureResult(error);
    }

    logger.info('ExternalDataset GetChunks Result', {
      ...logInput,
      returnedCount: result.items.length
    });
    return successResult(result);
  };
