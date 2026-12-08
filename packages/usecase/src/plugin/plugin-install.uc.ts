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
import { type Result, type ResultFailure, successResult } from '@domain/value-objects/result.vo';
import type { UsecaseLogger } from '@usecase/logger.port';

import {
  disableAndUnregisterReplacedPlugins,
  listReplacedActivePlugins
} from './plugin-replace-active';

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
      err: ResultFailure;
      file?: undefined;
    };

const isZipFile = (file: FileObject) => file.metaData.fileName.toLowerCase().endsWith('.zip');

const resolveNextDownloadedPkgFiles = async (
  pluginPKGFileResolver: PluginPKGFilePort,
  downloadedBatch: DownloadedBatchItem[]
) => {
  const item = downloadedBatch.shift()!;
  if (item.err) {
    return {
      stage: 'download' as const,
      url: item.url,
      err: item.err
    };
  }

  const { url, file } = item;
  if (!isZipFile(file)) {
    return {
      stage: 'ok' as const,
      url,
      pkgFiles: [file]
    };
  }

  const [extractedPkgFiles, extractErr] = await pluginPKGFileResolver.parsePluginZipFiles(file);
  if (extractErr) {
    return {
      stage: 'extract' as const,
      url,
      err: extractErr
    };
  }

  return {
    stage: 'ok' as const,
    url,
    pkgFiles: [...extractedPkgFiles]
  };
};

const parseNextInstallPkg = async (
  pluginPKGFileResolver: PluginPKGFilePort,
  pkgFiles: FileObject[],
  source: PluginSourceType
) => {
  const pkgFile = pkgFiles.shift()!;
  return pluginPKGFileResolver.parsePluginPkg(
    pkgFile,
    false,
    ...(source === 'system' ? ([] as const) : ([source] as const))
  );
};

const persistNextInstallPkg = async (
  deps: Pick<PluginInstallUCDeps, 'pluginPKGFileResolver' | 'pluginRepo'>,
  pkgFiles: FileObject[],
  source: PluginSourceType
) => {
  const [parsed, parseErr] = await parseNextInstallPkg(
    deps.pluginPKGFileResolver,
    pkgFiles,
    source
  );
  if (parseErr) {
    return { err: parseErr };
  }

  const uniqueId = PluginUniqueIdSchema.parse(parsed.info);
  const [replacedPlugins, replacedErr] = await listReplacedActivePlugins(deps.pluginRepo, uniqueId);
  if (replacedErr) {
    return { err: replacedErr };
  }

  const [createResult, createErr] = await deps.pluginRepo.createPlugin({
    files: parsed.files,
    plugin: parsed.info,
    source,
    pending: false
  });
  if (createErr) {
    return { err: createErr };
  }

  return {
    uniqueId,
    pluginType: parsed.info.type,
    runtimeRegistrationRequired: createResult.runtimeRegistrationRequired,
    replacedPlugins
  };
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
        const resolved = await resolveNextDownloadedPkgFiles(
          pluginPKGFileResolver,
          downloadedBatch
        );

        if (resolved.stage === 'download') {
          failedDownloads.push({
            url: resolved.url,
            reason: {
              en: `Download failed:` + resolved.err.reason.en,
              'zh-CN': `下载失败:` + resolved.err.reason['zh-CN']
            }
          });
          continue;
        }

        if (resolved.stage === 'extract') {
          failedInstalls.push({
            url: resolved.url,
            reason: resolved.err.reason
          });
          continue;
        }

        const { url, pkgFiles } = resolved;

        while (pkgFiles.length > 0) {
          const persisted = await persistNextInstallPkg(
            { pluginPKGFileResolver, pluginRepo },
            pkgFiles,
            source
          );

          if (persisted.err) {
            failedInstalls.push({
              url,
              reason: persisted.err.reason
            });
            continue;
          }

          const { uniqueId, pluginType, runtimeRegistrationRequired, replacedPlugins } = persisted;

          if (isRunnablePluginType(pluginType)) {
            if (runtimeRegistrationRequired) {
              const [, registerErr] = await pluginRuntimeManager.register(uniqueId);

              if (registerErr) {
                failedInstalls.push({
                  url,
                  reason: registerErr.reason
                });
                continue;
              }
            }

            const [, replaceErr] = await disableAndUnregisterReplacedPlugins({
              pluginRepo,
              pluginRuntimeManager,
              logger,
              replacementUniqueId: uniqueId,
              replacedPlugins
            });

            if (replaceErr) {
              failedInstalls.push({
                url,
                reason: replaceErr.reason
              });
              continue;
            }
          }

          installed.push(uniqueId);
        }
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
