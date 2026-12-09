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

import { forEachPkgFile, optionalPluginSourceArgs } from './plugin-pkg-files';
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
type Input = { urls: string[]; source?: PluginSourceType };

type InstallFailure = {
  url: string;
  reason: I18nStringType;
};

type InstallFromUrlParams = {
  deps: PluginInstallUCDeps;
  url: string;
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
    replacedPlugins
  });
};

const installFromUrl = async ({
  deps,
  url,
  source
}: InstallFromUrlParams): Promise<{
  installed: PluginUniqueIdType[];
  failedDownload?: InstallFailure;
  failedInstalls: InstallFailure[];
}> => {
  const [downloadedFile, downloadErr] = await downloadPluginFile(deps.urlFileFetcher, url);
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

    const installed: PluginUniqueIdType[] = [];
    const failedDownloads: InstallFailure[] = [];
    const failedInstalls: InstallFailure[] = [];

    for (const url of input.urls) {
      const itemResult = await installFromUrl({ deps, url, source });
      installed.push(...itemResult.installed);
      if (itemResult.failedDownload) {
        failedDownloads.push(itemResult.failedDownload);
      }
      failedInstalls.push(...itemResult.failedInstalls);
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
