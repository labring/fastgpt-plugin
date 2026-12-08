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
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import type { UsecaseLogger } from '@usecase/logger.port';

import {
  disableAndUnregisterReplacedPlugins,
  listReplacedActivePlugins
} from './plugin-replace-active';
import { forEachPkgFile } from './resolve-pkg-files';

/** Dependencies */
export type PluginInstallUCDeps = {
  urlFileFetcher: URLFileFetcherPort;
  pluginPKGFileResolver: PluginPKGFilePort;
  pluginRepo: PluginRepoPort;
  pluginRuntimeManager: PluginRuntimeManagerPort;
  logger: UsecaseLogger;
};

/** Input Type*/
type Input = { urls: string[]; source?: PluginSourceType; batchDownloadSize: number };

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
      err: { reason: I18nStringType };
      file?: undefined;
    };

const persistInstallPkg = async (
  deps: Pick<PluginInstallUCDeps, 'pluginPKGFileResolver' | 'pluginRepo'>,
  pkgFile: FileObject,
  source: PluginSourceType
) => {
  const [parsed, parseErr] = await deps.pluginPKGFileResolver.parsePluginPkg(
    pkgFile,
    false,
    ...(source === 'system' ? ([] as const) : ([source] as const))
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
    replacedPlugins
  });
};

const installDownloadedItem = async (
  deps: Pick<
    PluginInstallUCDeps,
    'pluginPKGFileResolver' | 'pluginRepo' | 'pluginRuntimeManager' | 'logger'
  >,
  item: DownloadedBatchItem,
  source: PluginSourceType,
  installed: PluginUniqueIdType[],
  failedDownloads: InstallFailure[],
  failedInstalls: InstallFailure[]
) => {
  const { url } = item;
  if (item.err) {
    failedDownloads.push({
      url,
      reason: {
        en: `Download failed:` + item.err.reason.en,
        'zh-CN': `下载失败:` + item.err.reason['zh-CN']
      }
    });
    return;
  }

  const [, extractErr] = await forEachPkgFile(
    deps.pluginPKGFileResolver,
    item.file,
    async (pkgFile) => {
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

      const { uniqueId, pluginType, runtimeRegistrationRequired, replacedPlugins } = persisted;

      if (isRunnablePluginType(pluginType)) {
        if (runtimeRegistrationRequired) {
          const [, registerErr] = await deps.pluginRuntimeManager.register(uniqueId);

          if (registerErr) {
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
};

/** Output Type */
type Output = Promise<
  Result<{
    installed?: { pluginId: string; version: string; etag: string }[];
    failed?: InstallFailure[];
  }>
>;

export const makePluginInstallUC =
  ({
    urlFileFetcher,
    pluginPKGFileResolver,
    pluginRepo,
    pluginRuntimeManager,
    logger
  }: PluginInstallUCDeps) =>
  async (input: Input): Output => {
    logger.debug('plugin install', { input });
    const source = input.source ?? 'system';
    const batchSize = Math.max(1, Math.floor(input.batchDownloadSize) || 1);

    const getDownloadedFileName = (url: string) => {
      try {
        const fileName = new URL(url).pathname.split('/').filter(Boolean).pop();
        return fileName;
      } catch {
        return undefined;
      }
    };

    const installed: PluginUniqueIdType[] = [];
    const failedDownloads: InstallFailure[] = [];
    const failedInstalls: InstallFailure[] = [];

    for (let offset = 0; offset < input.urls.length; offset += batchSize) {
      const urlBatch = input.urls.slice(offset, offset + batchSize);
      const downloadedBatch = await Promise.all(
        urlBatch.map(async (url) => {
          const [stream, err] = await urlFileFetcher.getFileStream(url);
          if (err) {
            return {
              err,
              url
            };
          }

          const [file, readErr] = await createMemoryFileObjectFromStream({
            file: stream,
            fileName: getDownloadedFileName(url)
          });
          if (readErr) {
            return {
              err: readErr,
              url
            };
          }

          return {
            file,
            url
          };
        })
      );

      while (downloadedBatch.length > 0) {
        await installDownloadedItem(
          { pluginPKGFileResolver, pluginRepo, pluginRuntimeManager, logger },
          downloadedBatch.shift()!,
          source,
          installed,
          failedDownloads,
          failedInstalls
        );
      }
    }

    const failed = [...failedDownloads, ...failedInstalls];

    logger.debug('plugin install', {
      failed,
      installedCount: installed.length
    });
    if (failed.length) return successResult({ failed, installed }); // partial success

    // fully success
    return successResult({ installed });
  };
