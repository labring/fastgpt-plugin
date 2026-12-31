import type {
  ExternalDatasetDetailInputType,
  ExternalDatasetDetailType,
  ExternalDatasetManagerPort
} from '@domain/ports/plugin/external-dataset.port';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import { logUsecaseError } from '@usecase/log-error';
import type { UsecaseLogger } from '@usecase/logger.port';

export type ExternalDatasetDetailUCDeps = {
  externalDatasetManager: ExternalDatasetManagerPort;
  logger: UsecaseLogger;
};

export const makeExternalDatasetDetailUC =
  ({ logger, externalDatasetManager }: ExternalDatasetDetailUCDeps) =>
  async (input: ExternalDatasetDetailInputType): Promise<Result<ExternalDatasetDetailType>> => {
    logger.debug('ExternalDataset Detail', { input });
    const [result, error] = await externalDatasetManager.detail(input);
    if (error) {
      logUsecaseError(logger, 'ExternalDataset Detail Error', error, { input });
      return failureResult(error);
    }
    return successResult(result);
  };
