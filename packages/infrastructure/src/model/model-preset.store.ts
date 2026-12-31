import path from 'node:path';

import type { IStorage } from '@fastgpt-sdk/storage';
import json5 from 'json5';

import { type ModelItemType } from '@domain/entities/model.entity';
import {
  ModelPresetDataSchema,
  type ModelPresetDataType,
  type ModelPresetPluginType,
  type ModelPresetSourceType
} from '@domain/entities/model-preset.entity';
import { PluginTypeEnum } from '@domain/entities/plugin-base.entity';
import type { RemoteFileStoragePort } from '@domain/ports/file-storage/remote-file-storage.port';
import { detectMimeTypeFromContent } from '@domain/value-objects/file/MIME.vo';
import { isPkgFileName, isZipFileName } from '@domain/value-objects/file/pkg-file.vo';
import type { I18nStringStrictType } from '@domain/value-objects/i18n-string.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';

import { env } from '../env';
import { getLogger, mod } from '../logger';
import { openZipEntries } from '../plugin/utils/pkg';
import { type ParsedPkgFile, parsePkg } from '../plugin/utils/pkg-parser';
import type { RedisClient } from '../redis/redis-client';
import { VersionKeyStore } from '../redis/version-key';
import {
  aiproxyChannels as staticAIProxyChannels,
  getSortedStaticModelProviders,
  sortByPriority,
  staticModelList
} from '../static-data/models/index';
import { getChannelAvatarUrl, getModelAvatarUrl } from '../static-data/models/model-static';
import type { MongoClient } from '../storage/mongo';

const logger = getLogger(mod.model);

export const MAX_MODEL_PRESET_BATCH_BYTES = 30 * 1024 * 1024; // 30 MB
export const MAX_MODEL_PRESET_PKG_BYTES = 5 * 1024 * 1024; // 5 MB
export const MAX_MODEL_PRESET_UNCOMPRESSED_BYTES = 60 * 1024 * 1024; // 60 MB
export const MAX_MODEL_PRESET_PKG_COUNT = 200;

const VERSION_KEY_PREFIX = 'model-preset';
const SNAPSHOT_VERSION_KEY = 'snapshot';
const OTHER_PROVIDER_DEFAULT_ORDER = 10000;

export type ModelPresetProviderMetaItem = {
  pluginId: string;
  provider: string;
  version: string;
  etag: string;
  source: ModelPresetSourceType;
  modelCount: number;
  updatedAt: string;
};

export type ModelPresetMetaInfo = {
  updatedAt?: string;
  modelCount: number;
  providerCount: number;
  providers: ModelPresetProviderMetaItem[];
};

export type ResolvedProviderRecord = {
  provider: string;
  value: I18nStringStrictType;
  avatarFileKey?: string;
  avatarUrl?: string;
  order: number;
};

export type ResolvedAIProxyChannelRecord = {
  channelId: number;
  name: I18nStringStrictType;
  avatar: string;
  avatarFileKey?: string;
  website?: string;
  order: number;
};

export type ModelPresetSnapshot = {
  models: ModelItemType[];
  providers: ResolvedProviderRecord[];
  aiproxyChannels: ResolvedAIProxyChannelRecord[];
  meta: ModelPresetMetaInfo;
};

export type StoredModelPresetRecord = {
  pluginId: string;
  provider: string;
  version: string;
  etag: string;
  source: ModelPresetSourceType;
  order?: number;
  avatarFileKey?: string;
  channelAvatarFileKeys?: Record<string, string>;
  presets: ModelPresetDataType;
  updatedAt: Date;
};

export type ModelPresetUploadFile = {
  fileName: string;
  buffer: Buffer;
};

export type ModelPresetInstallOutput = {
  updatedProviders: string[];
  meta: ModelPresetMetaInfo;
};

export type ModelPresetStoreDeps = {
  mongoClient: Pick<MongoClient, 'getModel'>;
  redisClient: Pick<RedisClient, 'getClient'>;
  s3PublicClients: {
    internalClient: Pick<IStorage, 'uploadObject' | 'checkObjectExists'>;
  };
  providerPriority?: () => string;
  channelPriority?: () => string;
};

const sanitizePathSegment = (value: string): string =>
  value.replace(/[^a-zA-Z0-9._-]/g, '_');

const buildProviderLogoFileKey = (provider: string, etag: string): string =>
  path.posix.join('models', 'presets', sanitizePathSegment(provider), sanitizePathSegment(etag), 'logo');

const buildChannelAvatarFileKey = (provider: string, etag: string, slug: string): string =>
  path.posix.join(
    'models',
    'presets',
    sanitizePathSegment(provider),
    sanitizePathSegment(etag),
    'channels',
    sanitizePathSegment(slug)
  );

const buildS3ObjectKey = (fileKey: string): string =>
  path.posix.join(env.S3_FILE_BASE_PATH, fileKey);

type ValidatedPresetPkg = {
  info: ModelPresetPluginType;
  presets: ModelPresetDataType;
  logoFile?: ParsedPkgFile;
  channelFiles: Map<string, ParsedPkgFile>;
};

export const buildModelPresetSnapshot = ({
  records,
  providerPriority = env.MODEL_PROVIDER_PRIORITY,
  channelPriority = env.MODEL_CHANNEL_PRIORITY
}: {
  records: StoredModelPresetRecord[];
  providerPriority?: string;
  channelPriority?: string;
}): ModelPresetSnapshot => {
  const builtinProviders = getSortedStaticModelProviders('');
  const providerMap = new Map<string, ResolvedProviderRecord>();
  builtinProviders.forEach((item, index) => {
    providerMap.set(item.provider, {
      provider: item.provider,
      value: item.value,
      order: item.provider === 'Other' ? OTHER_PROVIDER_DEFAULT_ORDER : index + 1
    });
  });

  const modelsByProvider = new Map<string, ModelItemType[]>();
  for (const model of staticModelList) {
    const list = modelsByProvider.get(model.provider);
    if (list) {
      list.push(model);
    } else {
      modelsByProvider.set(model.provider, [model]);
    }
  }

  const channelMap = new Map<number, ResolvedAIProxyChannelRecord>();
  staticAIProxyChannels.forEach((channel, index) => {
    channelMap.set(channel.channelId, {
      channelId: channel.channelId,
      name: channel.name,
      avatar: channel.avatar,
      website: channel.website,
      order: index + 1
    });
  });

  const sortedRecords = [...records].sort((a, b) => {
    const orderA = a.order ?? a.presets.provider.order ?? Number.MAX_SAFE_INTEGER;
    const orderB = b.order ?? b.presets.provider.order ?? Number.MAX_SAFE_INTEGER;
    if (orderA !== orderB) return orderA - orderB;
    return a.provider.localeCompare(b.provider);
  });

  let nextExtraProviderOrder = builtinProviders.length + 1;
  let nextExtraChannelOrder = staticAIProxyChannels.length + 1;

  for (const record of sortedRecords) {
    const existingProvider = providerMap.get(record.provider);
    const resolvedOrder =
      record.order ??
      record.presets.provider.order ??
      existingProvider?.order ??
      (record.provider === 'Other' ? OTHER_PROVIDER_DEFAULT_ORDER : nextExtraProviderOrder++);

    const externalAvatarUrl = /^https?:\/\//i.test(record.presets.provider.avatar)
      ? record.presets.provider.avatar
      : undefined;

    providerMap.set(record.provider, {
      provider: record.provider,
      value: record.presets.provider.value,
      ...(record.avatarFileKey
        ? { avatarFileKey: record.avatarFileKey }
        : externalAvatarUrl
          ? { avatarUrl: externalAvatarUrl }
          : existingProvider?.avatarFileKey
            ? { avatarFileKey: existingProvider.avatarFileKey }
            : existingProvider?.avatarUrl
              ? { avatarUrl: existingProvider.avatarUrl }
              : {}),
      order: resolvedOrder
    });

    modelsByProvider.set(record.provider, record.presets.models);

    for (const channel of record.presets.aiproxyChannels) {
      const existingChannel = channelMap.get(channel.channelId);
      const channelAvatarFileKey =
        record.channelAvatarFileKeys?.[channel.avatar] ?? existingChannel?.avatarFileKey;

      channelMap.set(channel.channelId, {
        channelId: channel.channelId,
        name: channel.name,
        avatar: channel.avatar,
        avatarFileKey: channelAvatarFileKey,
        website: channel.website ?? existingChannel?.website,
        order: channel.order ?? existingChannel?.order ?? nextExtraChannelOrder++
      });
    }
  }

  const orderedProviders = [...providerMap.values()].sort(
    (a, b) => a.order - b.order || a.provider.localeCompare(b.provider)
  );
  const providers = sortByPriority(orderedProviders, providerPriority, ({ provider }) => provider);

  const orderedChannels = [...channelMap.values()].sort(
    (a, b) => a.order - b.order || a.channelId - b.channelId
  );
  const aiproxyChannels = sortByPriority(
    orderedChannels,
    channelPriority,
    ({ channelId }) => String(channelId)
  );

  const models: ModelItemType[] = [];
  const emittedProviders = new Set<string>();
  for (const provider of providers) {
    emittedProviders.add(provider.provider);
    const providerModels = modelsByProvider.get(provider.provider);
    if (providerModels?.length) {
      models.push(...providerModels);
    }
  }
  for (const [providerName, providerModels] of modelsByProvider.entries()) {
    if (!emittedProviders.has(providerName) && providerModels.length) {
      models.push(...providerModels);
    }
  }

  let latestUpdatedAt: Date | undefined;
  const providerMetas: ModelPresetProviderMetaItem[] = sortedRecords.map((record) => {
    const updatedAt = record.updatedAt instanceof Date ? record.updatedAt : new Date(record.updatedAt);
    if (!latestUpdatedAt || updatedAt.getTime() > latestUpdatedAt.getTime()) {
      latestUpdatedAt = updatedAt;
    }
    return {
      pluginId: record.pluginId,
      provider: record.provider,
      version: record.version,
      etag: record.etag,
      source: record.source,
      modelCount: record.presets.models.length,
      updatedAt: updatedAt.toISOString()
    };
  });

  return {
    models,
    providers,
    aiproxyChannels,
    meta: {
      ...(latestUpdatedAt ? { updatedAt: latestUpdatedAt.toISOString() } : {}),
      modelCount: models.length,
      providerCount: providers.length,
      providers: providerMetas
    }
  };
};

export class ModelPresetStore {
  private readonly versionKeyStore: VersionKeyStore;
  private snapshot: ModelPresetSnapshot | null = null;
  private reloadPromise: Promise<ModelPresetSnapshot> | null = null;

  constructor(private readonly deps: ModelPresetStoreDeps) {
    this.versionKeyStore = new VersionKeyStore(
      { redisClient: deps.redisClient as RedisClient },
      VERSION_KEY_PREFIX
    );
  }

  async init(): Promise<void> {
    try {
      await this.versionKeyStore.ensureVersionKey(SNAPSHOT_VERSION_KEY);
    } catch (error) {
      logger.warn('Failed to ensure model preset version key in Redis, continuing with DB load', {
        error
      });
    }

    await this.reloadFromDb();
  }

  async getSnapshot(): Promise<ModelPresetSnapshot> {
    if (this.snapshot) {
      let expired = false;
      try {
        expired = await this.versionKeyStore.isVersionKeyExpired(SNAPSHOT_VERSION_KEY);
      } catch (error) {
        logger.warn('Failed to check model preset version key in Redis, serving cached snapshot', {
          error
        });
      }

      if (!expired) {
        return this.snapshot;
      }
    }

    return this.coalescedReload();
  }

  async getModels(): Promise<ModelItemType[]> {
    const snapshot = await this.getSnapshot();
    return snapshot.models;
  }

  async getProviders(publicRemoteFileStorageRepo: Pick<RemoteFileStoragePort, 'getAccessUrl'>) {
    const snapshot = await this.getSnapshot();

    const modelProviders = await Promise.all(
      snapshot.providers.map(async (provider) => {
        const avatar = provider.avatarFileKey
          ? await this.resolveFileKeyUrl(provider.avatarFileKey, publicRemoteFileStorageRepo)
          : provider.avatarUrl
            ? provider.avatarUrl
            : await getModelAvatarUrl(provider.provider, publicRemoteFileStorageRepo);

        return {
          provider: provider.provider,
          value: provider.value,
          avatar
        };
      })
    );

    const aiproxyChannels = await Promise.all(
      snapshot.aiproxyChannels.map(async (channel) => {
        const avatar = channel.avatarFileKey
          ? await this.resolveFileKeyUrl(channel.avatarFileKey, publicRemoteFileStorageRepo)
          : await getChannelAvatarUrl(channel.avatar, publicRemoteFileStorageRepo);

        return {
          channelId: channel.channelId,
          name: channel.name,
          avatar,
          ...(channel.website ? { website: channel.website } : {})
        };
      })
    );

    return {
      modelProviders,
      aiproxyChannels
    };
  }

  async getMeta(): Promise<ModelPresetMetaInfo> {
    const snapshot = await this.getSnapshot();
    return snapshot.meta;
  }

  async installPackages({
    files,
    source
  }: {
    files: ModelPresetUploadFile[];
    source: ModelPresetSourceType;
  }): Promise<Result<ModelPresetInstallOutput>> {
    if (files.length === 0) {
      return failureResult({
        en: 'At least one .pkg or .zip file is required',
        'zh-CN': '请至少上传一个 .pkg 或 .zip 预设包文件'
      });
    }

    let totalUploadBytes = 0;
    for (const file of files) {
      totalUploadBytes += file.buffer.length;
      if (totalUploadBytes > MAX_MODEL_PRESET_BATCH_BYTES) {
        return failureResult({
          en: 'Total uploaded preset package size exceeds 30 MB limit',
          'zh-CN': '上传的预设包总大小超过 30 MB 限制'
        });
      }
      if (!isPkgFileName(file.fileName) && !isZipFileName(file.fileName)) {
        return failureResult({
          en: `Unsupported preset package file: ${file.fileName} (expected .pkg or .zip)`,
          'zh-CN': `不支持的文件格式: ${file.fileName}（仅支持 .pkg 或 .zip）`
        });
      }
    }

    const [pkgInputs, expandErr] = await this.expandUploadedFiles(files);
    if (expandErr) {
      return failureResult(expandErr);
    }

    const [validatedPkgs, validateErr] = await this.validateAllPresetPkgs(pkgInputs);
    if (validateErr) {
      return failureResult(validateErr);
    }

    const modelPresetModel = this.deps.mongoClient.getModel('modelPreset');
    const incomingByPluginId = new Map(
      validatedPkgs.map((item) => [item.info.pluginId, item.presets.provider.provider])
    );
    const existingPluginIdDocs = await modelPresetModel
      .find({ pluginId: { $in: [...incomingByPluginId.keys()] } })
      .lean();
    for (const doc of existingPluginIdDocs) {
      const targetProvider = incomingByPluginId.get(doc.pluginId);
      if (targetProvider && doc.provider !== targetProvider) {
        return failureResult({
          en: `Model preset pluginId "${doc.pluginId}" is already assigned to provider "${doc.provider}" (cannot reassign to "${targetProvider}")`,
          'zh-CN': `模型预设包 ID "${doc.pluginId}" 已被提供商 "${doc.provider}" 占用，不能分配给 "${targetProvider}"`
        });
      }
    }

    const now = new Date();
    const recordsToUpsert: StoredModelPresetRecord[] = [];

    for (const item of validatedPkgs) {
      const { info, presets, logoFile, channelFiles } = item;
      let avatarFileKey: string | undefined;

      if (logoFile) {
        avatarFileKey = buildProviderLogoFileKey(presets.provider.provider, info.etag);
        await this.uploadAssetIfMissing({
          fileKey: avatarFileKey,
          file: logoFile
        });
      }

      const channelAvatarFileKeys: Record<string, string> = {};
      for (const [slug, channelFile] of channelFiles.entries()) {
        const channelFileKey = buildChannelAvatarFileKey(
          presets.provider.provider,
          info.etag,
          slug
        );
        await this.uploadAssetIfMissing({
          fileKey: channelFileKey,
          file: channelFile
        });
        channelAvatarFileKeys[slug] = channelFileKey;
      }

      recordsToUpsert.push({
        pluginId: info.pluginId,
        provider: presets.provider.provider,
        version: info.version,
        etag: info.etag,
        source,
        order: info.meta.order ?? presets.provider.order,
        ...(avatarFileKey ? { avatarFileKey } : {}),
        ...(Object.keys(channelAvatarFileKeys).length > 0 ? { channelAvatarFileKeys } : {}),
        presets,
        updatedAt: now
      });
    }

    await modelPresetModel.bulkWrite(
      recordsToUpsert.map((record) => {
        const setFields: Record<string, unknown> = {
          pluginId: record.pluginId,
          provider: record.provider,
          version: record.version,
          etag: record.etag,
          source: record.source,
          order: record.order,
          presets: record.presets,
          updatedAt: record.updatedAt
        };
        const unsetFields: Record<string, ''> = {};

        if (record.avatarFileKey !== undefined) {
          setFields.avatarFileKey = record.avatarFileKey;
        } else {
          unsetFields.avatarFileKey = '';
        }

        if (record.channelAvatarFileKeys !== undefined) {
          setFields.channelAvatarFileKeys = record.channelAvatarFileKeys;
        } else {
          unsetFields.channelAvatarFileKeys = '';
        }

        return {
          updateOne: {
            filter: { provider: record.provider },
            update: {
              $set: setFields,
              ...(Object.keys(unsetFields).length > 0 ? { $unset: unsetFields } : {})
            },
            upsert: true
          }
        };
      }),
      { ordered: true }
    );

    try {
      await this.versionKeyStore.refreshVersionKey(SNAPSHOT_VERSION_KEY, { syncLocal: true });
    } catch (error) {
      logger.warn('Failed to refresh model preset version key in Redis after install', { error });
    }

    const snapshot = await this.reloadFromDb();

    logger.info('Installed model preset packages', {
      source,
      updatedProviders: recordsToUpsert.map((item) => item.provider),
      modelCount: snapshot.meta.modelCount,
      providerCount: snapshot.meta.providerCount
    });

    return successResult({
      updatedProviders: recordsToUpsert.map((item) => item.provider),
      meta: snapshot.meta
    });
  }

  private async resolveFileKeyUrl(
    fileKey: string,
    publicRemoteFileStorageRepo: Pick<RemoteFileStoragePort, 'getAccessUrl'>
  ): Promise<string> {
    const [url, err] = await publicRemoteFileStorageRepo.getAccessUrl(fileKey);
    if (err) {
      return Promise.reject(err.error ?? err);
    }
    return url;
  }

  private async expandUploadedFiles(
    files: ModelPresetUploadFile[]
  ): Promise<Result<ModelPresetUploadFile[]>> {
    const pkgFiles: ModelPresetUploadFile[] = [];
    let totalExtractedBytes = 0;

    for (const file of files) {
      if (isPkgFileName(file.fileName)) {
        if (file.buffer.length > MAX_MODEL_PRESET_PKG_BYTES) {
          return failureResult({
            en: `Preset package ${file.fileName} exceeds 5 MB limit`,
            'zh-CN': `预设包 ${file.fileName} 超过 5 MB 限制`
          });
        }
        if (detectMimeTypeFromContent(file.buffer) !== 'application/zip') {
          return failureResult({
            en: `Invalid .pkg archive: ${file.fileName}`,
            'zh-CN': `无效的 .pkg 文件: ${file.fileName}`
          });
        }
        totalExtractedBytes += file.buffer.length;
        if (totalExtractedBytes > MAX_MODEL_PRESET_UNCOMPRESSED_BYTES) {
          return failureResult({
            en: 'Total extracted preset packages exceed size limit',
            'zh-CN': '解压后的预设包总大小超出限制'
          });
        }
        pkgFiles.push(file);
        if (pkgFiles.length > MAX_MODEL_PRESET_PKG_COUNT) {
          return failureResult({
            en: `Too many preset packages (max ${MAX_MODEL_PRESET_PKG_COUNT})`,
            'zh-CN': `预设包数量超过上限（最多 ${MAX_MODEL_PRESET_PKG_COUNT} 个）`
          });
        }
        continue;
      }

      if (detectMimeTypeFromContent(file.buffer) !== 'application/zip') {
        return failureResult({
          en: `Invalid .zip archive: ${file.fileName}`,
          'zh-CN': `无效的 .zip 文件: ${file.fileName}`
        });
      }

      let archive: Awaited<ReturnType<typeof openZipEntries>>;
      try {
        archive = await openZipEntries(file.buffer);
      } catch (error) {
        return failureResult(
          {
            en: `Failed to open zip archive: ${file.fileName}`,
            'zh-CN': `解析 zip 压缩包失败: ${file.fileName}`
          },
          error
        );
      }

      try {
        const entryFiles = archive.entries.filter((entry) => !entry.directory);
        if (entryFiles.length === 0) {
          return failureResult({
            en: `Zip archive contains no .pkg files: ${file.fileName}`,
            'zh-CN': `zip 压缩包中不包含任何 .pkg 文件: ${file.fileName}`
          });
        }

        const nonPkgEntry = entryFiles.find((entry) => !isPkgFileName(entry.filename));
        if (nonPkgEntry) {
          return failureResult({
            en: `Zip archive must contain only .pkg files (found ${nonPkgEntry.filename})`,
            'zh-CN': `zip 压缩包内只能包含 .pkg 文件（发现 ${nonPkgEntry.filename}）`
          });
        }

        for (const entry of entryFiles) {
          if (!entry.getBuffer) {
            return failureResult({
              en: `Missing file data for ${entry.filename} in ${file.fileName}`,
              'zh-CN': `zip 包内文件数据缺失: ${entry.filename}`
            });
          }

          let entryBuffer: Buffer;
          try {
            entryBuffer = await entry.getBuffer();
          } catch (error) {
            return failureResult(
              {
                en: `Failed to extract ${entry.filename} from ${file.fileName}`,
                'zh-CN': `解压 zip 包内文件失败: ${entry.filename}`
              },
              error
            );
          }

          if (entryBuffer.length > MAX_MODEL_PRESET_PKG_BYTES) {
            return failureResult({
              en: `Preset package ${entry.filename} exceeds 5 MB limit`,
              'zh-CN': `预设包 ${entry.filename} 超过 5 MB 限制`
            });
          }
          if (detectMimeTypeFromContent(entryBuffer) !== 'application/zip') {
            return failureResult({
              en: `Invalid .pkg file inside zip: ${entry.filename}`,
              'zh-CN': `zip 包内的 .pkg 文件损坏或格式无效: ${entry.filename}`
            });
          }

          totalExtractedBytes += entryBuffer.length;
          if (totalExtractedBytes > MAX_MODEL_PRESET_UNCOMPRESSED_BYTES) {
            return failureResult({
              en: 'Total extracted preset packages exceed size limit',
              'zh-CN': '解压后的预设包总大小超出限制'
            });
          }

          pkgFiles.push({
            fileName: entry.filename,
            buffer: entryBuffer
          });

          if (pkgFiles.length > MAX_MODEL_PRESET_PKG_COUNT) {
            return failureResult({
              en: `Too many preset packages (max ${MAX_MODEL_PRESET_PKG_COUNT})`,
              'zh-CN': `预设包数量超过上限（最多 ${MAX_MODEL_PRESET_PKG_COUNT} 个）`
            });
          }
        }
      } finally {
        await archive.close();
      }
    }

    if (pkgFiles.length === 0) {
      return failureResult({
        en: 'No valid .pkg files found in upload',
        'zh-CN': '未找到有效的 .pkg 模型预设包'
      });
    }

    return successResult(pkgFiles);
  }

  private async validateAllPresetPkgs(
    pkgFiles: ModelPresetUploadFile[]
  ): Promise<Result<ValidatedPresetPkg[]>> {
    const validated: ValidatedPresetPkg[] = [];
    const seenProviders = new Set<string>();
    const seenPluginIds = new Set<string>();

    for (const pkgFile of pkgFiles) {
      const [parsed, parseErr] = await parsePkg({
        input: pkgFile.buffer
      });

      if (parseErr || !parsed) {
        return failureResult(
          {
            en: `Failed to parse model preset package ${pkgFile.fileName}: ${parseErr?.reason.en ?? 'unknown error'}`,
            'zh-CN': `解析模型预设包 ${pkgFile.fileName} 失败: ${parseErr?.reason['zh-CN'] ?? parseErr?.reason.en ?? '未知错误'}`
          },
          parseErr
        );
      }

      if (parsed.info.type !== PluginTypeEnum.model || !parsed.files.presets) {
        return failureResult({
          en: `Package ${pkgFile.fileName} is not a model preset package (got type: ${parsed.info.type})`,
          'zh-CN': `文件 ${pkgFile.fileName} 不是模型预设包（当前类型: ${parsed.info.type}）`
        });
      }

      const presets = ModelPresetDataSchema.parse(json5.parse(parsed.files.presets.buffer.toString()));
      const providerName = presets.provider.provider;

      if (seenProviders.has(providerName)) {
        return failureResult({
          en: `Duplicate model preset provider in batch: ${providerName}`,
          'zh-CN': `批次中包含重复的模型提供商预设: ${providerName}`
        });
      }
      seenProviders.add(providerName);

      if (seenPluginIds.has(parsed.info.pluginId)) {
        return failureResult({
          en: `Duplicate model preset pluginId in batch: ${parsed.info.pluginId}`,
          'zh-CN': `批次中包含重复的模型预设包 ID: ${parsed.info.pluginId}`
        });
      }
      seenPluginIds.add(parsed.info.pluginId);

      const allParsedAssets = [...(parsed.files.logos ?? []), ...(parsed.files.assets ?? [])];
      const fileByName = new Map(allParsedAssets.map((file) => [file.filename, file]));

      const logoFile = fileByName.get(presets.provider.avatar);
      if (!logoFile && !/^https?:\/\//i.test(presets.provider.avatar)) {
        return failureResult({
          en: `Missing provider logo image ${presets.provider.avatar} in ${pkgFile.fileName}`,
          'zh-CN': `模型预设包 ${pkgFile.fileName} 缺少提供商图标文件 ${presets.provider.avatar}`
        });
      }

      const channelFiles = new Map<string, ParsedPkgFile>();
      for (const channel of presets.aiproxyChannels) {
        if (!channel.avatarFile) continue;
        const channelFile = fileByName.get(channel.avatarFile);
        if (!channelFile) {
          return failureResult({
            en: `Missing channel avatar image ${channel.avatarFile} in ${pkgFile.fileName}`,
            'zh-CN': `模型预设包 ${pkgFile.fileName} 缺少渠道图标文件 ${channel.avatarFile}`
          });
        }
        channelFiles.set(channel.avatar, channelFile);
      }

      validated.push({
        info: parsed.info,
        presets,
        logoFile,
        channelFiles
      });
    }

    return successResult(validated);
  }

  private async uploadAssetIfMissing({
    fileKey,
    file
  }: {
    fileKey: string;
    file: ParsedPkgFile;
  }): Promise<void> {
    const objectKey = buildS3ObjectKey(fileKey);
    const existsResult = await this.deps.s3PublicClients.internalClient.checkObjectExists({
      key: objectKey
    });
    if (existsResult.exists) {
      return;
    }

    const ext = path.posix.extname(file.filename) || '.svg';
    await this.deps.s3PublicClients.internalClient.uploadObject({
      key: objectKey,
      body: file.buffer,
      contentType: file.contentType,
      contentDisposition: `inline; filename="logo${ext}"`
    });
  }

  private async coalescedReload(): Promise<ModelPresetSnapshot> {
    if (!this.reloadPromise) {
      this.reloadPromise = this.reloadFromDb().finally(() => {
        this.reloadPromise = null;
      });
    }
    return this.reloadPromise;
  }

  private async reloadFromDb(): Promise<ModelPresetSnapshot> {
    let dbRecords: StoredModelPresetRecord[] = [];
    let dbLoaded = false;
    try {
      const modelPresetModel = this.deps.mongoClient.getModel('modelPreset');
      const rawDocs = await modelPresetModel.find({}).lean();

      dbRecords = rawDocs
        .map((doc) => {
          const parsedPresets = ModelPresetDataSchema.safeParse(doc.presets);
          if (!parsedPresets.success) {
            logger.warn('Skipping malformed model preset record from Mongo', {
              provider: doc.provider,
              pluginId: doc.pluginId,
              error: parsedPresets.error.message
            });
            return null;
          }

          return {
            pluginId: doc.pluginId,
            provider: doc.provider,
            version: doc.version,
            etag: doc.etag,
            source: doc.source === 'marketplace' ? 'marketplace' : 'upload',
            ...(typeof doc.order === 'number' ? { order: doc.order } : {}),
            ...(typeof doc.avatarFileKey === 'string' ? { avatarFileKey: doc.avatarFileKey } : {}),
            ...(doc.channelAvatarFileKeys && typeof doc.channelAvatarFileKeys === 'object'
              ? { channelAvatarFileKeys: doc.channelAvatarFileKeys as Record<string, string> }
              : {}),
            presets: parsedPresets.data,
            updatedAt: doc.updatedAt instanceof Date ? doc.updatedAt : new Date(doc.updatedAt)
          } satisfies StoredModelPresetRecord;
        })
        .filter((item): item is StoredModelPresetRecord => item !== null);
      dbLoaded = true;
    } catch (error) {
      logger.warn('Failed to load model presets from Mongo, falling back to builtin static data', {
        error
      });
      if (this.snapshot) {
        return this.snapshot;
      }
    }

    const nextSnapshot = buildModelPresetSnapshot({
      records: dbRecords,
      providerPriority: this.deps.providerPriority?.() ?? env.MODEL_PROVIDER_PRIORITY,
      channelPriority: this.deps.channelPriority?.() ?? env.MODEL_CHANNEL_PRIORITY
    });

    if (!dbLoaded) {
      return nextSnapshot;
    }

    try {
      await this.versionKeyStore.syncVersionKey(SNAPSHOT_VERSION_KEY);
    } catch (error) {
      logger.warn('Failed to sync model preset version key in Redis', { error });
    }

    this.snapshot = nextSnapshot;
    return nextSnapshot;
  }
}
