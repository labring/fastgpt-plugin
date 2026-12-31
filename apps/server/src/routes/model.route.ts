import { ModelContract } from '@interface-adapter/contracts/route/model.contract';
import type { Context } from 'hono';

import { ModelPresetSourceSchema } from '@domain/entities/model-preset.entity';
import type { RemoteFileStoragePort } from '@domain/ports/file-storage/remote-file-storage.port';
import { createOpenAPIHono, createRoute, R } from '@infrastructure/hono/utils/response';
import {
  MAX_MODEL_PRESET_BATCH_BYTES,
  type ModelPresetStore,
  type ModelPresetUploadFile
} from '@infrastructure/model/model-preset.store';

export type ModelRouteDeps = {
  publicRemoteFileStorageRepo: Pick<RemoteFileStoragePort, 'getAccessUrl'>;
  modelPresetStore: Pick<
    ModelPresetStore,
    'getModels' | 'getProviders' | 'getMeta' | 'installPackages'
  >;
};

export const makeModelRoute = (deps: ModelRouteDeps) => {
  const route = createOpenAPIHono();

  route.openapi(
    createRoute({
      ...ModelContract.List.meta,
      responses: {
        200: {
          description: 'HTTP 200 response',
          content: {
            'application/json': {
              schema: ModelContract.List.response[200]
            }
          }
        },
        500: {
          description: 'HTTP 500 response',
          content: {
            'application/json': {
              schema: ModelContract.List.response[500]
            }
          }
        }
      }
    }),
    async (c) => {
      const models = await deps.modelPresetStore.getModels();
      return R.success(c, models);
    }
  );

  route.openapi(
    createRoute({
      ...ModelContract.GetProviders.meta,
      responses: {
        200: {
          description: 'HTTP 200 response',
          content: {
            'application/json': {
              schema: ModelContract.GetProviders.response[200]
            }
          }
        },
        500: {
          description: 'HTTP 500 response',
          content: {
            'application/json': {
              schema: ModelContract.GetProviders.response[500]
            }
          }
        }
      }
    }),
    async (c) => {
      const providers = await deps.modelPresetStore.getProviders(deps.publicRemoteFileStorageRepo);
      return R.success(c, providers);
    }
  );

  route.openapi(
    createRoute({
      ...ModelContract.GetPresetMeta.meta,
      responses: {
        200: {
          description: 'HTTP 200 response',
          content: {
            'application/json': {
              schema: ModelContract.GetPresetMeta.response[200]
            }
          }
        },
        500: {
          description: 'HTTP 500 response',
          content: {
            'application/json': {
              schema: ModelContract.GetPresetMeta.response[500]
            }
          }
        }
      }
    }),
    async (c) => {
      const meta = await deps.modelPresetStore.getMeta();
      return R.success(c, meta);
    }
  );

  const handleInstallPresets = async (c: Context) => {
    let formData: FormData;
    try {
      formData = await c.req.formData();
    } catch {
      return R.fail(c, 400, {
        en: 'Invalid multipart form data',
        'zh-CN': '无效的表单上传数据'
      });
    }

    const rawFiles = formData.getAll('files');
    formData.delete('files');

    if (rawFiles.length === 0) {
      return R.fail(c, 400, {
        en: 'At least one .pkg or .zip file is required',
        'zh-CN': '请至少上传一个 .pkg 或 .zip 文件'
      });
    }

    let totalSize = 0;
    const files: File[] = [];
    for (const entry of rawFiles) {
      if (!(entry instanceof File)) {
        return R.fail(c, 400, {
          en: 'Uploaded entry must be a File',
          'zh-CN': '上传内容必须是文件'
        });
      }
      totalSize += entry.size;
      if (totalSize > MAX_MODEL_PRESET_BATCH_BYTES) {
        return R.fail(c, 400, {
          en: 'Total uploaded preset package size exceeds 30 MB limit',
          'zh-CN': '上传的预设包总大小超过 30 MB 限制'
        });
      }
      files.push(entry);
    }

    const rawSource = formData.get('source');
    formData.delete('source');
    const parsedSource = ModelPresetSourceSchema.safeParse(
      rawSource == null || rawSource === '' ? 'upload' : rawSource
    );
    if (!parsedSource.success) {
      return R.fail(c, 400, {
        en: 'Invalid model preset source (expected marketplace or upload)',
        'zh-CN': '无效的模型预设来源（仅支持 marketplace 或 upload）'
      });
    }

    const uploadFiles: ModelPresetUploadFile[] = await Promise.all(
      files.map(async (file) => ({
        fileName: file.name,
        buffer: Buffer.from(await file.arrayBuffer())
      }))
    );

    const [result, err] = await deps.modelPresetStore.installPackages({
      files: uploadFiles,
      source: parsedSource.data
    });

    if (err) {
      return R.fail(c, 400, err.reason);
    }

    return R.success(c, result);
  };

  route.openapi(createRoute(ModelContract.InstallPresets.openapi), handleInstallPresets);

  return route;
};
