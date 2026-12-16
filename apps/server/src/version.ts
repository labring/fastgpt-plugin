import { normalizePluginServerVersion } from '@domain/value-objects/plugin/plugin-engines.vo';
import { serverEnv } from '@infrastructure/env';
import { getLogger, root } from '@infrastructure/logger';

import serverPackageJson from '../package.json' with { type: 'json' };

export const resolvePluginServerVersion = ({
  envVersion,
  packageVersion = serverPackageJson.version,
  onInvalidEnvVersion
}: {
  envVersion?: string;
  packageVersion?: string;
  onInvalidEnvVersion?: (rawVersion: string) => void;
} = {}): string => {
  const trimmedEnv = envVersion?.trim();
  if (trimmedEnv) {
    const normalizedEnv = normalizePluginServerVersion(trimmedEnv);
    if (normalizedEnv) {
      return normalizedEnv;
    }
    onInvalidEnvVersion?.(trimmedEnv);
  }

  const normalizedPkg = normalizePluginServerVersion(packageVersion);
  if (!normalizedPkg) {
    throw new Error(`Invalid fallback plugin server version: ${String(packageVersion)}`);
  }

  return normalizedPkg;
};

let cachedPluginServerVersion: string | undefined;

/**
 * 获取当前 fastgpt-plugin 服务运行时版本号：
 * 优先读取构建注入的 `PLUGIN_SERVER_VERSION`，缺失或非法时回退到 `apps/server/package.json`。
 */
export const getPluginServerVersion = (): string => {
  if (cachedPluginServerVersion) {
    return cachedPluginServerVersion;
  }

  cachedPluginServerVersion = resolvePluginServerVersion({
    envVersion: serverEnv.PLUGIN_SERVER_VERSION,
    onInvalidEnvVersion: (rawVersion) => {
      getLogger(root).warn('Invalid PLUGIN_SERVER_VERSION, falling back to package.json version', {
        rawVersion
      });
    }
  });

  return cachedPluginServerVersion;
};
