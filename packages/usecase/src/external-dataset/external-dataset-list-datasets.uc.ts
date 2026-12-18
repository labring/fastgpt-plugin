import type { ExternalDatasetManagerPort } from '@domain/ports/plugin/external-dataset.port';
import type {
  ExternalDatasetListDatasetsResultType,
  ExternalDatasetListDatasetsRunInputType
} from '@domain/value-objects/external-dataset.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import { toUsecaseErrorLog } from '@usecase/log-error';
import type { UsecaseLogger } from '@usecase/logger.port';

export type ExternalDatasetListDatasetsUCDeps = {
  externalDatasetManager: ExternalDatasetManagerPort;
  logger: UsecaseLogger;
};

export const makeExternalDatasetListDatasetsUC =
  ({ externalDatasetManager, logger }: ExternalDatasetListDatasetsUCDeps) =>
  async (
    input: ExternalDatasetListDatasetsRunInputType,
    options?: { signal?: AbortSignal }
  ): Promise<Result<ExternalDatasetListDatasetsResultType>> => {
    const logInput = {
      pluginId: input.pluginId,
      source: input.source ?? 'system',
      ...(input.version ? { version: input.version } : {}),
      page: input.input?.page,
      pageSize: input.input?.pageSize,
      hasKeyword: Boolean(input.input?.keyword),
      hasSecrets: Boolean(input.secrets && Object.keys(input.secrets).length > 0)
    };
    logger.debug('ExternalDataset ListDatasets', { input: logInput });
    const [result, error] = await externalDatasetManager.listDatasets(input, options);
    if (error) {
      logger.error(
        'ExternalDataset ListDatasets Error',
        toUsecaseErrorLog(error, { input: logInput })
      );
      return failureResult(error);
    }

    logger.info('ExternalDataset ListDatasets Result', {
      ...logInput,
      datasetCount: result.datasets.length
    });
    return successResult(result);
  };
