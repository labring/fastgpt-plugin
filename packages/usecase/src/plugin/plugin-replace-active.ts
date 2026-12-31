import { isRunnablePluginType, type PluginType } from '@domain/entities/plugin.entity';
import type {
  PluginRepoPort,
  PluginRollbackActivationInputType
} from '@domain/ports/plugin/plugin-repo.port';
import type { PluginRuntimeManagerPort } from '@domain/ports/plugin/plugin-runtime-manager.port';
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
import { logUsecaseNestedError } from '@usecase/log-error';
import type { UsecaseLogger } from '@usecase/logger.port';
import { unregisterPluginRuntimeBestEffort } from '@usecase/plugin/plugin-runtime';

import { assertPluginEngineCompatibility } from './plugin-engine-compatibility';

const PLUGIN_NOT_FOUND_MESSAGE = 'Plugin not found';

/**
 * 判断删除安装关系失败是否由并发删除导致的 "Plugin not found"：
 * 既兼容直接返回 `Plugin not found` 的失败，也兼容 `PluginRepo.deletePluginInstallation`
 * 将 `new Error('Plugin not found')` 包装到 `error.cause` 链中的真实失败结构。
 */
const isPluginNotFoundFailure = (failure: ResultFailure): boolean => {
  if (
    failure.reason.en === PLUGIN_NOT_FOUND_MESSAGE ||
    failure.message === PLUGIN_NOT_FOUND_MESSAGE
  ) {
    return true;
  }

  const visited = new Set<unknown>();
  let current: unknown = failure.error;
  while (current !== undefined && current !== null && !visited.has(current)) {
    visited.add(current);
    if (typeof current === 'string') {
      return current === PLUGIN_NOT_FOUND_MESSAGE;
    }
    if (current instanceof Error) {
      if (current.message === PLUGIN_NOT_FOUND_MESSAGE) {
        return true;
      }
      current = current.cause;
      continue;
    }
    break;
  }

  return false;
};

export type ActivePluginsReplacementPlan = {
  replacedPlugins: PluginType[];
  incompatibleVersions: string[];
};

/**
 * 一次读取 active 插件并拆分为：
 * - `replacedPlugins`：同 `pluginId` + 同 `version` + 不同 `etag` 的覆盖替换项（保留多版本共存）；
 * - `incompatibleVersions`：同 `pluginId` + 其他版本且不满足当前 `serverVersion` 兼容范围的旧版本，
 *   供更新/安装兼容版本成功后按 `source` 自动清理。
 */
export const listActivePluginsForReplacement = async (
  pluginRepo: PluginRepoPort,
  uniqueId: PluginUniqueIdType,
  serverVersion?: string
): Promise<Result<ActivePluginsReplacementPlan>> => {
  const [activePlugins, activeErr] = await pluginRepo.listActive();

  if (activeErr) {
    return failureResult(
      {
        en: 'Failed to get active plugins',
        'zh-CN': '获取 active 插件失败'
      },
      activeErr
    );
  }

  const replacedPlugins = activePlugins.filter(
    (plugin) =>
      plugin.pluginId === uniqueId.pluginId &&
      plugin.version === uniqueId.version &&
      plugin.etag !== uniqueId.etag
  );

  const incompatibleVersions = serverVersion
    ? Array.from(
        new Set(
          activePlugins
            .filter((plugin) => {
              if (plugin.pluginId !== uniqueId.pluginId || plugin.version === uniqueId.version) {
                return false;
              }
              const [, compatErr] = assertPluginEngineCompatibility({
                plugin,
                serverVersion
              });
              return Boolean(compatErr);
            })
            .map((plugin) => plugin.version)
        )
      )
    : [];

  return successResult({
    replacedPlugins,
    incompatibleVersions
  });
};

export const listReplacedActivePlugins = async (
  pluginRepo: PluginRepoPort,
  uniqueId: PluginUniqueIdType
): Promise<Result<PluginType[]>> => {
  const [plan, err] = await listActivePluginsForReplacement(pluginRepo, uniqueId);
  if (err) {
    return failureResult(err);
  }
  return successResult(plan.replacedPlugins);
};

/**
 * 在兼容版本成功安装/确认后，仅清理当前 `source` 下同一 `pluginId` 仍处于 active 但与当前
 * `serverVersion` 不兼容的旧版本，保留其他兼容版本以维持多版本共存设计。
 */
export const removeIncompatibleActivePluginVersions = async (deps: {
  pluginRepo: PluginRepoPort;
  pluginRuntimeManager: PluginRuntimeManagerPort;
  logger: UsecaseLogger;
  pluginId: string;
  source: PluginSourceType;
  incompatibleVersions: string[];
  serverVersion?: string;
}): Promise<Result<{ removedVersions: string[] }>> => {
  if (
    deps.incompatibleVersions.length === 0 ||
    typeof deps.pluginRepo.deletePluginInstallation !== 'function'
  ) {
    return successResult({ removedVersions: [] });
  }

  let targetVersions = deps.incompatibleVersions;
  if (typeof deps.pluginRepo.listVersions === 'function') {
    const [sourceVersions, versionsErr] = await deps.pluginRepo.listVersions({
      pluginId: deps.pluginId,
      source: deps.source
    });

    if (versionsErr) {
      logUsecaseNestedError(
        deps.logger,
        'Plugin Remove Incompatible List Versions Error',
        versionsErr,
        {
          pluginId: deps.pluginId,
          source: deps.source
        }
      );
      return failureResult(
        {
          en: 'Failed to inspect incompatible plugin versions',
          'zh-CN': '查询不兼容插件版本失败'
        },
        versionsErr
      );
    }

    const activeVersionSet = new Set(sourceVersions.map((item) => item.version));
    targetVersions = deps.incompatibleVersions.filter((version) => activeVersionSet.has(version));
  }

  if (targetVersions.length === 0) {
    return successResult({ removedVersions: [] });
  }

  const removedVersions: string[] = [];
  for (const version of targetVersions) {
    const [deleteResult, deleteErr] = await deps.pluginRepo.deletePluginInstallation({
      pluginId: deps.pluginId,
      source: deps.source,
      version,
      scope: 'version'
    });

    if (deleteErr) {
      if (isPluginNotFoundFailure(deleteErr)) {
        continue;
      }

      logUsecaseNestedError(deps.logger, 'Plugin Remove Incompatible Version Error', deleteErr, {
        pluginId: deps.pluginId,
        source: deps.source,
        version
      });
      return failureResult(
        {
          en: `Failed to remove incompatible plugin version ${deps.pluginId}@${version}`,
          'zh-CN': `移除不兼容插件版本 ${deps.pluginId}@${version} 失败`
        },
        deleteErr
      );
    }

    removedVersions.push(version);
    deps.logger.info('Removed incompatible active plugin version on update', {
      pluginId: deps.pluginId,
      source: deps.source,
      removedVersion: version,
      serverVersion: deps.serverVersion
    });

    for (const { plugin, disabled } of deleteResult.plugins) {
      if (!disabled || !isRunnablePluginType(plugin.type)) continue;
      const uniqueId = PluginUniqueIdSchema.parse(plugin);
      await unregisterPluginRuntimeBestEffort(
        {
          pluginRuntimeManager: deps.pluginRuntimeManager,
          logger: deps.logger
        },
        {
          uniqueId,
          logMessage: 'Failed to unregister removed incompatible plugin runtime',
          context: { source: deps.source }
        }
      );
    }
  }

  return successResult({ removedVersions });
};

export const disableAndUnregisterReplacedPlugins = async (deps: {
  pluginRepo: PluginRepoPort;
  pluginRuntimeManager: PluginRuntimeManagerPort;
  logger: UsecaseLogger;
  replacementUniqueId?: PluginUniqueIdType;
  replacedPlugins: PluginType[];
}): Promise<Result> => {
  const replacedPluginIds = deps.replacedPlugins.map((plugin) =>
    PluginUniqueIdSchema.parse(plugin)
  );
  const replacedRunnablePluginIds = deps.replacedPlugins
    .filter((plugin) => isRunnablePluginType(plugin.type))
    .map((plugin) => PluginUniqueIdSchema.parse(plugin));

  const [disableResult, disableErr] = await deps.pluginRepo.disableUnreferencedPlugins(
    replacedPluginIds
  );

  if (disableErr) {
    const failure = failureResult(
      {
        en: 'Failed to disable replaced plugins',
        'zh-CN': '禁用被替换插件失败'
      },
      disableErr
    )[1]!;
    logUsecaseNestedError(deps.logger, 'Plugin Replace Active Disable Error', failure, {
      replacedPluginIds
    });
    return [null, failure];
  }

  const disabledKeys = new Set(
    (disableResult?.plugins ?? []).map(
      ({ pluginId, version, etag }) => `${pluginId}:${version}:${etag}`
    )
  );

  await Promise.all(
    replacedRunnablePluginIds
      .filter((uniqueId) =>
        disabledKeys.has(`${uniqueId.pluginId}:${uniqueId.version}:${uniqueId.etag}`)
      )
      .map((uniqueId) =>
        unregisterPluginRuntimeBestEffort(
          {
            pluginRuntimeManager: deps.pluginRuntimeManager,
            logger: deps.logger
          },
          {
            uniqueId,
            options: {
              replacementUniqueId: deps.replacementUniqueId
            },
            logMessage: 'Failed to unregister replaced plugin runtime'
          }
        )
      )
  );

  return successResult({});
};

export const rollbackFailedPluginActivation = async (
  deps: {
    pluginRepo: PluginRepoPort;
    logger: UsecaseLogger;
  },
  input: PluginRollbackActivationInputType & { logMessage: string }
): Promise<void> => {
  if (typeof deps.pluginRepo.rollbackPluginActivation !== 'function') {
    return;
  }

  const { logMessage, ...rollbackInput } = input;
  const [, rollbackErr] = await deps.pluginRepo.rollbackPluginActivation(rollbackInput);
  if (rollbackErr) {
    logUsecaseNestedError(deps.logger, logMessage, rollbackErr, {
      uniqueId: rollbackInput.uniqueId
    });
  }
};
