import { BlobWriter, Uint8ArrayReader, ZipWriter } from '@zip.js/zip.js';
import { describe, expect, it, vi } from 'vitest';

import {
  ModelPresetStore,
  type StoredModelPresetRecord
} from './model-preset.store';

const createZipBuffer = async (entries: Array<{ filename: string; content: string | Buffer }>) => {
  const writer = new ZipWriter(new BlobWriter('application/zip'));
  for (const entry of entries) {
    const buffer = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content);
    await writer.add(entry.filename, new Uint8ArrayReader(buffer));
  }
  return Buffer.from(await (await writer.close()).arrayBuffer());
};

const createModelPresetPkg = async ({
  provider,
  pluginId = `model-provider-${provider.toLowerCase()}`,
  modelId,
  order = 1,
  channelId
}: {
  provider: string;
  pluginId?: string;
  modelId: string;
  order?: number;
  channelId?: number;
}) => {
  const manifest = {
    pluginId,
    version: '1.0.0',
    type: 'model',
    name: { en: provider, 'zh-CN': provider, 'zh-Hant': provider },
    description: { en: `${provider} presets`, 'zh-CN': `${provider} 预设` },
    icon: 'logo.svg',
    meta: {
      schemaVersion: 1,
      provider,
      order,
      modelCount: 1,
      models: [
        {
          model: modelId,
          name: modelId,
          type: 'llm',
          maxContext: 200000,
          vision: true,
          reasoning: true,
          toolChoice: true
        }
      ]
    }
  };
  const presets = {
    schemaVersion: 1,
    provider: {
      provider,
      value: { en: provider, 'zh-CN': provider, 'zh-Hant': provider },
      avatar: 'logo.svg',
      order
    },
    aiproxyChannels: channelId
      ? [
          {
            channelId,
            name: { en: `${provider} Channel`, 'zh-CN': `${provider} 渠道`, 'zh-Hant': `${provider} 渠道` },
            avatar: provider.toLowerCase(),
            avatarFile: `assets/channels/${provider.toLowerCase()}.svg`,
            website: 'https://example.com',
            order
          }
        ]
      : [],
    models: [
      {
        type: 'llm',
        provider,
        model: modelId,
        name: modelId,
        maxContext: 200000,
        maxTokens: 32000,
        quoteMaxToken: 120000,
        vision: true,
        reasoning: true,
        reasoningEffort: false,
        toolChoice: true
      }
    ]
  };

  return createZipBuffer([
    { filename: 'manifest.json', content: JSON.stringify(manifest) },
    { filename: 'presets.json', content: JSON.stringify(presets) },
    { filename: 'logo.svg', content: `<svg data-provider="${provider}"></svg>` },
    ...(channelId
      ? [
          {
            filename: `assets/channels/${provider.toLowerCase()}.svg`,
            content: `<svg data-channel="${provider}"></svg>`
          }
        ]
      : [])
  ]);
};

const createFakeEnv = () => {
  const dbDocs = new Map<string, StoredModelPresetRecord>();
  const redisMap = new Map<string, string>();
  const s3Objects = new Map<string, { body: Buffer; contentType?: string }>();

  const mongoClient = {
    getModel: () => ({
      find: () => ({
        lean: async () => [...dbDocs.values()]
      }),
      bulkWrite: async (ops: Array<{ updateOne: { filter: { provider: string }; update: { $set: StoredModelPresetRecord } } }>) => {
        for (const op of ops) {
          dbDocs.set(op.updateOne.filter.provider, op.updateOne.update.$set);
        }
      }
    })
  };

  const redisClient = {
    getClient: {
      get: async (key: string) => redisMap.get(key) ?? null,
      set: async (key: string, value: string, mode?: string) => {
        if (mode === 'NX' && redisMap.has(key)) {
          return null;
        }
        redisMap.set(key, value);
        return 'OK';
      }
    }
  };

  const s3PublicClients = {
    internalClient: {
      checkObjectExists: vi.fn(async ({ key }: { key: string }) => ({
        exists: s3Objects.has(key)
      })),
      uploadObject: vi.fn(async ({ key, body, contentType }: { key: string; body: Buffer; contentType?: string }) => {
        s3Objects.set(key, { body, contentType });
      })
    }
  };

  const publicRemoteFileStorageRepo = {
    getAccessUrl: async (fileKey: string): Promise<[string, null]> => [`https://cdn.local/${fileKey}`, null]
  };

  return {
    dbDocs,
    redisMap,
    s3Objects,
    mongoClient,
    redisClient,
    s3PublicClients,
    publicRemoteFileStorageRepo
  };
};

describe('ModelPresetStore', () => {
  it('falls back to builtin static models when Mongo has no external preset records', async () => {
    const fake = createFakeEnv();
    const store = new ModelPresetStore({
      mongoClient: fake.mongoClient as never,
      redisClient: fake.redisClient as never,
      s3PublicClients: fake.s3PublicClients as never,
      providerPriority: () => '',
      channelPriority: () => ''
    });

    await store.init();
    const meta = await store.getMeta();
    const models = await store.getModels();
    const providers = await store.getProviders(fake.publicRemoteFileStorageRepo);

    expect(meta.providers).toEqual([]);
    expect(meta.updatedAt).toBeUndefined();
    expect(meta.modelCount).toBe(models.length);
    expect(models.length).toBeGreaterThan(0);
    expect(providers.modelProviders.some((p) => p.provider === 'OpenAI')).toBe(true);
  });

  it('installs a .zip containing multiple provider .pkg files, overrides existing provider and adds new provider with S3 assets', async () => {
    const fake = createFakeEnv();
    const storeA = new ModelPresetStore({
      mongoClient: fake.mongoClient as never,
      redisClient: fake.redisClient as never,
      s3PublicClients: fake.s3PublicClients as never,
      providerPriority: () => '',
      channelPriority: () => ''
    });
    const storeB = new ModelPresetStore({
      mongoClient: fake.mongoClient as never,
      redisClient: fake.redisClient as never,
      s3PublicClients: fake.s3PublicClients as never,
      providerPriority: () => '',
      channelPriority: () => ''
    });

    await storeA.init();
    await storeB.init();

    const openAiPkg = await createModelPresetPkg({
      provider: 'OpenAI',
      modelId: 'gpt-99-hotfix',
      order: 1
    });
    const newVendorPkg = await createModelPresetPkg({
      provider: 'NovaAI',
      modelId: 'nova-pro-1',
      order: 2,
      channelId: 999
    });
    const zipBuffer = await createZipBuffer([
      { filename: 'model-provider-openai.pkg', content: openAiPkg },
      { filename: 'model-provider-novaai.pkg', content: newVendorPkg }
    ]);

    const [installed, err] = await storeA.installPackages({
      files: [{ fileName: 'fastgpt-model-presets.zip', buffer: zipBuffer }],
      source: 'upload'
    });

    expect(err).toBeNull();
    expect(installed?.updatedProviders).toEqual(['OpenAI', 'NovaAI']);
    expect(installed?.meta.providers).toHaveLength(2);
    expect(installed?.meta.updatedAt).toBeDefined();

    // Replica A sees updated OpenAI and brand-new NovaAI immediately
    const modelsA = await storeA.getModels();
    expect(modelsA.filter((m) => m.provider === 'OpenAI').map((m) => m.model)).toEqual([
      'gpt-99-hotfix'
    ]);
    expect(modelsA.some((m) => m.provider === 'NovaAI' && m.model === 'nova-pro-1')).toBe(true);

    // Replica B detects Redis version change and reloads automatically
    const providersB = await storeB.getProviders(fake.publicRemoteFileStorageRepo);
    const novaProvider = providersB.modelProviders.find((p) => p.provider === 'NovaAI');
    expect(novaProvider?.avatar).toContain('models/presets/NovaAI/');
    const novaChannel = providersB.aiproxyChannels.find((c) => c.channelId === 999);
    expect(novaChannel?.avatar).toContain('models/presets/NovaAI/');
  });

  it('rejects corrupt zip, non-pkg zip entry, or type: tool pkg atomically without mutating state', async () => {
    const fake = createFakeEnv();
    const store = new ModelPresetStore({
      mongoClient: fake.mongoClient as never,
      redisClient: fake.redisClient as never,
      s3PublicClients: fake.s3PublicClients as never,
      providerPriority: () => '',
      channelPriority: () => ''
    });
    await store.init();

    // 1. Corrupt zip
    const [, corruptErr] = await store.installPackages({
      files: [{ fileName: 'broken.zip', buffer: Buffer.from('not-a-zip') }],
      source: 'upload'
    });
    expect(corruptErr).not.toBeNull();

    // 2. Zip containing non-.pkg entry
    const mixedZip = await createZipBuffer([
      { filename: 'readme.txt', content: 'hello' }
    ]);
    const [, mixedErr] = await store.installPackages({
      files: [{ fileName: 'mixed.zip', buffer: mixedZip }],
      source: 'upload'
    });
    expect(mixedErr).not.toBeNull();

    // 3. Batch mixing one valid model .pkg and one type: 'tool' .pkg -> whole batch rejected
    const validModelPkg = await createModelPresetPkg({
      provider: 'OpenAI',
      modelId: 'gpt-should-not-apply'
    });
    const toolPkg = await createZipBuffer([
      {
        filename: 'manifest.json',
        content: JSON.stringify({
          pluginId: 'some-tool',
          version: '1.0.0',
          type: 'tool',
          name: { en: 'Tool', 'zh-CN': '工具' },
          description: { en: 'Tool', 'zh-CN': '工具' },
          icon: 'logo.svg',
          secretSchema: {}
        })
      },
      { filename: 'index.js', content: 'export default {};' },
      { filename: 'logo.svg', content: '<svg></svg>' }
    ]);

    const [, toolErr] = await store.installPackages({
      files: [
        { fileName: 'model-provider-openai.pkg', buffer: validModelPkg },
        { fileName: 'some-tool.pkg', buffer: toolPkg }
      ],
      source: 'upload'
    });
    expect(toolErr).not.toBeNull();
    expect(fake.dbDocs.size).toBe(0);
    expect(fake.s3PublicClients.internalClient.uploadObject).not.toHaveBeenCalled();
  });
});
