import type { ExternalDatasetManagerPort } from '@domain/ports/plugin/external-dataset.port';
import type {
  ExternalDatasetSearchResultType,
  ExternalDatasetSearchRunInputType
} from '@domain/value-objects/external-dataset.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import { toUsecaseErrorLog } from '@usecase/log-error';
import type { UsecaseLogger } from '@usecase/logger.port';

export type ExternalDatasetSearchUCDeps = {
  externalDatasetManager: ExternalDatasetManagerPort;
  logger: UsecaseLogger;
};

export const makeExternalDatasetSearchUC =
  ({ externalDatasetManager, logger }: ExternalDatasetSearchUCDeps) =>
  async (
    input: ExternalDatasetSearchRunInputType,
    options?: { signal?: AbortSignal }
  ): Promise<Result<ExternalDatasetSearchResultType>> => {
    const logInput = toExternalDatasetSearchLogInput(input);
    logger.debug('ExternalDataset Search', { input: logInput });
    const [result, error] = await externalDatasetManager.search(input, options);
    if (error) {
      logger.error('ExternalDataset Search Error', toUsecaseErrorLog(error, { input: logInput }));
      return failureResult(error);
    }

    logger.info('ExternalDataset Search Result', {
      ...logInput,
      chunkCount: result.chunks.length
    });
    return successResult(result);
  };

/** 检索正文与 secrets 不得进入日志 */
function toExternalDatasetSearchLogInput(
  input: ExternalDatasetSearchRunInputType
): Record<string, unknown> {
  return {
    pluginId: input.pluginId,
    source: input.source ?? 'system',
    ...(input.version ? { version: input.version } : {}),
    hasRemoteDatasetId: Boolean(input.remoteDatasetId),
    queryLength: input.input.query.length,
    topK: input.input.topK,
    maxTokens: input.input.maxTokens,
    hasFilter: Boolean(input.input.filter),
    imageCount: input.input.imageUrls?.length ?? 0,
    hasSecrets: Boolean(input.secrets && Object.keys(input.secrets).length > 0)
  };
}
