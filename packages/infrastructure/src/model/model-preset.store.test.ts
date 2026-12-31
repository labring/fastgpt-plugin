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
  avatar = 'logo.svg',
  channelId,
  channelOrder
}: {
  provider: string;
  pluginId?: string;
  modelId: string;
  order?: number;
  avatar?: string;
  channelId?: number;
  channelOrder?: number;
}) => {
  const isExternalAvatar = /^https?:\/\//i.test(avatar);
  const manifest = {
    pluginId,
    version: '1.0.0',
    type: 'model',
    name: { en: provider, 'zh-CN': provider, 'zh-Hant': provider },
    description: { en: `${provider} presets`, 'zh-CN': `${provider} 预设` },
    icon: isExternalAvatar ? 'logo.svg' : avatar,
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
      avatar,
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
            order: channelOrder ?? order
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
  let failNextFindCount = 0;

  const mongoClient = {
    getModel: () => ({
      find: (filter?: { pluginId?: { $in?: string[] } }) => ({
        lean: async () => {
          if (failNextFindCount > 0) {
            failNextFindCount--;
            throw new Error('Mongo temporarily unavailable');
          }
          const docs = [...dbDocs.values()];
          const pluginIds = filter?.pluginId?.$in;
          if (Array.isArray(pluginIds)) {
            const set = new Set(pluginIds);
            return docs.filter((doc) => set.has(doc.pluginId));
          }
          return docs;
        }
      }),
      bulkWrite: async (
        ops: Array<{
          updateOne: {
            filter: { provider: string };
            update: {
              $set: StoredModelPresetRecord;
              $unset?: Record<string, ''>;
            };
          };
        }>
      ) => {
        for (const op of ops) {
          const next = { ...op.updateOne.update.$set };
          if (op.updateOne.update.$unset) {
            for (const key of Object.keys(op.updateOne.update.$unset)) {
              delete (next as Record<string, unknown>)[key];
            }
          }
          for (const existing of dbDocs.values()) {
            if (existing.pluginId === next.pluginId && existing.provider !== next.provider) {
              throw new Error(`E11000 duplicate key error collection: model_presets index: pluginId_1 dup key: { pluginId: "${next.pluginId}" }`);
            }
          }
          dbDocs.set(op.updateOne.filter.provider, next);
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
    publicRemoteFileStorageRepo,
    setFailNextFindCount: (count: number) => {
      failNextFindCount = count;
    }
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

  it('keeps builtin provider and channel ordering aligned with 1-based pkg order on partial hot-update', async () => {
    const fake = createFakeEnv();
    const store = new ModelPresetStore({
      mongoClient: fake.mongoClient as never,
      redisClient: fake.redisClient as never,
      s3PublicClients: fake.s3PublicClients as never,
      providerPriority: () => '',
      channelPriority: () => ''
    });
    await store.init();

    const baseline = await store.getProviders(fake.publicRemoteFileStorageRepo);
    const baselineFirstProvider = baseline.modelProviders[0]!.provider;
    const baselineSecondProvider = baseline.modelProviders[1]!.provider;
    const baselineFirstChannelId = baseline.aiproxyChannels[0]!.channelId;
    const baselineSecondChannelId = baseline.aiproxyChannels[1]!.channelId;

    // Hot-update only the first provider (1-based order = 1) and first channel (1-based order = 1)
    const partialPkg = await createModelPresetPkg({
      provider: baselineFirstProvider,
      modelId: 'gpt-partial-order-check',
      order: 1,
      channelId: baselineFirstChannelId,
      channelOrder: 1
    });

    const [, err] = await store.installPackages({
      files: [{ fileName: 'partial.pkg', buffer: partialPkg }],
      source: 'marketplace'
    });
    expect(err).toBeNull();

    const updated = await store.getProviders(fake.publicRemoteFileStorageRepo);
    expect(updated.modelProviders[0]!.provider).toBe(baselineFirstProvider);
    expect(updated.modelProviders[1]!.provider).toBe(baselineSecondProvider);
    expect(updated.aiproxyChannels[0]!.channelId).toBe(baselineFirstChannelId);
    expect(updated.aiproxyChannels[1]!.channelId).toBe(baselineSecondChannelId);
  });

  it('preserves external http(s) provider avatar URLs at runtime and clears stale avatarFileKey on switch', async () => {
    const fake = createFakeEnv();
    const store = new ModelPresetStore({
      mongoClient: fake.mongoClient as never,
      redisClient: fake.redisClient as never,
      s3PublicClients: fake.s3PublicClients as never,
      providerPriority: () => '',
      channelPriority: () => ''
    });
    await store.init();

    // First install with a bundled logo file (sets avatarFileKey)
    const bundledPkg = await createModelPresetPkg({
      provider: 'ExternalLogoAI',
      modelId: 'ext-1',
      order: 100
    });
    const [, err1] = await store.installPackages({
      files: [{ fileName: 'ext-bundled.pkg', buffer: bundledPkg }],
      source: 'upload'
    });
    expect(err1).toBeNull();

    const afterBundled = await store.getProviders(fake.publicRemoteFileStorageRepo);
    expect(
      afterBundled.modelProviders.find((p) => p.provider === 'ExternalLogoAI')?.avatar
    ).toContain('models/presets/ExternalLogoAI/');

    // Re-install the same provider switching to an external https avatar URL
    const externalUrl = 'https://cdn.example.com/external-logo.svg';
    const externalPkg = await createModelPresetPkg({
      provider: 'ExternalLogoAI',
      modelId: 'ext-2',
      order: 100,
      avatar: externalUrl
    });
    const [, err2] = await store.installPackages({
      files: [{ fileName: 'ext-url.pkg', buffer: externalPkg }],
      source: 'upload'
    });
    expect(err2).toBeNull();

    const afterExternal = await store.getProviders(fake.publicRemoteFileStorageRepo);
    expect(
      afterExternal.modelProviders.find((p) => p.provider === 'ExternalLogoAI')?.avatar
    ).toBe(externalUrl);
  });

  it('rejects batch atomically before S3 upload or DB write when pluginId conflicts with another existing provider', async () => {
    const fake = createFakeEnv();
    const store = new ModelPresetStore({
      mongoClient: fake.mongoClient as never,
      redisClient: fake.redisClient as never,
      s3PublicClients: fake.s3PublicClients as never,
      providerPriority: () => '',
      channelPriority: () => ''
    });
    await store.init();

    // Seed provider Alpha owning pluginId "model-provider-shared"
    const alphaPkg = await createModelPresetPkg({
      provider: 'AlphaAI',
      pluginId: 'model-provider-shared',
      modelId: 'alpha-1',
      order: 101
    });
    const [, seedErr] = await store.installPackages({
      files: [{ fileName: 'alpha.pkg', buffer: alphaPkg }],
      source: 'upload'
    });
    expect(seedErr).toBeNull();
    fake.s3PublicClients.internalClient.uploadObject.mockClear();

    // Batch with valid BetaAI followed by GammaAI reusing AlphaAI's pluginId
    const betaPkg = await createModelPresetPkg({
      provider: 'BetaAI',
      pluginId: 'model-provider-beta',
      modelId: 'beta-1',
      order: 102
    });
    const conflictingGammaPkg = await createModelPresetPkg({
      provider: 'GammaAI',
      pluginId: 'model-provider-shared',
      modelId: 'gamma-1',
      order: 103
    });

    const [, conflictErr] = await store.installPackages({
      files: [
        { fileName: 'beta.pkg', buffer: betaPkg },
        { fileName: 'gamma.pkg', buffer: conflictingGammaPkg }
      ],
      source: 'upload'
    });
    expect(conflictErr).not.toBeNull();
    expect(fake.s3PublicClients.internalClient.uploadObject).not.toHaveBeenCalled();
    expect(fake.dbDocs.has('BetaAI')).toBe(false);
    expect(fake.dbDocs.has('GammaAI')).toBe(false);
    expect(fake.dbDocs.get('AlphaAI')?.pluginId).toBe('model-provider-shared');
  });

  it('retries Mongo automatically after initial startup DB failure instead of pinning builtin fallback snapshot', async () => {
    const fake = createFakeEnv();
    // Seed a hot-updated record in Mongo via storeA
    const storeA = new ModelPresetStore({
      mongoClient: fake.mongoClient as never,
      redisClient: fake.redisClient as never,
      s3PublicClients: fake.s3PublicClients as never,
      providerPriority: () => '',
      channelPriority: () => ''
    });
    await storeA.init();
    const hotPkg = await createModelPresetPkg({
      provider: 'OpenAI',
      modelId: 'gpt-recovered-from-db',
      order: 1
    });
    const [, installErr] = await storeA.installPackages({
      files: [{ fileName: 'openai.pkg', buffer: hotPkg }],
      source: 'marketplace'
    });
    expect(installErr).toBeNull();

    // Start replica B while Mongo transiently fails on init() + first request
    fake.setFailNextFindCount(2);
    const storeB = new ModelPresetStore({
      mongoClient: fake.mongoClient as never,
      redisClient: fake.redisClient as never,
      s3PublicClients: fake.s3PublicClients as never,
      providerPriority: () => '',
      channelPriority: () => ''
    });
    await storeB.init();

    // While Mongo is still down, fallback returns builtin static presets
    const fallbackModels = await storeB.getModels();
    expect(fallbackModels.some((m) => m.model === 'gpt-recovered-from-db')).toBe(false);

    // Once Mongo recovers, next read automatically reloads without Redis version bump
    const recoveredModels = await storeB.getModels();
    expect(recoveredModels.filter((m) => m.provider === 'OpenAI').map((m) => m.model)).toEqual([
      'gpt-recovered-from-db'
    ]);
  });
});
