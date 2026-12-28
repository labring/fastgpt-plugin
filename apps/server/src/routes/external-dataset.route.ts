import { ExternalDatasetContract } from '@interface-adapter/contracts/route/external-dataset.contract';
import type { z } from 'zod';

import type { Result } from '@domain/value-objects/result.vo';
import {
  type ExternalDatasetDetailUCDeps,
  makeExternalDatasetDetailUC
} from '@usecase/external-dataset/external-dataset-detail.uc';
import {
  type ExternalDatasetDownloadDocumentUCDeps,
  makeExternalDatasetDownloadDocumentUC
} from '@usecase/external-dataset/external-dataset-download-document.uc';
import {
  type ExternalDatasetGetChunkUCDeps,
  makeExternalDatasetGetChunkUC
} from '@usecase/external-dataset/external-dataset-get-chunk.uc';
import {
  type ExternalDatasetGetDocumentUCDeps,
  makeExternalDatasetGetDocumentUC
} from '@usecase/external-dataset/external-dataset-get-document.uc';
import {
  type ExternalDatasetListDatasetsUCDeps,
  makeExternalDatasetListDatasetsUC
} from '@usecase/external-dataset/external-dataset-list-datasets.uc';
import {
  type ExternalDatasetSearchUCDeps,
  makeExternalDatasetSearchUC
} from '@usecase/external-dataset/external-dataset-search.uc';
import {
  type ExternalDatasetValidateUCDeps,
  makeExternalDatasetValidateUC
} from '@usecase/external-dataset/external-dataset-validate.uc';
import { ErrorCode } from '@infrastructure/errors/error.registry';
import { createOpenAPIHono, createRoute, R } from '@infrastructure/hono/utils/response';
import { getErrText } from '@shared/utils/err';

export type ExternalDatasetRouteDeps = ExternalDatasetDetailUCDeps &
  ExternalDatasetSearchUCDeps &
  ExternalDatasetValidateUCDeps &
  ExternalDatasetListDatasetsUCDeps &
  ExternalDatasetGetDocumentUCDeps &
  ExternalDatasetGetChunkUCDeps &
  ExternalDatasetDownloadDocumentUCDeps;

type PostActionContract =
  | typeof ExternalDatasetContract.Search
  | typeof ExternalDatasetContract.Validate
  | typeof ExternalDatasetContract.ListDatasets
  | typeof ExternalDatasetContract.GetDocument
  | typeof ExternalDatasetContract.GetChunk
  | typeof ExternalDatasetContract.DownloadDocument;

export const makeExternalDatasetRoute = (deps: ExternalDatasetRouteDeps) => {
  const route = createOpenAPIHono();

  const registerPostAction = <TContract extends PostActionContract, TResult>({
    contract,
    logPrefix,
    fallbackError,
    execute
  }: {
    contract: TContract;
    logPrefix: string;
    fallbackError: string;
    execute: (
      body: z.infer<TContract['request']>,
      options: { signal?: AbortSignal }
    ) => Promise<Result<TResult>>;
  }) => {
    route.openapi(
      createRoute({
        ...contract.meta,
        request: {
          body: {
            content: {
              'application/json': {
                schema: contract.request
              }
            }
          }
        },
        responses: {
          200: {
            description: 'HTTP 200 response',
            content: {
              'application/json': {
                schema: contract.response[200]
              }
            }
          },
          400: {
            description: 'HTTP 400 response',
            content: {
              'application/json': {
                schema: contract.response[400]
              }
            }
          }
        }
      }),
      async (c) => {
        const body = c.req.valid('json') as z.infer<TContract['request']>;

        try {
          const [result, err] = await execute(body, { signal: c.req.raw.signal });
          if (err) {
            return R.fail(c, 400, err.error);
          }
          return R.success(c, result);
        } catch (error) {
          deps.logger.error(`${logPrefix} Unexpected Error`, {
            code: ErrorCode.pluginInvokeFailed,
            error,
            data: {
              pluginId: body.pluginId,
              source: body.source ?? 'system',
              ...(body.version ? { version: body.version } : {})
            }
          });
          return R.fail(c, 400, getErrText(error, fallbackError));
        }
      }
    );
  };

  route.openapi(
    createRoute({
      ...ExternalDatasetContract.Get.meta,
      request: {
        query: ExternalDatasetContract.Get.request
      },
      responses: {
        200: {
          description: 'HTTP 200 response',
          content: {
            'application/json': {
              schema: ExternalDatasetContract.Get.response[200]
            }
          }
        },
        404: {
          description: 'HTTP 404 response',
          content: {
            'application/json': {
              schema: ExternalDatasetContract.Get.response[404]
            }
          }
        }
      }
    }),
    async (c) => {
      const uc = makeExternalDatasetDetailUC(deps);
      const query = c.req.valid('query');
      const [result, err] = await uc(query);

      if (err) {
        return R.fail(c, 404, err.error);
      }

      return R.success(c, result);
    }
  );

  registerPostAction({
    contract: ExternalDatasetContract.Search,
    logPrefix: 'ExternalDataset Search',
    fallbackError: 'External dataset search failed',
    execute: makeExternalDatasetSearchUC(deps)
  });

  registerPostAction({
    contract: ExternalDatasetContract.Validate,
    logPrefix: 'ExternalDataset Validate',
    fallbackError: 'External dataset validation failed',
    execute: makeExternalDatasetValidateUC(deps)
  });

  registerPostAction({
    contract: ExternalDatasetContract.ListDatasets,
    logPrefix: 'ExternalDataset ListDatasets',
    fallbackError: 'External dataset listDatasets failed',
    execute: makeExternalDatasetListDatasetsUC(deps)
  });

  registerPostAction({
    contract: ExternalDatasetContract.GetDocument,
    logPrefix: 'ExternalDataset GetDocument',
    fallbackError: 'External dataset getDocument failed',
    execute: makeExternalDatasetGetDocumentUC(deps)
  });

  registerPostAction({
    contract: ExternalDatasetContract.GetChunk,
    logPrefix: 'ExternalDataset GetChunk',
    fallbackError: 'External dataset getChunk failed',
    execute: makeExternalDatasetGetChunkUC(deps)
  });

  registerPostAction({
    contract: ExternalDatasetContract.DownloadDocument,
    logPrefix: 'ExternalDataset DownloadDocument',
    fallbackError: 'External dataset downloadDocument failed',
    execute: makeExternalDatasetDownloadDocumentUC(deps)
  });

  return route;
};
