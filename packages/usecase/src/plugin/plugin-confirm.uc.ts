/**
 * Usecase Description
 * Description：After upload the pkg file. The User need to confirm the file.
 * Version：v1.0.0
 * Author：FinleyGe
 */

import { isRunnablePluginType } from '@domain/entities/plugin.entity';
import type { PluginRepoPort } from '@domain/ports/plugin/plugin-repo.port';
import type { PluginRuntimeManagerPort } from '@domain/ports/plugin/plugin-runtime-manager.port';
import type { I18nStringType } from '@domain/value-objects/i18n-string.vo';
import type { PluginSourceType, PluginUniqueIdType } from '@domain/value-objects/plugin.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import { toUsecaseErrorLog } from '@usecase/log-error';
import type { UsecaseLogger } from '@usecase/logger.port';

import { assertPluginEngineCompatibility } from './plugin-engine-compatibility';
import {
  disableAndUnregisterReplacedPlugins,
  listReplacedActivePlugins,
  rollbackFailedPluginActivation
} from './plugin-replace-active';

/** Dependencies */
export type PluginConfirmUCDeps = {
  pluginRepo: PluginRepoPort;
  pluginRuntimeManager: PluginRuntimeManagerPort;
  logger: UsecaseLogger;
  serverVersion?: string;
};

/** Input Type*/
type Input = {
  uniqueIds: PluginUniqueIdType[];
  source?: PluginSourceType;
  restore?: boolean;
};

/** Output Type */
export type PluginConfirmUCOutput = {
  confirmed: PluginUniqueIdType[];
  failed: {
    uniqueId: PluginUniqueIdType;
    reason: I18nStringType;
  }[];
};

type Output = Promise<Result<PluginConfirmUCOutput>>;

export const makePluginConfirmUC =
  (deps: PluginConfirmUCDeps) =>
  async ({ uniqueIds, source: inputSource, restore }: Input): Output => {
    const source = inputSource ?? 'system';
    deps.logger.debug('Plugin Confirm', { uniqueIds, source });

    const confirmOne = async (uniqueId: PluginUniqueIdType): Promise<Result> => {
      deps.logger.debug('Plugin Confirm One', { uniqueId });

      const [replacedPlugins, replacedErr] = await listReplacedActivePlugins(
        deps.pluginRepo,
        uniqueId
      );

      if (replacedErr) {
        deps.logger.error('Plugin Confirm Replaced Active List Error', {
          uniqueId,
          error: toUsecaseErrorLog(replacedErr)
        });
        return failureResult(
          {
            en: 'Failed to get active plugins',
            'zh-CN': '获取 active 插件失败'
          },
          replacedErr
        );
      }

      // Verify retained files and engine compatibility before changing installation state after an uninstall.
      if (restore) {
        const [retainedPlugin, fileErr] = await deps.pluginRepo.getPluginById(uniqueId);
        if (fileErr) return failureResult(fileErr);
        const [, restoreCompatErr] = assertPluginEngineCompatibility({
          plugin: retainedPlugin.info,
          serverVersion: deps.serverVersion
        });
        if (restoreCompatErr) return failureResult(restoreCompatErr);
      }

      // confirmPlugin performs the source-scoped pending lookup atomically with confirmation.
      const [plugin, err] = await deps.pluginRepo.confirmPlugin(uniqueId, source, ...(restore ? [true] as const : []));

      if (err) {
        deps.logger.error('Plugin Confirm One Error', {
          uniqueId,
          error: toUsecaseErrorLog(err)
        });
        return failureResult(
          {
            en: 'Failed to confirm plugin',
            'zh-CN': '确认插件失败'
          },
          err
        );
      }

      const [, compatErr] = assertPluginEngineCompatibility({
        plugin,
        serverVersion: deps.serverVersion
      });
      if (compatErr) {
        if (!plugin.idempotent) {
          await rollbackFailedPluginActivation(deps, {
            uniqueId,
            source,
            replacedInstallationIds: plugin.replacedInstallationIds,
            ...(restore ? { rollbackStatus: 'disabled' as const } : {}),
            logMessage: 'Plugin Confirm Incompatible Rollback Error'
          });
        }
        return failureResult(compatErr);
      }

      // Register the plugin to runtime only when this source confirmed the first entity.
      if (isRunnablePluginType(plugin.type)) {
        if (plugin.idempotent) {
          return successResult({});
        }

        if (plugin.runtimeRegistrationRequired !== false) {
          const [, registerErr] = await deps.pluginRuntimeManager.register(uniqueId);
          if (registerErr) {
            await rollbackFailedPluginActivation(deps, {
              uniqueId,
              source,
              replacedInstallationIds: plugin.replacedInstallationIds,
              ...(restore ? { rollbackStatus: 'disabled' as const } : {}),
              logMessage: 'Plugin Confirm Rollback Error'
            });
            deps.logger.error('Plugin Confirm Register Runtime Error', {
              uniqueId,
              error: toUsecaseErrorLog(registerErr)
            });
            return failureResult(
              {
                en: 'Failed to register confirmed plugin',
                'zh-CN': '注册确认后的插件失败'
              },
              registerErr
            );
          }
        }

        const [, replaceErr] = await disableAndUnregisterReplacedPlugins({
          ...deps,
          replacementUniqueId: uniqueId,
          replacedPlugins
        });

        if (replaceErr) {
          deps.logger.error('Plugin Confirm Replace Active Error', {
            uniqueId,
            error: toUsecaseErrorLog(replaceErr)
          });
          return failureResult(replaceErr);
        }

        return successResult({});
      }

      // 5. (unimplemented) when it is not runable(model, workflow ...) cache it here or a plugin cache manager.
      return failureResult({
        en: 'Plugin type is not supported',
        'zh-CN': '插件类型不支持'
      });
    };

    const confirmed: PluginUniqueIdType[] = [];
    const failed: PluginConfirmUCOutput['failed'] = [];

    for (const uniqueId of uniqueIds) {
      const [, err] = await confirmOne(uniqueId);
      if (err) {
        deps.logger.error('Plugin Confirm Error', {
          uniqueId,
          error: toUsecaseErrorLog(err)
        });
        failed.push({ uniqueId, reason: err.reason });
      } else {
        confirmed.push(uniqueId);
      }
    }

    return successResult({ confirmed, failed });
  };
