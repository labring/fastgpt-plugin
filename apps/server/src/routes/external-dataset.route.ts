import { ExternalDatasetContract } from '@interface-adapter/contracts/route/external-dataset.contract';

import {
  type ExternalDatasetDetailUCDeps,
  makeExternalDatasetDetailUC
} from '@usecase/external-dataset/external-dataset-detail.uc';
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
  ExternalDatasetListDatasetsUCDeps;

export const makeExternalDatasetRoute = (deps: ExternalDatasetRouteDeps) => {
  const route = createOpenAPIHono();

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

  route.openapi(
    createRoute({
      ...ExternalDatasetContract.Search.meta,
      request: {
        body: {
          content: {
            'application/json': {
              schema: ExternalDatasetContract.Search.request
            }
          }
        }
      },
      responses: {
        200: {
          description: 'HTTP 200 response',
          content: {
            'application/json': {
              schema: ExternalDatasetContract.Search.response[200]
            }
          }
        },
        400: {
          description: 'HTTP 400 response',
          content: {
            'application/json': {
              schema: ExternalDatasetContract.Search.response[400]
            }
          }
        }
      }
    }),
    async (c) => {
      const body = c.req.valid('json');
      const uc = makeExternalDatasetSearchUC(deps);

      try {
        const [result, err] = await uc(body, { signal: c.req.raw.signal });
        if (err) {
          return R.fail(c, 400, err.error);
        }
        return R.success(c, result);
      } catch (error) {
        deps.logger.error('ExternalDataset Search Unexpected Error', {
          code: ErrorCode.pluginInvokeFailed,
          error,
          data: {
            pluginId: body.pluginId,
            source: body.source ?? 'system',
            ...(body.version ? { version: body.version } : {})
          }
        });
        return R.fail(c, 400, getErrText(error, 'External dataset search failed'));
      }
    }
  );

  route.openapi(
    createRoute({
      ...ExternalDatasetContract.Validate.meta,
      request: {
        body: {
          content: {
            'application/json': {
              schema: ExternalDatasetContract.Validate.request
            }
          }
        }
      },
      responses: {
        200: {
          description: 'HTTP 200 response',
          content: {
            'application/json': {
              schema: ExternalDatasetContract.Validate.response[200]
            }
          }
        },
        400: {
          description: 'HTTP 400 response',
          content: {
            'application/json': {
              schema: ExternalDatasetContract.Validate.response[400]
            }
          }
        }
      }
    }),
    async (c) => {
      const body = c.req.valid('json');
      const uc = makeExternalDatasetValidateUC(deps);

      try {
        const [result, err] = await uc(body, { signal: c.req.raw.signal });
        if (err) {
          return R.fail(c, 400, err.error);
        }
        return R.success(c, result);
      } catch (error) {
        deps.logger.error('ExternalDataset Validate Unexpected Error', {
          code: ErrorCode.pluginInvokeFailed,
          error,
          data: {
            pluginId: body.pluginId,
            source: body.source ?? 'system',
            ...(body.version ? { version: body.version } : {})
          }
        });
        return R.fail(c, 400, getErrText(error, 'External dataset validation failed'));
      }
    }
  );

  route.openapi(
    createRoute({
      ...ExternalDatasetContract.ListDatasets.meta,
      request: {
        body: {
          content: {
            'application/json': {
              schema: ExternalDatasetContract.ListDatasets.request
            }
          }
        }
      },
      responses: {
        200: {
          description: 'HTTP 200 response',
          content: {
            'application/json': {
              schema: ExternalDatasetContract.ListDatasets.response[200]
            }
          }
        },
        400: {
          description: 'HTTP 400 response',
          content: {
            'application/json': {
              schema: ExternalDatasetContract.ListDatasets.response[400]
            }
          }
        }
      }
    }),
    async (c) => {
      const body = c.req.valid('json');
      const uc = makeExternalDatasetListDatasetsUC(deps);

      try {
        const [result, err] = await uc(body, { signal: c.req.raw.signal });
        if (err) {
          return R.fail(c, 400, err.error);
        }
        return R.success(c, result);
      } catch (error) {
        deps.logger.error('ExternalDataset ListDatasets Unexpected Error', {
          code: ErrorCode.pluginInvokeFailed,
          error,
          data: {
            pluginId: body.pluginId,
            source: body.source ?? 'system',
            ...(body.version ? { version: body.version } : {})
          }
        });
        return R.fail(c, 400, getErrText(error, 'External dataset listDatasets failed'));
      }
    }
  );

  return route;
};
