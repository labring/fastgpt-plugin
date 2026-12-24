import type { ExternalDatasetManagerPort } from '@domain/ports/plugin/external-dataset.port';
import type {
  ExternalDatasetValidateResultType,
  ExternalDatasetValidateRunInputType
} from '@domain/value-objects/external-dataset.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import { logUsecaseError } from '@usecase/log-error';
import type { UsecaseLogger } from '@usecase/logger.port';

export type ExternalDatasetValidateUCDeps = {
  externalDatasetManager: ExternalDatasetManagerPort;
  logger: UsecaseLogger;
};

export const makeExternalDatasetValidateUC =
  ({ externalDatasetManager, logger }: ExternalDatasetValidateUCDeps) =>
  async (
    input: ExternalDatasetValidateRunInputType,
    options?: { signal?: AbortSignal }
  ): Promise<Result<ExternalDatasetValidateResultType>> => {
    const logInput = {
      pluginId: input.pluginId,
      source: input.source ?? 'system',
      ...(input.version ? { version: input.version } : {}),
      hasRemoteDatasetId: Boolean(input.remoteDatasetId),
      hasSecrets: Boolean(input.secrets && Object.keys(input.secrets).length > 0)
    };
    logger.debug('ExternalDataset Validate', { input: logInput });
    const [result, error] = await externalDatasetManager.validate(input, options);
    if (error) {
      logUsecaseError(logger, 'ExternalDataset Validate Error', error, { input: logInput });
      return failureResult(error);
    }

    logger.info('ExternalDataset Validate Result', { ...logInput, ok: result.ok });
    return successResult(result);
  };
