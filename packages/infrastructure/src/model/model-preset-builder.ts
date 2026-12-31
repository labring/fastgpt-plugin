import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { BlobWriter, Uint8ArrayReader, ZipWriter } from '@zip.js/zip.js';

import { type ModelItemType, ModelTypeEnum } from '@domain/entities/model.entity';
import {
  type ModelPresetAIProxyChannelType,
  ModelPresetDataSchema,
  type ModelPresetDataType,
  type ModelPresetModelSummaryType
} from '@domain/entities/model-preset.entity';
import { PluginTypeEnum } from '@domain/entities/plugin-base.entity';
import type { I18nStringStrictType } from '@domain/value-objects/i18n-string.vo';
import { ModelPresetManifestSchema } from '@domain/value-objects/plugin/plugin-manifest.vo';

import { parsePkg } from '../plugin/utils/pkg-parser';
import {
  aiproxyChannels,
  getSortedStaticModelProviders,
  staticModelChannelAvatarDir,
  staticModelList,
  staticModelProviderDir
} from '../static-data/models/index';

const MODEL_LOGO_EXTENSIONS = ['svg', 'png', 'jpeg', 'webp', 'jpg'] as const;
const DETERMINISTIC_LAST_MOD_DATE = new Date('2026-01-01T00:00:00.000Z');
const PROVIDER_LOGO_DIR_ALIAS: Record<string, string> = {
  Intern: 'InternLM'
};

/**
 * Deterministic mapping from static AIProxy channel avatar slugs to owning model provider.
 * Generic multi-provider cloud/aggregator channels default to 'Other'.
 */
const CHANNEL_AVATAR_TO_PROVIDER: Record<string, string> = {
  openai: 'OpenAI',
  anthropic: 'Claude',
  gemini: 'Gemini',
  'gemini-openai': 'Gemini',
  mistralai: 'MistralAI',
  grok: 'Grok',
  qwencloud: 'Qwen',
  bailian: 'Qwen',
  doubao: 'Doubao',
  'doubao-audio': 'Doubao',
  moonshot: 'Moonshot',
  deepseek: 'DeepSeek',
  chatglm: 'ChatGLM',
  minimax: 'MiniMax',
  hunyuan: 'Hunyuan',
  qianfan: 'Ernie',
  'ernie-v2': 'Ernie',
  ernie: 'Ernie',
  antling: 'AntLing',
  sparkdesk: 'SparkDesk',
  siliconflow: 'Siliconflow',
  tokendance: 'TokenDance',
  openrouter: 'OpenRouter',
  groq: 'Groq',
  jina: 'Jina',
  vertexai: 'vertexai',
  novita: 'novita',
  ollama: 'Ollama',
  sangfor: 'SangforAICP',
  yi: 'Yi',
  stepfun: 'StepFun',
  ai360: 'ai360',
  baichuan: 'Baichuan'
};

export const toModelPresetPluginId = (provider: string): string => {
  const slug = provider
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `model-provider-${slug || 'unknown'}`;
};

const findLogoFilename = (directory: string): string | null => {
  for (const ext of MODEL_LOGO_EXTENSIONS) {
    const filename = `logo.${ext}`;
    if (existsSync(path.join(directory, filename))) {
      return filename;
    }
  }
  return null;
};

const findChannelAvatarFilename = (slug: string): string | null => {
  for (const ext of MODEL_LOGO_EXTENSIONS) {
    const filename = `${slug}.${ext}`;
    if (existsSync(path.join(staticModelChannelAvatarDir, filename))) {
      return filename;
    }
  }
  return null;
};

const MODEL_TYPE_LABEL_ZH: Record<string, string> = {
  [ModelTypeEnum.llm]: '大语言模型',
  [ModelTypeEnum.embedding]: '向量模型',
  [ModelTypeEnum.rerank]: '重排模型',
  [ModelTypeEnum.tts]: '语音合成',
  [ModelTypeEnum.stt]: '语音识别'
};

const MODEL_TYPE_LABEL_EN: Record<string, string> = {
  [ModelTypeEnum.llm]: 'LLM',
  [ModelTypeEnum.embedding]: 'Embedding',
  [ModelTypeEnum.rerank]: 'Rerank',
  [ModelTypeEnum.tts]: 'TTS',
  [ModelTypeEnum.stt]: 'STT'
};

const buildProviderDescription = (
  value: I18nStringStrictType,
  models: ModelItemType[]
): I18nStringStrictType => {
  const uniqueTypes = [...new Set(models.map((item) => item.type))];
  if (uniqueTypes.length === 0) {
    return {
      en: `${value.en} provider and channel presets`,
      'zh-CN': `${value['zh-CN']} 模型提供商与渠道预设`,
      'zh-Hant': `${value['zh-Hant']} 模型提供商與渠道預設`
    };
  }

  const enTypes = uniqueTypes.map((type) => MODEL_TYPE_LABEL_EN[type] ?? type).join(', ');
  const zhTypes = uniqueTypes.map((type) => MODEL_TYPE_LABEL_ZH[type] ?? type).join('、');

  return {
    en: `${value.en} model presets (${enTypes})`,
    'zh-CN': `${value['zh-CN']} 模型预设（含${zhTypes}）`,
    'zh-Hant': `${value['zh-Hant']} 模型預設（含${zhTypes}）`
  };
};

const toModelSummary = (model: ModelItemType): ModelPresetModelSummaryType => {
  switch (model.type) {
    case ModelTypeEnum.llm:
      return {
        model: model.model,
        name: model.name,
        type: model.type,
        maxContext: model.maxContext,
        vision: model.vision,
        audio: model.audio,
        video: model.video,
        reasoning: model.reasoning,
        toolChoice: model.toolChoice
      };
    case ModelTypeEnum.embedding:
      return {
        model: model.model,
        name: model.name,
        type: model.type,
        maxToken: model.maxToken,
        vision: model.vision
      };
    case ModelTypeEnum.rerank:
      return {
        model: model.model,
        name: model.name,
        type: model.type,
        maxToken: model.maxToken
      };
    case ModelTypeEnum.tts:
    case ModelTypeEnum.stt:
      return {
        model: model.model,
        name: model.name,
        type: model.type
      };
  }
};

export type BuiltModelPresetPkg = {
  provider: string;
  pluginId: string;
  version: string;
  etag: string;
  fileName: string;
  modelCount: number;
  channelCount: number;
  buffer: Buffer;
};

export type BuildModelPresetPackagesOptions = {
  version?: string;
  providers?: string[];
};

export const buildModelPresetPackages = async (
  options: BuildModelPresetPackagesOptions = {}
): Promise<BuiltModelPresetPkg[]> => {
  const version = options.version ?? '1.0.0';
  const filterSet =
    options.providers && options.providers.length > 0
      ? new Set(options.providers.map((item) => item.trim()).filter(Boolean))
      : null;

  const allProviders = getSortedStaticModelProviders('');
  const validProviderSet = new Set(allProviders.map((item) => item.provider));

  const modelsByProvider = new Map<string, ModelItemType[]>();
  for (const model of staticModelList) {
    const list = modelsByProvider.get(model.provider);
    if (list) {
      list.push(model);
    } else {
      modelsByProvider.set(model.provider, [model]);
    }
  }

  const channelsByProvider = new Map<
    string,
    Array<{ channel: ModelPresetAIProxyChannelType; avatarSourcePath?: string }>
  >();

  aiproxyChannels.forEach((channel, index) => {
    const mappedProvider = CHANNEL_AVATAR_TO_PROVIDER[channel.avatar];
    const ownerProvider =
      mappedProvider && validProviderSet.has(mappedProvider) ? mappedProvider : 'Other';
    const avatarFileName = findChannelAvatarFilename(channel.avatar);
    const avatarFile = avatarFileName ? `assets/channels/${avatarFileName}` : undefined;
    const avatarSourcePath = avatarFileName
      ? path.join(staticModelChannelAvatarDir, avatarFileName)
      : undefined;

    const channelEntry: ModelPresetAIProxyChannelType = {
      channelId: channel.channelId,
      name: channel.name,
      avatar: channel.avatar,
      ...(avatarFile ? { avatarFile } : {}),
      website: channel.website,
      order: index + 1
    };

    const list = channelsByProvider.get(ownerProvider);
    if (list) {
      list.push({ channel: channelEntry, avatarSourcePath });
    } else {
      channelsByProvider.set(ownerProvider, [{ channel: channelEntry, avatarSourcePath }]);
    }
  });

  const results: BuiltModelPresetPkg[] = [];

  for (let index = 0; index < allProviders.length; index++) {
    const providerItem = allProviders[index]!;
    if (filterSet && !filterSet.has(providerItem.provider)) {
      continue;
    }

    const logoDirName = PROVIDER_LOGO_DIR_ALIAS[providerItem.provider] ?? providerItem.provider;
    const providerDir = path.join(staticModelProviderDir, logoDirName);
    const logoFileName = findLogoFilename(providerDir);
    if (!logoFileName) {
      throw new Error(`Logo file not found for provider: ${providerItem.provider}`);
    }

    const logoBuffer = await readFile(path.join(providerDir, logoFileName));
    const providerModels = modelsByProvider.get(providerItem.provider) ?? [];
    const providerChannels = channelsByProvider.get(providerItem.provider) ?? [];
    const order = providerItem.provider === 'Other' ? 10000 : index + 1;
    const pluginId = toModelPresetPluginId(providerItem.provider);

    const presetsData: ModelPresetDataType = ModelPresetDataSchema.parse({
      schemaVersion: 1,
      provider: {
        provider: providerItem.provider,
        value: providerItem.value,
        avatar: logoFileName,
        order
      },
      aiproxyChannels: providerChannels.map((item) => item.channel),
      models: providerModels
    });

    const manifest = ModelPresetManifestSchema.parse({
      pluginId,
      version,
      type: PluginTypeEnum.model,
      author: 'FastGPT',
      name: providerItem.value,
      description: buildProviderDescription(providerItem.value, providerModels),
      icon: logoFileName,
      meta: {
        schemaVersion: 1,
        provider: providerItem.provider,
        order,
        modelCount: providerModels.length,
        models: providerModels.map(toModelSummary)
      }
    });

    const entries: Array<{ filename: string; buffer: Buffer }> = [
      {
        filename: 'manifest.json',
        buffer: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
      },
      {
        filename: 'presets.json',
        buffer: Buffer.from(`${JSON.stringify(presetsData, null, 2)}\n`, 'utf8')
      },
      {
        filename: logoFileName,
        buffer: logoBuffer
      }
    ];

    const addedChannelAssets = new Set<string>();
    for (const { channel, avatarSourcePath } of providerChannels) {
      if (!channel.avatarFile || !avatarSourcePath || addedChannelAssets.has(channel.avatarFile)) {
        continue;
      }
      addedChannelAssets.add(channel.avatarFile);
      entries.push({
        filename: channel.avatarFile,
        buffer: await readFile(avatarSourcePath)
      });
    }

    entries.sort((a, b) => a.filename.localeCompare(b.filename));

    const writer = new ZipWriter(new BlobWriter('application/zip'));
    for (const entry of entries) {
      await writer.add(entry.filename, new Uint8ArrayReader(entry.buffer), {
        lastModDate: DETERMINISTIC_LAST_MOD_DATE
      });
    }
    const pkgBuffer = Buffer.from(await (await writer.close()).arrayBuffer());

    const [parsed, parseErr] = await parsePkg({ input: pkgBuffer });
    if (parseErr || !parsed) {
      throw new Error(
        `Built model preset package failed self-verification for ${providerItem.provider}: ${parseErr?.reason.en ?? 'unknown error'}`
      );
    }

    results.push({
      provider: providerItem.provider,
      pluginId,
      version,
      etag: parsed.info.etag,
      fileName: `${pluginId}.pkg`,
      modelCount: providerModels.length,
      channelCount: providerChannels.length,
      buffer: pkgBuffer
    });
  }

  return results;
};
