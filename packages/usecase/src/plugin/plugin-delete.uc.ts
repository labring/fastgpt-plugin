import { isRunnablePluginType } from '@domain/entities/plugin.entity';
import type {
  PluginDeleteInputType,
  PluginRepoPort
} from '@domain/ports/plugin/plugin-repo.port';
import type { PluginRuntimeManagerPort } from '@domain/ports/plugin/plugin-runtime-manager.port';
import { PluginUniqueIdSchema } from '@domain/value-objects/plugin.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import { logUsecaseNestedError } from '@usecase/log-error';
import type { UsecaseLogger } from '@usecase/logger.port';
import { unregisterPluginRuntimeBestEffort } from '@usecase/plugin/plugin-runtime';

export type PluginDeleteUCDeps = {
  pluginRepo: PluginRepoPort;
  pluginRuntimeManager: PluginRuntimeManagerPort;
  logger: UsecaseLogger;
};

export const makePluginDeleteUC =
  ({ logger, pluginRepo, pluginRuntimeManager }: PluginDeleteUCDeps) =>
  async (input: PluginDeleteInputType): Promise<Result> => {
    logger.debug('Plugin Delete', { input });

    const [deleteResult, deleteErr] = await pluginRepo.deletePluginInstallation(input);

    if (deleteErr) {
      logUsecaseNestedError(logger, 'Plugin Delete Installation Error', deleteErr, { input });
      return failureResult(
        {
          en: 'Failed to delete plugin',
          'zh-CN': '删除插件失败'
        },
        deleteErr
      );
    }

    for (const { plugin, disabled } of deleteResult.plugins) {
      if (!isRunnablePluginType(plugin.type)) continue;
      const uniqueId = PluginUniqueIdSchema.parse(plugin);
      await unregisterPluginRuntimeBestEffort(
        {
          pluginRuntimeManager,
          logger
        },
        {
          uniqueId,
          options: {
            source: input.source,
            fullyDisabled: disabled
          },
          logMessage: 'Failed to unregister deleted plugin runtime',
          context: { source: input.source, disabled }
        }
      );
    }

    return successResult({});
  };
