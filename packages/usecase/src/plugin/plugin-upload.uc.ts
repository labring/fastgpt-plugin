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
  uploadedFile: Input['files'][number],
  isZip: boolean
) => {
  const [memoryPkgFile, readErr] = await createMemoryFileObjectFromStream({
    file: uploadedFile.file,
    fileName: uploadedFile.fileName,
    contentType: 'application/zip'
  });

  if (readErr) {
    return {
      fileName: uploadedFile.fileName,
      err: readErr
    };
  }

  deps.logger.debug('memoryPkgFile', { metaData: memoryPkgFile.metaData });

  if (!isZip) {
    return {
      pkgFiles: [memoryPkgFile]
    };
  }

  const zipFileName = memoryPkgFile.metaData.fileName;
  const [extractedPkgFiles, extractErr] =
    await deps.pluginPKGFileResolver.parsePluginZipFiles(memoryPkgFile);

  if (extractErr) {
    return {
      fileName: zipFileName,
      err: extractErr
    };
  }

  return {
    pkgFiles: [...extractedPkgFiles]
  };
};

const parseNextUploadPkg = async (
  deps: Pick<PluginUploadUCDeps, 'logger' | 'pluginPKGFileResolver'>,
  pkgFiles: FileObject[],
  source: PluginSourceType
) => {
  const pkgFile = pkgFiles.shift()!;
  const meta = {
    fileName: pkgFile.metaData.fileName,
    etag: pkgFile.metaData.etag
  };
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
    return { meta, parseErr };
  }

  return { meta, parsed };
};

const createNextUploadPlugin = async (
  deps: Pick<PluginUploadUCDeps, 'logger' | 'pluginPKGFileResolver' | 'pluginRepo'>,
  pkgFiles: FileObject[],
  source: PluginSourceType
) => {
  const parseOutcome = await parseNextUploadPkg(deps, pkgFiles, source);
  if (parseOutcome.parseErr) {
    return {
      stage: 'parse' as const,
      meta: parseOutcome.meta,
      err: parseOutcome.parseErr
    };
  }

  const plugin = parseOutcome.parsed.info;
  const uniqueId = PluginUniqueIdSchema.parse(plugin);
  const [, createErr] = await deps.pluginRepo.createPlugin({
    files: parseOutcome.parsed.files,
    plugin,
    pending: true,
    ...(source === 'system' ? {} : { source })
  });

  if (createErr) {
    return {
      stage: 'create' as const,
      meta: parseOutcome.meta,
      uniqueId,
      err: createErr
    };
  }

  return {
    stage: 'ok' as const,
    meta: parseOutcome.meta,
    plugin
  };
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
      const isZip = normalizedFileName.endsWith('.zip');

      if (!isPkg && !isZip) {
        uploadedFile.file.on('error', () => {});
        uploadedFile.file.destroy();
        addFailure(failed, uploadedFile.fileName, {
          en: 'Only .pkg and .zip plugin packages are supported',
          'zh-CN': '仅支持 .pkg 和 .zip 插件包'
        });
        continue;
      }

      const loaded = await loadUploadedPkgFiles(deps, uploadedFile, isZip);
      if (loaded.err) {
        addFailure(failed, loaded.fileName, loaded.err.reason);
        continue;
      }

      const pkgFiles = loaded.pkgFiles;

      while (pkgFiles.length > 0) {
        const result = await createNextUploadPlugin(deps, pkgFiles, source);

        if (result.stage === 'parse') {
          addFailure(failed, result.meta.fileName, result.err.reason);
          continue;
        }

        if (result.stage === 'create') {
          await rollbackPendingPlugins(deps, [result.uniqueId], existingPendingPluginKeys, source);
          addFailure(failed, result.meta.fileName, result.err.reason);
          continue;
        }

        logger.info('Plugin uploaded successfully', {
          pluginId: result.plugin.pluginId,
          version: result.plugin.version,
          etag: result.meta.etag
        });

        uploadedPlugins.push(result.plugin);
      }
    }

    return successResult({
      plugins: uploadedPlugins,
      ...(failed.length ? { failed } : {})
    });
  };
