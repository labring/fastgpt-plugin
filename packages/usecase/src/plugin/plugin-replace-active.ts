import { isRunnablePluginType, type PluginType } from '@domain/entities/plugin.entity';
import type {
  PluginRepoPort,
  PluginRollbackActivationInputType
} from '@domain/ports/plugin/plugin-repo.port';
import type { PluginRuntimeManagerPort } from '@domain/ports/plugin/plugin-runtime-manager.port';
import { PluginUniqueIdSchema, type PluginUniqueIdType } from '@domain/value-objects/plugin.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import { logUsecaseErrorEntry, toUsecaseErrorLog } from '@usecase/log-error';
import type { UsecaseLogger } from '@usecase/logger.port';

export const listReplacedActivePlugins = async (
  pluginRepo: PluginRepoPort,
  uniqueId: PluginUniqueIdType
): Promise<Result<PluginType[]>> => {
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

  return successResult(
    activePlugins.filter(
      (plugin) =>
        plugin.pluginId === uniqueId.pluginId &&
        plugin.version === uniqueId.version &&
        plugin.etag !== uniqueId.etag
    )
  );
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
    logUsecaseErrorEntry(deps.logger, 'Plugin Replace Active Disable Error', failure, {
      replacedPluginIds,
      error: toUsecaseErrorLog(failure)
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
      .map(async (uniqueId) => {
        try {
          const [, unregisterErr] = await deps.pluginRuntimeManager.unregister(uniqueId, {
            replacementUniqueId: deps.replacementUniqueId
          });
          if (unregisterErr) {
            logUsecaseErrorEntry(
              deps.logger,
              'Failed to unregister replaced plugin runtime',
              unregisterErr,
              {
                pluginId: uniqueId.pluginId,
                version: uniqueId.version,
                etag: uniqueId.etag,
                error: toUsecaseErrorLog(unregisterErr)
              }
            );
          }
        } catch (error) {
          logUsecaseErrorEntry(
            deps.logger,
            'Failed to unregister replaced plugin runtime',
            error,
            {
              pluginId: uniqueId.pluginId,
              version: uniqueId.version,
              etag: uniqueId.etag,
              error
            }
          );
        }
      })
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
    logUsecaseErrorEntry(deps.logger, logMessage, rollbackErr, {
      uniqueId: rollbackInput.uniqueId,
      error: toUsecaseErrorLog(rollbackErr)
    });
  }
};
