import type { ExternalDatasetManagerPort } from '@domain/ports/plugin/external-dataset.port';
import type {
  ExternalDatasetDownloadDocumentResultType,
  ExternalDatasetDownloadDocumentRunInputType
} from '@domain/value-objects/external-dataset.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import { logUsecaseError } from '@usecase/log-error';
import type { UsecaseLogger } from '@usecase/logger.port';

export type ExternalDatasetDownloadDocumentUCDeps = {
  externalDatasetManager: ExternalDatasetManagerPort;
  logger: UsecaseLogger;
};

export const makeExternalDatasetDownloadDocumentUC =
  ({ externalDatasetManager, logger }: ExternalDatasetDownloadDocumentUCDeps) =>
  async (
    input: ExternalDatasetDownloadDocumentRunInputType,
    options?: { signal?: AbortSignal }
  ): Promise<Result<ExternalDatasetDownloadDocumentResultType>> => {
    const logInput = {
      pluginId: input.pluginId,
      source: input.source ?? 'system',
      ...(input.version ? { version: input.version } : {}),
      hasRemoteDatasetId: Boolean(input.remoteDatasetId),
      hasDocumentId: Boolean(input.input.documentId),
      hasSecrets: Boolean(input.secrets && Object.keys(input.secrets).length > 0)
    };
    logger.debug('ExternalDataset DownloadDocument', { input: logInput });
    const [result, error] = await externalDatasetManager.downloadDocument(input, options);
    if (error) {
      logUsecaseError(logger, 'ExternalDataset DownloadDocument Error', error, { input: logInput });
      return failureResult(error);
    }

    logger.info('ExternalDataset DownloadDocument Result', {
      ...logInput,
      hasFilename: Boolean(result.filename),
      mimeType: result.mimeType,
      base64Length: result.contentBase64.length
    });
    return successResult(result);
  };
