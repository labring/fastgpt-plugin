import type { PluginType } from '@domain/entities/plugin.entity';
import { isPluginServerVersionCompatible } from '@domain/value-objects/plugin/plugin-engines.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';

/**
 * 校验插件声明的 engines.pluginServer 是否兼容当前 fastgpt-plugin 服务版本。
 * serverVersion 未传入（undefined）时跳过校验以兼容未配置版本的隔离测试桩；
 * 服务端生产入口统一传入当前运行时版本。
 */
export const assertPluginEngineCompatibility = ({
  plugin,
  serverVersion
}: {
  plugin: Pick<PluginType, 'pluginId' | 'version' | 'engines'>;
  serverVersion?: string;
}): Result => {
  const requiredRange = plugin.engines?.pluginServer?.trim();
  if (!requiredRange || serverVersion === undefined) {
    return successResult({});
  }

  if (isPluginServerVersionCompatible({ serverVersion, range: requiredRange })) {
    return successResult({});
  }

  return failureResult({
    en: `Plugin ${plugin.pluginId}@${plugin.version} requires fastgpt-plugin server ${requiredRange}, current version is ${serverVersion || 'unknown'}`,
    'zh-CN': `插件 ${plugin.pluginId}@${plugin.version} 需要 fastgpt-plugin 服务版本 ${requiredRange}，当前版本为 ${serverVersion || 'unknown'}`
  });
};
