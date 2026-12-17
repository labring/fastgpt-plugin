import type { PluginRuntimeManagerPort } from '@domain/ports/plugin/plugin-runtime-manager.port';
import type { PluginUniqueIdType } from '@domain/value-objects/plugin.vo';
import { logUsecaseNestedError } from '@usecase/log-error';
import type { UsecaseLogger } from '@usecase/logger.port';

export const unregisterPluginRuntimeBestEffort = async (
  deps: {
    pluginRuntimeManager: PluginRuntimeManagerPort;
    logger: UsecaseLogger;
  },
  input: {
    uniqueId: PluginUniqueIdType;
    options?: Parameters<PluginRuntimeManagerPort['unregister']>[1];
    logMessage: string;
    context?: Record<string, unknown>;
  }
): Promise<void> => {
  let unregisterErr: unknown;

  try {
    [, unregisterErr] = input.options
      ? await deps.pluginRuntimeManager.unregister(input.uniqueId, input.options)
      : await deps.pluginRuntimeManager.unregister(input.uniqueId);
  } catch (error) {
    unregisterErr = error;
  }

  if (unregisterErr) {
    logUsecaseNestedError(deps.logger, input.logMessage, unregisterErr, {
      pluginId: input.uniqueId.pluginId,
      ...input.context,
      version: input.uniqueId.version,
      etag: input.uniqueId.etag
    });
  }
};
