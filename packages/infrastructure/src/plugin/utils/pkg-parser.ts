import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Readable } from 'node:stream';

import type { PluginType } from '@domain/entities/plugin.entity';
import { createError } from '@domain/value-objects/error.vo';
import { detectFileMimeType, type MIMEType } from '@domain/value-objects/file/MIME.vo';
import type { I18nLangType } from '@domain/value-objects/i18n-string.vo';
import { validatePluginReadmeFilenames } from '@domain/value-objects/plugin/readme-filenames.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import { bufferToReadable } from '@shared/utils/buffer';

import { ErrorCode } from '../../errors/error.registry';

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

const validateReadmeFilenames = (files: PkgFileEntry[]): Result => {
  const validation = validatePluginReadmeFilenames(files.map(({ filename }) => filename));
  if (!validation.valid) {
    const reason = {
      en: validation.error,
      'zh-CN': `插件包中的 README 文件名无效: ${validation.error}`
    };
    return failureResult(
      createError(ErrorCode.badRequest, {
        message: reason.en,
        reason
      })
    );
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
  index: ParsedPkgFile;
  manifest: ParsedPkgFile;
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

  try {
    for await (const entry of iterZipEntries(input)) {
      if (entry.directory || !entry.getBuffer) continue;

      try {
        const buffer = await entry.getBuffer();
        fileEntries.push({
          filename: entry.filename,
          buffer
        });
      } catch (bufferErr) {
        const reason = {
          en: `Failed to read extracted file: ${entry.filename}`,
          'zh-CN': `读取解压文件失败: ${entry.filename}`
        };
        return failureResult(
          createError(ErrorCode.badRequest, {
            message: reason.en,
            reason,
            cause: bufferErr
          })
        );
      }
    }
  } catch (error) {
    const reason = {
      en: 'Failed to read plugin package',
      'zh-CN': '读取插件包失败'
    };
    return failureResult(
      createError(ErrorCode.badRequest, {
        message: reason.en,
        reason,
        cause: error
      })
    );
  }

  const [, readmeFilenameErr] = validateReadmeFilenames(fileEntries);
  if (readmeFilenameErr) {
    return failureResult(readmeFilenameErr);
  }

  const etag = getPkgEtag(fileEntries);
  const availableFiles = fileEntries.map((entry) => entry.filename);

  let index: ParsedPkgFile | undefined;
  let manifest: ParsedPkgFile | undefined;
  let manifestText: string | undefined;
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

    if (entry.filename === 'README.md') {
      readme = file;
      continue;
    }

    const readmeLocale = README_FILE_LOCALE_BY_NAME[entry.filename];
    if (readmeLocale) {
      readmes[readmeLocale] = file;
      continue;
    }

    if (path.posix.dirname(entry.filename) === 'assets' && IMAGE_CONTENT_TYPES.has(file.contentType)) {
      assets.push(file);
      continue;
    }

    if (
      path.dirname(entry.filename) === '.' &&
      /^([^.]+\.|)logo\./i.test(path.basename(entry.filename)) &&
      IMAGE_CONTENT_TYPES.has(file.contentType)
    ) {
      logos.push(file);
    }
  }

  if (!index) {
    const reason = {
      en: 'Missing index.js in plugin package',
      'zh-CN': '插件包缺少 index.js'
    };
    return failureResult(
      createError(ErrorCode.badRequest, {
        message: reason.en,
        reason
      })
    );
  }

  if (!manifest) {
    const reason = {
      en: 'Missing manifest.json in plugin package',
      'zh-CN': '插件包缺少 manifest.json'
    };
    return failureResult(
      createError(ErrorCode.badRequest, {
        message: reason.en,
        reason
      })
    );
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
    const reason = {
      en: 'Can not load plugin',
      'zh-CN': '无法加载插件'
    };
    if (
      infoErr.code === ErrorCode.validationFailed ||
      infoErr.code === ErrorCode.badRequest
    ) {
      return failureResult(
        createError(infoErr.code, {
          message: reason.en,
          reason,
          cause: infoErr
        })
      );
    }
    return failureResult(reason, infoErr);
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
