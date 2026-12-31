import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Readable } from 'node:stream';

import json5 from 'json5';

import { ModelPresetDataSchema } from '@domain/entities/model-preset.entity';
import { type PluginType, PluginTypeEnum } from '@domain/entities/plugin.entity';
import { detectFileMimeType, type MIMEType } from '@domain/value-objects/file/MIME.vo';
import type { I18nLangType } from '@domain/value-objects/i18n-string.vo';
import { validatePluginReadmeFilenames } from '@domain/value-objects/plugin/readme-filenames.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import { bufferToReadable } from '@shared/utils/buffer';

import { iterZipEntries } from './pkg';
import { loadPlugin } from './plugin-loader';

const IMAGE_CONTENT_TYPES = new Set<MIMEType>([
  'image/svg+xml',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp'
]);
const README_FILE_LOCALE_BY_NAME: Record<string, I18nLangType> = {
  'README.en.md': 'en',
  'README.zh-CN.md': 'zh-CN',
  'README.zh-Hant.md': 'zh-Hant'
};
const MAX_PKG_ENTRY_COUNT = 200;
const MAX_PKG_UNCOMPRESSED_BYTES = 60 * 1024 * 1024; // 60 MB
const MAX_MODEL_PKG_UNCOMPRESSED_BYTES = 5 * 1024 * 1024; // 5 MB

const isSafeArchivePath = (filename: string): boolean => {
  if (!filename || filename.includes('\0') || filename.includes('\\')) {
    return false;
  }
  if (filename.startsWith('/') || filename.endsWith('/')) {
    return false;
  }
  const segments = filename.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return false;
  }
  const normalized = path.posix.normalize(filename);
  return normalized === filename && !normalized.startsWith('../') && normalized !== '..';
};

const isUnderAssetsDir = (filename: string): boolean => {
  const normalized = path.posix.normalize(filename);
  return normalized.startsWith('assets/') && !normalized.startsWith('assets/..');
};

const validateReadmeFilenames = (files: PkgFileEntry[]): Result => {
  const validation = validatePluginReadmeFilenames(files.map(({ filename }) => filename));
  if (!validation.valid) {
    return failureResult({
      en: validation.error,
      'zh-CN': `插件包中的 README 文件名无效: ${validation.error}`
    });
  }
  return successResult(undefined);
};

export type ParsedPkgFile = {
  filename: string;
  contentType: MIMEType;
  size: number;
  buffer: Buffer;
  stream: Readable;
};

export type ParsedPkgFiles = {
  index?: ParsedPkgFile;
  manifest: ParsedPkgFile;
  presets?: ParsedPkgFile;
  readme?: ParsedPkgFile;
  readmes?: Partial<Record<I18nLangType, ParsedPkgFile>>;
  assets?: ParsedPkgFile[];
  logos?: ParsedPkgFile[];
};

export type ParsePkgParams = {
  input: Buffer | Readable;
  getAccessURL?: (arg: {
    pluginId: string;
    version: string;
    filePath: string[];
    etag: string;
  }) => Promise<Result<string>>;
};

const createParsedPkgFile = (filename: string, buffer: Buffer): ParsedPkgFile => ({
  filename,
  contentType: detectFileMimeType(buffer, filename),
  size: buffer.length,
  buffer,
  stream: bufferToReadable(buffer)
});

type PkgFileEntry = {
  filename: string;
  buffer: Buffer;
};

const md5 = (input: string | Buffer): string => createHash('md5').update(input).digest('hex');

const getPkgEtag = (files: PkgFileEntry[]): string => {
  const hash = createHash('md5');
  const sortedFiles = [...files].sort((a, b) => {
    if (a.filename < b.filename) return -1;
    if (a.filename > b.filename) return 1;
    return 0;
  });

  for (const file of sortedFiles) {
    hash.update(file.filename);
    hash.update('\0');
    hash.update(md5(file.buffer));
    hash.update('\0');
    hash.update(String(file.buffer.length));
    hash.update('\n');
  }

  return hash.digest('hex').slice(0, 8);
};

export const parsePkg = async ({
  input,
  getAccessURL
}: ParsePkgParams): Promise<Result<{ info: PluginType; files: ParsedPkgFiles }>> => {
  const fileEntries: PkgFileEntry[] = [];
  const seenFilenames = new Set<string>();
  let totalUncompressedBytes = 0;

  try {
    for await (const entry of iterZipEntries(input)) {
      if (entry.directory || !entry.getBuffer) continue;

      if (!isSafeArchivePath(entry.filename)) {
        return failureResult({
          en: `Invalid file path in plugin package: ${entry.filename}`,
          'zh-CN': `插件包包含非法文件路径: ${entry.filename}`
        });
      }

      if (seenFilenames.has(entry.filename)) {
        return failureResult({
          en: `Duplicate file in plugin package: ${entry.filename}`,
          'zh-CN': `插件包包含重复文件: ${entry.filename}`
        });
      }
      seenFilenames.add(entry.filename);

      if (fileEntries.length >= MAX_PKG_ENTRY_COUNT) {
        return failureResult({
          en: `Plugin package contains too many files (max ${MAX_PKG_ENTRY_COUNT})`,
          'zh-CN': `插件包文件数量超过限制（最多 ${MAX_PKG_ENTRY_COUNT} 个）`
        });
      }

      try {
        const buffer = await entry.getBuffer();
        totalUncompressedBytes += buffer.length;
        if (totalUncompressedBytes > MAX_PKG_UNCOMPRESSED_BYTES) {
          return failureResult({
            en: 'Plugin package uncompressed size exceeds limit',
            'zh-CN': '插件包解压后体积超出限制'
          });
        }
        fileEntries.push({
          filename: entry.filename,
          buffer
        });
      } catch (bufferErr) {
        return failureResult(
          {
            en: `Failed to read extracted file: ${entry.filename}`,
            'zh-CN': `读取解压文件失败: ${entry.filename}`
          },
          bufferErr
        );
      }
    }
  } catch (error) {
    return failureResult(
      {
        en: 'Failed to read plugin package',
        'zh-CN': '读取插件包失败'
      },
      error
    );
  }

  const [, readmeFilenameErr] = validateReadmeFilenames(fileEntries);
  if (readmeFilenameErr) {
    return failureResult(readmeFilenameErr);
  }

  const etag = getPkgEtag(fileEntries);
  const availableFiles = fileEntries.map((entry) => entry.filename);
  const availableFileSet = new Set(availableFiles);

  let index: ParsedPkgFile | undefined;
  let manifest: ParsedPkgFile | undefined;
  let manifestText: string | undefined;
  let presets: ParsedPkgFile | undefined;
  let presetsText: string | undefined;
  let readme: ParsedPkgFile | undefined;
  const readmes: Partial<Record<I18nLangType, ParsedPkgFile>> = {};
  const assets: ParsedPkgFile[] = [];
  const logos: ParsedPkgFile[] = [];

  for (const entry of fileEntries) {
    const file = createParsedPkgFile(entry.filename, entry.buffer);

    if (entry.filename === 'index.js') {
      index = file;
      continue;
    }

    if (entry.filename === 'manifest.json') {
      manifest = file;
      manifestText = entry.buffer.toString();
      continue;
    }

    if (entry.filename === 'presets.json') {
      presets = file;
      presetsText = entry.buffer.toString();
      continue;
    }

    if (entry.filename === 'README.md') {
      readme = file;
      continue;
    }

    const readmeLocale = README_FILE_LOCALE_BY_NAME[entry.filename];
    if (readmeLocale) {
      readmes[readmeLocale] = file;
      continue;
    }

    if (isUnderAssetsDir(entry.filename) && IMAGE_CONTENT_TYPES.has(file.contentType)) {
      assets.push(file);
      continue;
    }

    if (
      path.posix.dirname(entry.filename) === '.' &&
      /^([^.]+\.|)logo\./i.test(path.posix.basename(entry.filename)) &&
      IMAGE_CONTENT_TYPES.has(file.contentType)
    ) {
      logos.push(file);
    }
  }

  if (!manifest) {
    return failureResult({
      en: 'Missing manifest.json in plugin package',
      'zh-CN': '插件包缺少 manifest.json'
    });
  }

  const [info, infoErr] = await loadPlugin({
    manifest: manifestText ?? '',
    etag,
    availableFiles,
    getAccessURL: getAccessURL
      ? async ({ filePath, pluginId, version }) =>
          getAccessURL({
            filePath,
            pluginId,
            version,
            etag
          })
      : undefined
  });

  if (infoErr) {
    return failureResult(
      {
        en: 'Can not load plugin',
        'zh-CN': '无法加载插件'
      },
      infoErr
    );
  }

  if (info.type === PluginTypeEnum.model) {
    if (totalUncompressedBytes > MAX_MODEL_PKG_UNCOMPRESSED_BYTES) {
      return failureResult({
        en: 'Model preset package uncompressed size exceeds 5 MB limit',
        'zh-CN': '模型预设包解压后体积超过 5 MB 限制'
      });
    }

    if (!presets || presetsText === undefined) {
      return failureResult({
        en: 'Missing presets.json in model preset package',
        'zh-CN': '模型预设包缺少 presets.json'
      });
    }

    let rawPresets: unknown;
    try {
      rawPresets = json5.parse(presetsText);
    } catch (error) {
      return failureResult(
        {
          en: 'Invalid presets.json in model preset package',
          'zh-CN': '模型预设包中的 presets.json 解析失败'
        },
        error
      );
    }

    const parsedPresets = ModelPresetDataSchema.safeParse(rawPresets);
    if (!parsedPresets.success) {
      return failureResult(
        {
          en: `Invalid presets.json schema: ${parsedPresets.error.message}`,
          'zh-CN': `模型预设数据格式无效: ${parsedPresets.error.message}`
        },
        parsedPresets.error
      );
    }

    if (parsedPresets.data.provider.provider !== info.meta.provider) {
      return failureResult({
        en: `Provider mismatch between manifest.json (${info.meta.provider}) and presets.json (${parsedPresets.data.provider.provider})`,
        'zh-CN': `manifest.json 与 presets.json 中的提供商名称不一致`
      });
    }

    const mismatchedModel = parsedPresets.data.models.find(
      (model) => model.provider !== parsedPresets.data.provider.provider
    );
    if (mismatchedModel) {
      return failureResult({
        en: `Model ${mismatchedModel.model} has mismatched provider ${mismatchedModel.provider}`,
        'zh-CN': `模型 ${mismatchedModel.model} 的提供商与包声明不一致`
      });
    }

    const providerAvatar = parsedPresets.data.provider.avatar;
    if (!/^https?:\/\//i.test(providerAvatar) && !availableFileSet.has(providerAvatar)) {
      return failureResult({
        en: `Missing provider avatar file in model preset package: ${providerAvatar}`,
        'zh-CN': `模型预设包缺少提供商图标文件: ${providerAvatar}`
      });
    }

    for (const channel of parsedPresets.data.aiproxyChannels) {
      if (channel.avatarFile && !availableFileSet.has(channel.avatarFile)) {
        return failureResult({
          en: `Missing channel avatar file in model preset package: ${channel.avatarFile}`,
          'zh-CN': `模型预设包缺少渠道图标文件: ${channel.avatarFile}`
        });
      }
    }

    return successResult({
      info,
      files: {
        manifest,
        presets,
        ...(readme ? { readme } : {}),
        ...(Object.keys(readmes).length > 0 ? { readmes } : {}),
        ...(assets.length ? { assets } : {}),
        ...(logos.length ? { logos } : {})
      }
    });
  }

  if (!index) {
    return failureResult({
      en: 'Missing index.js in plugin package',
      'zh-CN': '插件包缺少 index.js'
    });
  }

  return successResult({
    info,
    files: {
      index,
      manifest,
      ...(readme ? { readme } : {}),
      ...(Object.keys(readmes).length > 0 ? { readmes } : {}),
      ...(assets.length ? { assets } : {}),
      ...(logos.length ? { logos } : {})
    }
  });
};
