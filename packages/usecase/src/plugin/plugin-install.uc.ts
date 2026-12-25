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
import type { FileObject } from '@domain/value-objects/file/file-object.vo';
import { createMemoryFileObjectFromStream } from '@domain/value-objects/file/memory-file-object';
import type { I18nStringType } from '@domain/value-objects/i18n-string.vo';
import {
  type PluginSourceType,
  PluginUniqueIdSchema,
  type PluginUniqueIdType
} from '@domain/value-objects/plugin.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import type { UsecaseLogger } from '@usecase/logger.port';

import { assertPluginEngineCompatibility } from './plugin-engine-compatibility';
import { forEachPkgFile } from './plugin-pkg-files';
import {
  disableAndUnregisterReplacedPlugins,
  listActivePluginsForReplacement,
  removeIncompatibleActivePluginVersions,
  rollbackFailedPluginActivation
} from './plugin-replace-active';
import { nonSystemSourceArgs } from './plugin-source';

/** Dependencies */
export type PluginInstallUCDeps = {
  urlFileFetcher: URLFileFetcherPort;
  pluginPKGFileResolver: PluginPKGFilePort;
  pluginRepo: PluginRepoPort;
  pluginRuntimeManager: PluginRuntimeManagerPort;
  logger: UsecaseLogger;
  serverVersion?: string;
};

const DEFAULT_BATCH_DOWNLOAD_SIZE = 5;

/** Input Type*/
type Input = { urls: string[]; source?: PluginSourceType; batchDownloadSize?: number };

type InstallFailure = {
  url: string;
  reason: I18nStringType;
};

type DownloadedBatchItem = {
  url: string;
  result: Result<FileObject>;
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
  deps: Pick<PluginInstallUCDeps, 'pluginPKGFileResolver' | 'pluginRepo' | 'serverVersion'>,
  pkgFile: FileObject,
  source: PluginSourceType
) => {
  const [parsed, parseErr] = await deps.pluginPKGFileResolver.parsePluginPkg(
    pkgFile,
    false,
    ...nonSystemSourceArgs(source)
  );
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

  const uniqueId = PluginUniqueIdSchema.parse(parsed.info);
  const [replacementPlan, replacedErr] = await listActivePluginsForReplacement(
    deps.pluginRepo,
    uniqueId,
    deps.serverVersion
  );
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
    replacedPlugins: replacementPlan.replacedPlugins,
    incompatibleVersions: replacementPlan.incompatibleVersions
  });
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
  const { url, result } = item;
  const [downloadedFile, downloadErr] = result;
  if (downloadErr) {
    return {
      installed: [],
      failedDownload: {
        url,
        reason: {
          en: `Download failed:${downloadErr.reason.en}`,
          'zh-CN': `下载失败:${downloadErr.reason['zh-CN']}`
        }
      },
      failedInstalls: []
    };
  }

  const installed: PluginUniqueIdType[] = [];
  const failedInstalls: InstallFailure[] = [];

  const [, extractErr] = await forEachPkgFile(
    deps.pluginPKGFileResolver,
    downloadedFile,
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
        {
          pluginPKGFileResolver: deps.pluginPKGFileResolver,
          pluginRepo: deps.pluginRepo,
          serverVersion: deps.serverVersion
        },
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
        replacedPlugins,
        incompatibleVersions
      } = persisted;

      if (isRunnablePluginType(pluginType)) {
        if (runtimeRegistrationRequired) {
          const [, registerErr] = await deps.pluginRuntimeManager.register(uniqueId);

          if (registerErr) {
            await rollbackFailedPluginActivation(deps, {
              uniqueId,
              source,
              replacedInstallationIds,
              rollbackStatus: 'disabled',
              logMessage: 'Plugin Install Rollback Error'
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

        const [, removeIncompatErr] = await removeIncompatibleActivePluginVersions({
          pluginRepo: deps.pluginRepo,
          pluginRuntimeManager: deps.pluginRuntimeManager,
          logger: deps.logger,
          pluginId: uniqueId.pluginId,
          source,
          incompatibleVersions,
          serverVersion: deps.serverVersion
        });

        if (removeIncompatErr) {
          failedInstalls.push({
            url,
            reason: removeIncompatErr.reason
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
        urlBatch.map(async (url): Promise<DownloadedBatchItem> => ({
          url,
          result: await downloadPluginFile(deps.urlFileFetcher, url)
        }))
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
