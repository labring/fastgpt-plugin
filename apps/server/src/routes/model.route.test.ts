import { describe, expect, it, vi } from 'vitest';

import { failureResult, successResult } from '@domain/value-objects/result.vo';
import { createOpenAPIHono } from '@infrastructure/hono/utils/response';

import { makeModelRoute } from './model.route';

describe('model route', () => {
  const createApp = () => {
    const installPackages = vi.fn(async ({ files, source }) => {
      if (files[0]?.fileName === 'bad.pkg') {
        return failureResult({
          en: 'Invalid model preset package',
          'zh-CN': '无效的模型预设包'
        });
      }
      return successResult({
        updatedProviders: ['OpenAI'],
        meta: {
          updatedAt: '2026-12-29T12:00:00.000Z',
          modelCount: 1,
          providerCount: 1,
          providers: [
            {
              pluginId: 'model-provider-openai',
              provider: 'OpenAI',
              version: '1.0.0',
              etag: 'abcd1234',
              source,
              modelCount: 1,
              updatedAt: '2026-12-29T12:00:00.000Z'
            }
          ]
        }
      });
    });

    const app = createOpenAPIHono();
    app.route(
      '/api',
      makeModelRoute({
        publicRemoteFileStorageRepo: {
          getAccessUrl: async (key: string): Promise<[string, null]> => [`https://cdn.local/${key}`, null]
        },
        modelPresetStore: {
          getModels: async () => [],
          getProviders: async () => ({
            modelProviders: [
              {
                provider: 'OpenAI',
                value: { en: 'OpenAI', 'zh-CN': 'OpenAI', 'zh-Hant': 'OpenAI' },
                avatar: 'https://cdn.local/models/OpenAI/logo'
              }
            ],
            aiproxyChannels: []
          }),
          getMeta: async () => ({
            modelCount: 0,
            providerCount: 1,
            providers: []
          }),
          installPackages
        }
      })
    );

    return { app, installPackages };
  };

  it('serves preset meta and installs uploaded preset packages', async () => {
    const { app, installPackages } = createApp();

    const metaRes = await app.request('/api/models/presets/meta');
    expect(metaRes.status).toBe(200);
    expect(await metaRes.json()).toEqual({
      data: {
        modelCount: 0,
        providerCount: 1,
        providers: []
      }
    });

    const formData = new FormData();
    formData.append('files', new File([Buffer.from('pkg-bytes')], 'model-provider-openai.pkg'));
    formData.append('source', 'marketplace');

    const installRes = await app.request('/api/models/presets/install', {
      method: 'POST',
      body: formData
    });
    expect(installRes.status).toBe(200);
    const body = await installRes.json();
    expect(body.data.updatedProviders).toEqual(['OpenAI']);
    expect(installPackages).toHaveBeenCalledWith({
      files: [{ fileName: 'model-provider-openai.pkg', buffer: Buffer.from('pkg-bytes') }],
      source: 'marketplace'
    });
  });

  it('returns 400 when no files are uploaded or validation fails', async () => {
    const { app } = createApp();

    const emptyRes = await app.request('/api/models/presets/install', {
      method: 'POST',
      body: new FormData()
    });
    expect(emptyRes.status).toBe(400);

    const badForm = new FormData();
    badForm.append('files', new File([Buffer.from('bad')], 'bad.pkg'));
    const badRes = await app.request('/api/models/presets/install', {
      method: 'POST',
      body: badForm
    });
    expect(badRes.status).toBe(400);
  });
});
