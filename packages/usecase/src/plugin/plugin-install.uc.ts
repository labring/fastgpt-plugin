/**
 * Usecase Description
 * Description：Install the plugin from url
 * Version：v1.0.0
 * Author：FinleyGe
 */

import { isRunnablePluginType } from '@domain/entities/plugin.entity';
import type { PluginPKGFilePort } from '@domain/ports/plugin/plugin-pkg-file.port';
import type { PluginRepoPort } from '@domain/ports/plugin/plugin-repo.port';
import type { PluginRuntimeManagerPort } from '@domain/ports/plugin/plugin-runtime-manager.port';
import type { URLFileFetcherPort } from '@domain/ports/url-file-fetcher.port';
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
import {
  failureResult,
  type Result,
  type ResultFailure,
  successResult
} from '@domain/value-objects/result.vo';
import { toUsecaseErrorLog } from '@usecase/log-error';
import type { UsecaseLogger } from '@usecase/logger.port';

import { forEachPkgFile } from './plugin-pkg-files';
import {
  disableAndUnregisterReplacedPlugins,
  listReplacedActivePlugins
} from './plugin-replace-active';
import { optionalPluginSourceArgs } from './plugin-source';

/** Dependencies */
export type PluginInstallUCDeps = {
  urlFileFetcher: URLFileFetcherPort;
  pluginPKGFileResolver: PluginPKGFilePort;
  pluginRepo: PluginRepoPort;
  pluginRuntimeManager: PluginRuntimeManagerPort;
  logger: UsecaseLogger;
};

const DEFAULT_BATCH_DOWNLOAD_SIZE = 5;
// Direct URL installs have no prior pending state, so rollback marks the installation disabled (restored = true).
const ROLLBACK_TO_DISABLED_INSTALLATION = true;

/** Input Type*/
type Input = { urls: string[]; source?: PluginSourceType; batchDownloadSize?: number };

type InstallFailure = {
  url: string;
  reason: I18nStringType;
};

type DownloadedBatchItem =
  | {
      url: string;
      file: FileObject;
      err?: undefined;
    }
  | {
      url: string;
      err: ResultFailure;
      file?: undefined;
    };

type InstallDownloadedItemParams = {
  deps: PluginInstallUCDeps;
  item: DownloadedBatchItem;
  source: PluginSourceType;
};

const getDownloadedFileName = (url: string) => {
  try {
    return new URL(url).pathname.split('/').filter(Boolean).pop();
  } catch {
    return undefined;
  }
};

const downloadPluginFile = async (
  urlFileFetcher: URLFileFetcherPort,
  url: string
): Promise<Result<FileObject>> => {
  const [stream, fetchErr] = await urlFileFetcher.getFileStream(url);
  if (fetchErr) {
    return failureResult(fetchErr);
  }

  return createMemoryFileObjectFromStream({
    file: stream,
    fileName: getDownloadedFileName(url)
  });
};

const persistInstallPkg = async (
  deps: Pick<PluginInstallUCDeps, 'pluginPKGFileResolver' | 'pluginRepo'>,
  pkgFile: FileObject,
  source: PluginSourceType
) => {
  const [parsed, parseErr] = await deps.pluginPKGFileResolver.parsePluginPkg(
    pkgFile,
    false,
    ...optionalPluginSourceArgs(source)
  );
  if (parseErr) {
    return failureResult(parseErr);
  }

  const uniqueId = PluginUniqueIdSchema.parse(parsed.info);
  const [replacedPlugins, replacedErr] = await listReplacedActivePlugins(deps.pluginRepo, uniqueId);
  if (replacedErr) {
    return failureResult(replacedErr);
  }

  const [createResult, createErr] = await deps.pluginRepo.createPlugin({
    files: parsed.files,
    plugin: parsed.info,
    source,
    pending: false
  });
  if (createErr) {
    return failureResult(createErr);
  }

  return successResult({
    uniqueId,
    pluginType: parsed.info.type,
    runtimeRegistrationRequired: createResult.runtimeRegistrationRequired,
    replacedInstallationIds: createResult.replacedInstallationIds,
    replacedPlugins
  });
};

const rollbackFailedInstall = async (
  deps: Pick<PluginInstallUCDeps, 'pluginRepo' | 'logger'>,
  {
    uniqueId,
    source,
    replacedInstallationIds
  }: {
    uniqueId: PluginUniqueIdType;
    source: PluginSourceType;
    replacedInstallationIds?: PluginUniqueIdType[];
  }
) => {
  const [, rollbackErr] = await deps.pluginRepo.rollbackPluginConfirmation(
    uniqueId,
    source,
    replacedInstallationIds,
    ROLLBACK_TO_DISABLED_INSTALLATION
  );
  if (rollbackErr) {
    deps.logger.error('Plugin Install Rollback Error', {
      uniqueId,
      error: toUsecaseErrorLog(rollbackErr)
    });
  }
};

const installDownloadedItem = async ({
  deps,
  item,
  source
}: InstallDownloadedItemParams): Promise<{
  installed: PluginUniqueIdType[];
  failedDownload?: InstallFailure;
  failedInstalls: InstallFailure[];
}> => {
  const { url } = item;
  if (item.err) {
    return {
      installed: [],
      failedDownload: {
        url,
        reason: {
          en: `Download failed:${item.err.reason.en}`,
          'zh-CN': `下载失败:${item.err.reason['zh-CN']}`
        }
      },
      failedInstalls: []
    };
  }

  const installed: PluginUniqueIdType[] = [];
  const failedInstalls: InstallFailure[] = [];

  const [, extractErr] = await forEachPkgFile(
    deps.pluginPKGFileResolver,
    item.file,
    async (pkgFileResult) => {
      const [pkgFile, entryErr] = pkgFileResult;
      if (entryErr) {
        failedInstalls.push({
          url,
          reason: entryErr.reason
        });
        return;
      }

      const [persisted, persistErr] = await persistInstallPkg(
        { pluginPKGFileResolver: deps.pluginPKGFileResolver, pluginRepo: deps.pluginRepo },
        pkgFile,
        source
      );

      if (persistErr) {
        failedInstalls.push({
          url,
          reason: persistErr.reason
        });
        return;
      }

      const {
        uniqueId,
        pluginType,
        runtimeRegistrationRequired,
        replacedInstallationIds,
        replacedPlugins
      } = persisted;

      if (isRunnablePluginType(pluginType)) {
        if (runtimeRegistrationRequired) {
          const [, registerErr] = await deps.pluginRuntimeManager.register(uniqueId);

          if (registerErr) {
            await rollbackFailedInstall(deps, {
              uniqueId,
              source,
              replacedInstallationIds
            });

            failedInstalls.push({
              url,
              reason: registerErr.reason
            });
            return;
          }
        }

        const [, replaceErr] = await disableAndUnregisterReplacedPlugins({
          pluginRepo: deps.pluginRepo,
          pluginRuntimeManager: deps.pluginRuntimeManager,
          logger: deps.logger,
          replacementUniqueId: uniqueId,
          replacedPlugins
        });

        if (replaceErr) {
          failedInstalls.push({
            url,
            reason: replaceErr.reason
          });
          return;
        }
      }

      installed.push(uniqueId);
    }
  );

  if (extractErr) {
    failedInstalls.push({
      url,
      reason: extractErr.reason
    });
  }

  return { installed, failedInstalls };
};

/** Output Type */
type Output = Promise<
  Result<{
    installed?: { pluginId: string; version: string; etag: string }[];
    failed?: InstallFailure[];
  }>
>;

export const makePluginInstallUC =
  (deps: PluginInstallUCDeps) =>
  async (input: Input): Output => {
    deps.logger.debug('plugin install', { input });
    const source = input.source ?? 'system';
    const rawBatchSize = input.batchDownloadSize ?? DEFAULT_BATCH_DOWNLOAD_SIZE;
    const batchSize = Number.isFinite(rawBatchSize)
      ? Math.max(1, Math.floor(rawBatchSize))
      : DEFAULT_BATCH_DOWNLOAD_SIZE;

    const installed: PluginUniqueIdType[] = [];
    const failedDownloads: InstallFailure[] = [];
    const failedInstalls: InstallFailure[] = [];

    for (let offset = 0; offset < input.urls.length; offset += batchSize) {
      const urlBatch = input.urls.slice(offset, offset + batchSize);
      const downloadedBatch: DownloadedBatchItem[] = await Promise.all(
        urlBatch.map(async (url): Promise<DownloadedBatchItem> => {
          const [file, downloadErr] = await downloadPluginFile(deps.urlFileFetcher, url);
          if (downloadErr) {
            return { url, err: downloadErr };
          }
          return { url, file };
        })
      );

      while (downloadedBatch.length > 0) {
        const itemResult = await installDownloadedItem({
          deps,
          item: downloadedBatch.shift()!,
          source
        });
        installed.push(...itemResult.installed);
        if (itemResult.failedDownload) {
          failedDownloads.push(itemResult.failedDownload);
        }
        failedInstalls.push(...itemResult.failedInstalls);
      }
    }

    const failed = [...failedDownloads, ...failedInstalls];

    deps.logger.debug('plugin install', {
      failed,
      installedCount: installed.length
    });
    if (failed.length) return successResult({ failed, installed }); // partial success

    // fully success
    return successResult({ installed });
  };
