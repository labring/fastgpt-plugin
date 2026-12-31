import type { Readable } from 'node:stream';

import type { PluginType } from '@domain/entities/plugin.entity';
import type { PluginPKGFilePort } from '@domain/ports/plugin/plugin-pkg-file.port';
import type { PluginRepoPort } from '@domain/ports/plugin/plugin-repo.port';
import type { FileObject } from '@domain/value-objects/file/file-object.vo';
import { createMemoryFileObjectFromStream } from '@domain/value-objects/file/memory-file-object';
import { isSupportedPluginPackageFileName } from '@domain/value-objects/file/pkg-file.vo';
import type { I18nStringType } from '@domain/value-objects/i18n-string.vo';
import {
  type PluginSourceType,
  PluginUniqueIdSchema,
  type PluginUniqueIdType
} from '@domain/value-objects/plugin.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import { logUsecaseError, toUsecaseErrorLog } from '@usecase/log-error';
import type { UsecaseLogger } from '@usecase/logger.port';

import { assertPluginEngineCompatibility } from './plugin-engine-compatibility';
import { forEachPkgFile } from './plugin-pkg-files';
import { nonSystemSourceArgs } from './plugin-source';

export type PluginUploadUCDeps = {
  pluginPKGFileResolver: PluginPKGFilePort;
  pluginRepo: PluginRepoPort;
  logger: UsecaseLogger;
  serverVersion?: string;
};

type UploadedFileInput = {
  file: Readable;
  fileName?: string;
};

type Input = {
  source?: PluginSourceType;
  files: UploadedFileInput[];
};

type UploadFailure = {
  fileName?: string;
  reason: I18nStringType;
};

type Output = {
  plugins: PluginType[];
  failed?: UploadFailure[];
};

type UploadBatchContext = {
  deps: PluginUploadUCDeps;
  existingPendingPluginKeys: Set<string>;
  source: PluginSourceType;
};

const toPluginKey = (uniqueId: PluginUniqueIdType) =>
  `${uniqueId.pluginId}:${uniqueId.version}:${uniqueId.etag}`;

const destroyStream = (stream: Readable) => {
  if (stream.destroyed) return;
  stream.on('error', () => {});
  stream.destroy();
};

const rollbackPendingPlugins = async (
  { deps, existingPendingPluginKeys, source }: UploadBatchContext,
  uniqueIds: PluginUniqueIdType[]
) => {
  for (const uniqueId of uniqueIds) {
    if (existingPendingPluginKeys.has(toPluginKey(uniqueId))) continue;

    const [, err] = await deps.pluginRepo.deletePendingPlugin(
      uniqueId,
      ...nonSystemSourceArgs(source)
    );

    if (err) {
      deps.logger.warn('Failed to rollback pending plugin', {
        uniqueId,
        error: toUsecaseErrorLog(err)
      });
    }
  }
};

const uploadPendingPkg = async (
  ctx: UploadBatchContext,
  pkgFile: FileObject
): Promise<Result<PluginType>> => {
  const { deps, source } = ctx;
  const [parsed, parseErr] = await deps.pluginPKGFileResolver.parsePluginPkg(
    pkgFile,
    true,
    ...nonSystemSourceArgs(source)
  );
  deps.logger.debug('plugin info', {
    pluginId: parsed?.info.pluginId,
    version: parsed?.info.version
  });

  if (parseErr) {
    return failureResult(parseErr);
  }

  const [, compatErr] = assertPluginEngineCompatibility({
    plugin: parsed.info,
    serverVersion: deps.serverVersion
  });
  if (compatErr) {
    return failureResult(compatErr);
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
    await rollbackPendingPlugins(ctx, [uniqueId]);
    return failureResult(createErr);
  }

  return successResult(plugin);
};

const processUploadedFile = async (
  ctx: UploadBatchContext,
  uploadedFile: UploadedFileInput
): Promise<{ plugins: PluginType[]; failed: UploadFailure[] }> => {
  const { deps } = ctx;
  const plugins: PluginType[] = [];
  const failed: UploadFailure[] = [];

  const [memoryPkgFile, readErr] = await createMemoryFileObjectFromStream({
    file: uploadedFile.file,
    fileName: uploadedFile.fileName,
    contentType: 'application/zip'
  });

  if (readErr) {
    failed.push({
      fileName: uploadedFile.fileName,
      reason: readErr.reason
    });
    return { plugins, failed };
  }

  deps.logger.debug('memoryPkgFile', { metaData: memoryPkgFile.metaData });

  const [, extractErr] = await forEachPkgFile(
    deps.pluginPKGFileResolver,
    memoryPkgFile,
    async (pkgFileResult, entryFileName) => {
      const [pkgFile, entryErr] = pkgFileResult;
      if (entryErr) {
        failed.push({
          fileName: entryFileName,
          reason: entryErr.reason
        });
        return;
      }

      const { fileName, etag } = pkgFile.metaData;
      const [plugin, uploadErr] = await uploadPendingPkg(ctx, pkgFile);

      if (uploadErr) {
        failed.push({
          fileName,
          reason: uploadErr.reason
        });
        return;
      }

      deps.logger.info('Plugin uploaded successfully', {
        pluginId: plugin.pluginId,
        version: plugin.version,
        etag
      });

      plugins.push(plugin);
    }
  );

  if (extractErr) {
    failed.push({
      fileName: uploadedFile.fileName,
      reason: extractErr.reason
    });
  }

  return { plugins, failed };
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

    try {
      const [existingPendingPlugins, pendingErr] = await deps.pluginRepo.getPendingPluginIds(
        ...nonSystemSourceArgs(source)
      );
      if (pendingErr) {
        logUsecaseError(logger, 'Plugin Upload Pending List Error', pendingErr);
        return failureResult(
          { en: 'Failed to get pending plugin ids', 'zh-CN': '获取待确认插件列表失败' },
          pendingErr
        );
      }
      const existingPendingPluginKeys = new Set(existingPendingPlugins.map(toPluginKey));
      const ctx: UploadBatchContext = {
        deps,
        existingPendingPluginKeys,
        source
      };

      while (input.files.length > 0) {
        const uploadedFile = input.files.shift()!;
        if (!isSupportedPluginPackageFileName(uploadedFile.fileName)) {
          destroyStream(uploadedFile.file);
          failed.push({
            fileName: uploadedFile.fileName,
            reason: {
              en: 'Only .pkg and .zip plugin packages are supported',
              'zh-CN': '仅支持 .pkg 和 .zip 插件包'
            }
          });
          continue;
        }

        const fileResult = await processUploadedFile(ctx, uploadedFile);
        uploadedPlugins.push(...fileResult.plugins);
        failed.push(...fileResult.failed);
      }

      return successResult({
        plugins: uploadedPlugins,
        ...(failed.length ? { failed } : {})
      });
    } finally {
      while (input.files.length > 0) {
        destroyStream(input.files.shift()!.file);
      }
    }
  };
