import { describe, expect, it } from 'vitest';

import {
  ConfigModelItemSchema,
  ModelTypeEnum,
  ProviderConfigSchema,
  type ProviderConfigType
} from '../type';

declare global {
  interface ImportMeta {
    glob<T>(pattern: string, options: { eager: true }): Record<string, T>;
  }
}

const providerModules = import.meta.glob<{ default: ProviderConfigType }>('./*/index.ts', {
  eager: true
});
const providerConfigs = Object.values(providerModules).map(({ default: config }) => config);

const typeRank: Record<string, number> = {
  [ModelTypeEnum.llm]: 0,
  [ModelTypeEnum.embedding]: 1,
  [ModelTypeEnum.rerank]: 2,
  [ModelTypeEnum.tts]: 3,
  [ModelTypeEnum.stt]: 4
};

describe('static model preset fields', () => {
  const presets = providerConfigs.flatMap(({ list }) => list);

  it('accepts all registered provider presets', () => {
    for (const config of providerConfigs) {
      expect(ProviderConfigSchema.safeParse(config).success).toBe(true);
    }
  });

  it('requires maxToken only for embeddings and keeps the LLM maxTokens field distinct', () => {
    const embedding = { type: 'embedding', model: 'embed', defaultToken: 512 };
    expect(ConfigModelItemSchema.safeParse(embedding).success).toBe(false);
    expect(ConfigModelItemSchema.safeParse({ ...embedding, maxToken: 8192 }).success).toBe(true);
    expect(ConfigModelItemSchema.safeParse({ type: 'rerank', model: 'rank' }).success).toBe(true);
    const llm = presets.find(({ type }) => type === 'llm');
    expect(ConfigModelItemSchema.safeParse({ ...llm, maxTokens: undefined }).success).toBe(false);
  });

  it.each([
    ['llm', 'maxToken'],
    ['embedding', 'maxBatchToken'],
    ['rerank', 'maxTokens'],
    ['tts', 'batchSize'],
    ['stt', 'maxToken']
  ])('accepts %s presets and strips the unrelated %s field', (type, key) => {
    const preset = presets.find((item) => item.type === type);
    expect(preset).toBeDefined();
    expect(ConfigModelItemSchema.parse({ ...preset, [key]: 64 })).not.toHaveProperty(key);
  });
});

describe('static model provider ordering', () => {
  it.each(providerConfigs)(
    'groups $provider models by the configured type priority',
    ({ list }) => {
      const ranks = list.map((model) => typeRank[model.type] ?? 5);

      expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    }
  );

  it('places Qwen 3.8 models before Qwen 3.7 models', () => {
    const qwen = providerConfigs.find(({ provider }) => provider === 'Qwen');
    const modelIds = qwen?.list.map((model) => model.model) ?? [];
    const lastQwen38Index = modelIds.reduce(
      (lastIndex, model, index) => (model.startsWith('qwen3.8-') ? index : lastIndex),
      -1
    );
    const firstQwen37Index = modelIds.findIndex((model) => model.startsWith('qwen3.7-'));

    expect(lastQwen38Index).toBeGreaterThanOrEqual(0);
    expect(firstQwen37Index).toBeGreaterThan(lastQwen38Index);
  });

  it('excludes dated Qwen snapshots and US-region presets', () => {
    const qwen = providerConfigs.find(({ provider }) => provider === 'Qwen');
    const modelIds = qwen?.list.map((model) => model.model) ?? [];

    expect(modelIds).toContain('qwen3.8-max');
    expect(modelIds.filter((model) => /-(?:\d{4}(?:-\d{2}-\d{2})?|us)$/.test(model))).toEqual([]);
  });

  it('keeps Qwen specialized models ahead of older families and aliases', () => {
    const qwen = providerConfigs.find(({ provider }) => provider === 'Qwen');
    const modelIds = qwen?.list.map((model) => model.model) ?? [];

    expect(modelIds.indexOf('qwen3.8-27b')).toBeLessThan(modelIds.indexOf('qwen3.7-max'));
    expect(modelIds.indexOf('qwen3.8-2.4t-a95b')).toBeLessThan(modelIds.indexOf('qwen3.7-max'));
    expect(modelIds.indexOf('qwen3-vl-embedding')).toBeLessThan(
      modelIds.indexOf('qwen3.7-text-embedding')
    );
    expect(modelIds.indexOf('qwen3.7-text-embedding')).toBeLessThan(
      modelIds.indexOf('qwen3.7-text-embedding-flash')
    );
    expect(modelIds.indexOf('qwen3.7-text-embedding-flash')).toBeLessThan(
      modelIds.indexOf('text-embedding-v4')
    );
    expect(modelIds.indexOf('qwen3-vl-rerank')).toBeLessThan(
      modelIds.indexOf('qwen3.7-text-rerank')
    );
    expect(modelIds.indexOf('qwen3.7-text-rerank')).toBeLessThan(modelIds.indexOf('qwen3-rerank'));
    expect(modelIds.indexOf('qwen-audio-3.1-tts-plus')).toBeLessThan(
      modelIds.indexOf('qwen-audio-3.0-tts-plus')
    );
    expect(modelIds.indexOf('qwen-audio-3.1-asr-flash')).toBeLessThan(
      modelIds.indexOf('qwen-audio-3.0-asr-flash')
    );
  });

  it('places Gemini Flash models in descending version order', () => {
    const gemini = providerConfigs.find(({ provider }) => provider === 'Gemini');
    const modelIds = gemini?.list.map((model) => model.model) ?? [];
    const flashModels = ['gemini-3.8-flash', 'gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-3.5-flash'];

    expect(modelIds[0]).toBe('gemini-4-carbon');
    expect(modelIds.indexOf('gemini-4-carbon')).toBeLessThan(modelIds.indexOf('gemini-4-argon'));
    expect(modelIds.filter((model) => flashModels.includes(model))).toEqual(flashModels);
  });

  it('places the newest OpenAI and Hunyuan models first', () => {
    const openai = providerConfigs.find(({ provider }) => provider === 'OpenAI');
    const hunyuan = providerConfigs.find(({ provider }) => provider === 'Hunyuan');

    expect(openai?.list.slice(0, 4).map(({ model }) => model)).toEqual([
      'gpt-6.3-astra',
      'gpt-6.2-astra',
      'gpt-6.2-sol',
      'gpt-6-astra'
    ]);
    expect(hunyuan?.list[0]?.model).toBe('hy4-flash');
  });

  it('places the newest Ant Ling model first', () => {
    const antling = providerConfigs.find(({ provider }) => provider === 'AntLing');

    expect(antling?.list.slice(0, 2).map(({ model }) => model)).toEqual([
      'Ling-3.3-flash',
      'Ling-3.2-flash'
    ]);
  });

  it('places Groq-hosted Qwen models in descending version order', () => {
    const groq = providerConfigs.find(({ provider }) => provider === 'Groq');
    const modelIds = groq?.list.map((model) => model.model) ?? [];

    expect(modelIds.indexOf('qwen/qwen3.8-27b')).toBeLessThan(modelIds.indexOf('qwen/qwen3.6-27b'));
    expect(modelIds.indexOf('qwen/qwen3.6-27b')).toBeLessThan(modelIds.indexOf('qwen/qwen3-32b'));
  });

  it('places GPT-5.3 Codex before GPT-5.2', () => {
    const openai = providerConfigs.find(({ provider }) => provider === 'OpenAI');
    const modelIds = openai?.list.map((model) => model.model) ?? [];

    expect(modelIds.indexOf('gpt-5.3-codex')).toBeGreaterThanOrEqual(0);
    expect(modelIds.indexOf('gpt-5.2')).toBeGreaterThan(modelIds.indexOf('gpt-5.3-codex'));
  });

  it('places ChatGLM 5.3 models before 5.2 and 5.1 models', () => {
    const chatglm = providerConfigs.find(({ provider }) => provider === 'ChatGLM');
    const modelIds = chatglm?.list.map((model) => model.model) ?? [];
    const lastGlm53Index = modelIds.reduce(
      (lastIndex, model, index) => (model.startsWith('glm-5.3') ? index : lastIndex),
      -1
    );
    const glm52Index = modelIds.indexOf('glm-5.2');
    const glm51Index = modelIds.indexOf('glm-5.1');

    expect(lastGlm53Index).toBeGreaterThanOrEqual(0);
    expect(glm52Index).toBeGreaterThan(lastGlm53Index);
    expect(glm51Index).toBeGreaterThan(glm52Index);
  });
});
