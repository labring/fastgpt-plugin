import semver from 'semver';
import z from 'zod';

/** 校验插件声明的 pluginServer SemVer Range 是否合法 */
export const isValidPluginServerVersionRange = (range: string): boolean => {
  if (typeof range !== 'string') return false;
  const trimmed = range.trim();
  if (!trimmed) return false;
  return Boolean(semver.validRange(trimmed));
};

/** 插件对宿主运行环境的版本约束（当前仅启用 pluginServer，保留对象结构便于未来扩展） */
export const PluginEnginesSchema = z.object({
  pluginServer: z
    .string()
    .trim()
    .min(1)
    .refine(isValidPluginServerVersionRange, 'Invalid SemVer version range')
    .optional()
});

export type PluginEnginesType = z.infer<typeof PluginEnginesSchema>;

/**
 * 规范化 fastgpt-plugin 服务版本号（去除首尾空白及单个前导 v/V），非法返回 undefined。
 */
export const normalizePluginServerVersion = (raw: string | undefined): string | undefined => {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const stripped = trimmed.replace(/^[vV](?=\d)/, '');
  const parsed = semver.parse(stripped);
  return parsed?.version;
};

/**
 * 判断指定 plugin-server 版本是否满足插件声明的 SemVer Range：
 * - range 为空：存量插件全兼容，返回 true；
 * - range 非法或 serverVersion 非法：fail-closed 返回 false；
 * - range 显式包含 prerelease 标识（如 >=1.4.0-beta.2）：按 includePrerelease: true 严格匹配；
 * - 否则若当前服务版本含 prerelease（如 1.4.0-beta1）：放宽至同 major.minor.patch 核心版本匹配。
 */
export const isPluginServerVersionCompatible = ({
  serverVersion,
  range
}: {
  serverVersion: string | undefined;
  range: string | undefined;
}): boolean => {
  const trimmedRange = range?.trim();
  if (!trimmedRange) {
    return true;
  }

  const normalizedVersion = normalizePluginServerVersion(serverVersion);
  if (!normalizedVersion) {
    return false;
  }

  const parsedRange = (() => {
    try {
      return new semver.Range(trimmedRange);
    } catch {
      return undefined;
    }
  })();
  if (!parsedRange) {
    return false;
  }

  const parsedVersion = semver.parse(normalizedVersion);
  if (!parsedVersion) {
    return false;
  }

  // 检查原始 Range 是否显式声明 prerelease（避免把 semver.Range 对 ^/~/x-range 自动展开的 <X.Y.0-0 误判为显式 prerelease）
  const rangeWithoutBuildMetadata = trimmedRange.replace(/\+[^\s|]+/g, '');
  const hasExplicitPrerelease = /\d-[0-9A-Za-z]/.test(rangeWithoutBuildMetadata);

  if (hasExplicitPrerelease) {
    return semver.satisfies(parsedVersion, parsedRange, { includePrerelease: true });
  }

  if (semver.satisfies(parsedVersion, parsedRange)) {
    return true;
  }

  if (parsedVersion.prerelease.length > 0) {
    const coreVersion = `${parsedVersion.major}.${parsedVersion.minor}.${parsedVersion.patch}`;
    return semver.satisfies(coreVersion, parsedRange);
  }

  return false;
};
