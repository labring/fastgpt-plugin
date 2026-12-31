import { describe, expect, it } from 'vitest';

import { parsePkg } from '../plugin/utils/pkg-parser';
import {
  aiproxyChannels,
  getSortedStaticModelProviders,
  staticModelList
} from '../static-data/models/index';

import { buildModelPresetPackages, toModelPresetPluginId } from './model-preset-builder';

describe('buildModelPresetPackages', () => {
  it('builds one deterministic valid .pkg per static provider covering all models and AIProxy channels', async () => {
    const firstBuild = await buildModelPresetPackages({ version: '1.0.0' });
    const secondBuild = await buildModelPresetPackages({ version: '1.0.0' });

    const expectedProviders = getSortedStaticModelProviders('');
    expect(firstBuild.length).toBe(expectedProviders.length);

    const totalModels = firstBuild.reduce((sum, pkg) => sum + pkg.modelCount, 0);
    const totalChannels = firstBuild.reduce((sum, pkg) => sum + pkg.channelCount, 0);
    expect(totalModels).toBe(staticModelList.length);
    expect(totalChannels).toBe(aiproxyChannels.length);

    const openAiPkg = firstBuild.find((item) => item.provider === 'OpenAI');
    expect(openAiPkg).toBeDefined();
    expect(openAiPkg?.pluginId).toBe(toModelPresetPluginId('OpenAI'));

    const [parsedOpenAI, parseErr] = await parsePkg({ input: openAiPkg!.buffer });
    expect(parseErr).toBeNull();
    expect(parsedOpenAI?.info.type).toBe('model');
    if (parsedOpenAI?.info.type !== 'model') throw new Error('expected model preset');
    expect(parsedOpenAI.info.meta.provider).toBe('OpenAI');
    expect(parsedOpenAI.info.meta.modelCount).toBe(openAiPkg!.modelCount);
    expect(parsedOpenAI.files.presets).toBeDefined();
    expect(parsedOpenAI.files.logos?.length).toBe(1);

    for (let index = 0; index < firstBuild.length; index++) {
      expect(firstBuild[index]!.etag).toBe(secondBuild[index]!.etag);
      expect(firstBuild[index]!.buffer.equals(secondBuild[index]!.buffer)).toBe(true);
    }
  });

  it('supports filtering by provider names', async () => {
    const filtered = await buildModelPresetPackages({ providers: ['OpenAI', 'Claude'] });
    expect(filtered.map((item) => item.provider)).toEqual(['OpenAI', 'Claude']);
  });
});
