import type { PluginSourceType } from '@domain/value-objects/plugin.vo';

export const nonSystemSourceArgs = (
  source: PluginSourceType
): readonly [] | readonly [PluginSourceType] =>
  source === 'system' ? ([] as const) : ([source] as const);
