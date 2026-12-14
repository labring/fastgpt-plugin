import type { PluginSourceType } from '@domain/value-objects/plugin.vo';

export const optionalPluginSourceArgs = (
  source: PluginSourceType
): readonly [] | readonly [PluginSourceType] =>
  source === 'system' ? ([] as const) : ([source] as const);

export const optionalPluginSourceField = (
  source: PluginSourceType
): { source?: PluginSourceType } => (source === 'system' ? {} : { source });
