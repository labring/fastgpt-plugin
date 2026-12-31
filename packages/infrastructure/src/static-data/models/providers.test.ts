import { readdirSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import baai from './provider/BAAI';
import ernie from './provider/Ernie';
import { aiproxyChannels } from './providers';
import { ProviderConfigSchema } from './type';

const MODEL_LOGO_EXTENSIONS = new Set(['svg', 'png', 'jpeg', 'webp', 'jpg']);
const channelAvatarDir = path.resolve(__dirname, 'channel-avatar');

describe('static AIProxy channel presets', () => {
  it('defines unique channelIds with matching avatar assets', () => {
    const channelIds = aiproxyChannels.map(({ channelId }) => channelId);
    expect(new Set(channelIds).size).toBe(channelIds.length);

    const avatarSlugs = new Set(
      readdirSync(channelAvatarDir)
        .filter((file) => MODEL_LOGO_EXTENSIONS.has(path.extname(file).slice(1).toLowerCase()))
        .map((file) => path.basename(file, path.extname(file)))
    );

    const missingAvatars = aiproxyChannels
      .map(({ avatar }) => avatar)
      .filter((avatar) => !avatarSlugs.has(avatar));

    expect(missingAvatars).toEqual([]);
  });

  it('includes Baidu Qianfan channel 49 before legacy Ernie V2 channel 13', () => {
    const qianfanIndex = aiproxyChannels.findIndex(({ channelId }) => channelId === 49);
    const ernieV2Index = aiproxyChannels.findIndex(({ channelId }) => channelId === 13);

    expect(qianfanIndex).toBeGreaterThanOrEqual(0);
    expect(ernieV2Index).toBeGreaterThan(qianfanIndex);
    expect(aiproxyChannels[qianfanIndex]).toEqual({
      channelId: 49,
      name: {
        en: 'Baidu Qianfan',
        'zh-CN': '百度千帆',
        'zh-Hant': '百度千帆'
      },
      avatar: 'qianfan',
      website: 'https://qianfan.cloud.baidu.com'
    });
  });
});

it('publishes the Qianfan rerank request limit independently of the BAAI preset', () => {
  const bce = ProviderConfigSchema.parse(ernie).list.find(
    ({ model }) => model === 'bce-reranker-base'
  );
  expect(bce).toEqual({
    type: 'rerank',
    model: 'bce-reranker-base',
    batchSize: 64
  });
  const bge = ProviderConfigSchema.parse(baai).list.find(
    ({ model }) => model === 'bge-reranker-v2-m3'
  );
  expect(bge).toMatchObject({ type: 'rerank', maxToken: 8192 });
  expect(bge).not.toHaveProperty('batchSize');
});
