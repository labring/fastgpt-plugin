import type { Readable } from 'node:stream';

import type { PluginType } from '@domain/entities/plugin.entity';
import type { PluginPKGFilePort } from '@domain/ports/plugin/plugin-pkg-file.port';
import type { PluginRepoPort } from '@domain/ports/plugin/plugin-repo.port';
import {
  createMemoryFileObjectFromStream,
  type FileObject
} from '@domain/value-objects/file/file-object.vo';
import type { I18nStringType } from '@domain/value-objects/i18n-string.vo';
import {
  type PluginSourceType,
  PluginUniqueIdSchema,
  type PluginUniqueIdType
} from '@domain/value-objects/plugin.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import { toUsecaseErrorLog } from '@usecase/log-error';
import type { UsecaseLogger } from '@usecase/logger.port';

import { isZipFileName, resolvePkgFiles } from './resolve-pkg-files';

export type PluginUploadUCDeps = {
  pluginPKGFileResolver: PluginPKGFilePort;
  pluginRepo: PluginRepoPort;
  logger: UsecaseLogger;
};

type Input = {
  source?: PluginSourceType;
  files: {
    file: Readable;
    fileName?: string;
  }[];
};

type UploadFailure = {
  fileName?: string;
  reason: I18nStringType;
};

type Output = {
  plugins: PluginType[];
  failed?: UploadFailure[];
};

const toPluginKey = (uniqueId: PluginUniqueIdType) =>
  `${uniqueId.pluginId}:${uniqueId.version}:${uniqueId.etag}`;

const rollbackPendingPlugins = async (
  deps: Pick<PluginUploadUCDeps, 'logger' | 'pluginRepo'>,
  uniqueIds: PluginUniqueIdType[],
  existingPendingPluginKeys: Set<string>,
  source: PluginSourceType
) => {
  for (const uniqueId of uniqueIds) {
    if (existingPendingPluginKeys.has(toPluginKey(uniqueId))) continue;

    const [, err] = await deps.pluginRepo.deletePendingPlugin(
      uniqueId,
      ...(source === 'system' ? ([] as const) : ([source] as const))
    );

    if (err) {
      deps.logger.warn('Failed to rollback pending plugin', {
        uniqueId,
        error: toUsecaseErrorLog(err)
      });
    }
  }
};

const addFailure = (
  failed: UploadFailure[],
  fileName: string | undefined,
  reason: I18nStringType
) => {
  failed.push({
    fileName,
    reason
  });
};

const loadUploadedPkgFiles = async (
  deps: Pick<PluginUploadUCDeps, 'logger' | 'pluginPKGFileResolver'>,
  uploadedFile: Input['files'][number]
): Promise<Result<FileObject[]>> => {
  const [memoryPkgFile, readErr] = await createMemoryFileObjectFromStream({
    file: uploadedFile.file,
    fileName: uploadedFile.fileName,
    contentType: 'application/zip'
  });

  if (readErr) {
    return failureResult(readErr);
  }

  deps.logger.debug('memoryPkgFile', { metaData: memoryPkgFile.metaData });
  return resolvePkgFiles(deps.pluginPKGFileResolver, memoryPkgFile);
};

const uploadPendingPkg = async (
  deps: Pick<PluginUploadUCDeps, 'logger' | 'pluginPKGFileResolver' | 'pluginRepo'>,
  pkgFile: FileObject,
  existingPendingPluginKeys: Set<string>,
  source: PluginSourceType
): Promise<Result<PluginType>> => {
  const [parsed, parseErr] = await deps.pluginPKGFileResolver.parsePluginPkg(
    pkgFile,
    true,
    ...(source === 'system' ? ([] as const) : ([source] as const))
  );
  deps.logger.debug('plugin info', {
    pluginId: parsed?.info.pluginId,
    version: parsed?.info.version
  });

  if (parseErr) {
    return failureResult(parseErr);
  }

  const plugin = parsed.info;
  const uniqueId = PluginUniqueIdSchema.parse(plugin);
  const [, createErr] = await deps.pluginRepo.createPlugin({
    files: parsed.files,
    plugin,
    pending: true,
    ...(source === 'system' ? {} : { source })
  });

  if (createErr) {
    await rollbackPendingPlugins(deps, [uniqueId], existingPendingPluginKeys, source);
    return failureResult(createErr);
  }

  return successResult(plugin);
};

export const makePluginUploadUC =
  (deps: PluginUploadUCDeps) =>
  async (input: Input): Promise<Result<Output>> => {
    const { logger } = deps;
    const source = input.source ?? 'system';
    logger.debug('Plugin Upload', { fileCount: input.files.length });
    logger.info('Upload plugin package files');

    if (input.files.length === 0) {
      return failureResult({
        en: 'file is required',
        'zh-CN': '没有上传文件'
      });
    }

    const uploadedPlugins: PluginType[] = [];
    const failed: UploadFailure[] = [];
    const [existingPendingPlugins, pendingErr] = await deps.pluginRepo.getPendingPluginIds(
      source === 'system' ? undefined : source
    );
    if (pendingErr) {
      logger.error('Plugin Upload Pending List Error', toUsecaseErrorLog(pendingErr));
      return failureResult(
        { en: 'Failed to get pending plugin ids', 'zh-CN': '获取待确认插件列表失败' },
        pendingErr
      );
    }
    const existingPendingPluginKeys = new Set(existingPendingPlugins.map(toPluginKey));

    for (const uploadedFile of input.files) {
      const normalizedFileName = uploadedFile.fileName?.toLowerCase() ?? '';
      const isPkg = normalizedFileName.endsWith('.pkg');
      const isZip = isZipFileName(uploadedFile.fileName);

      if (!isPkg && !isZip) {
        uploadedFile.file.on('error', () => {});
        uploadedFile.file.destroy();
        addFailure(failed, uploadedFile.fileName, {
          en: 'Only .pkg and .zip plugin packages are supported',
          'zh-CN': '仅支持 .pkg 和 .zip 插件包'
        });
        continue;
      }

      const [pkgFiles, loadErr] = await loadUploadedPkgFiles(deps, uploadedFile);
      if (loadErr) {
        addFailure(failed, uploadedFile.fileName, loadErr.reason);
        continue;
      }

      while (pkgFiles.length > 0) {
        const pkgFile = pkgFiles.shift()!;
        const { fileName, etag } = pkgFile.metaData;
        const [plugin, uploadErr] = await uploadPendingPkg(
          deps,
          pkgFile,
          existingPendingPluginKeys,
          source
        );

        if (uploadErr) {
          addFailure(failed, fileName, uploadErr.reason);
          continue;
        }

        logger.info('Plugin uploaded successfully', {
          pluginId: plugin.pluginId,
          version: plugin.version,
          etag
        });

        uploadedPlugins.push(plugin);
      }
    }

    return successResult({
      plugins: uploadedPlugins,
      ...(failed.length ? { failed } : {})
    });
  };
