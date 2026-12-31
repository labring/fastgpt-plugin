import { externalDatasetPluginCodec } from './external-dataset.codec';
import { moderationPluginCodec } from './moderation.codec';
import { PluginCodecRegistry } from './registry';
import { toolPluginCodec } from './tool.codec';

export * from './plugin.record';
export * from './registry';

export const pluginCodecRegistry = new PluginCodecRegistry();

pluginCodecRegistry.register(toolPluginCodec);
pluginCodecRegistry.register(moderationPluginCodec);
pluginCodecRegistry.register(externalDatasetPluginCodec);
