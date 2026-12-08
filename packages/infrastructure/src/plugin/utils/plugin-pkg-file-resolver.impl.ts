import { Uint8ArrayWriter } from '@zip.js/zip.js';

import type { PluginType } from '@domain/entities/plugin.entity';
import { type PluginPKGFilePort } from '@domain/ports/plugin/plugin-pkg-file.port';
import type { PluginRepoPort } from '@domain/ports/plugin/plugin-repo.port';
import {
  createMemoryFileObject,
  type FileObject
} from '@domain/value-objects/file/file-object.vo';
import { detectMimeTypeFromContent } from '@domain/value-objects/file/MIME.vo';
import { type PkgContentFileObjects } from '@domain/value-objects/file/pkg-file.vo';
import { I18nLangSchema } from '@domain/value-objects/i18n-string.vo';
import type { PluginSourceType } from '@domain/value-objects/plugin.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';

import { openZipReader } from './pkg';
import { type ParsedPkgFile, parsePkg } from './pkg-parser';

export type PluginFileResolverDeps = {
  pluginRepo: PluginRepoPort;
};

const readZipEntryBuffer = async (entry: {
  filename: string;
  getData: (writer: Uint8ArrayWriter) => Promise<Uint8Array>;
}): Promise<Result<Buffer>> => {
  try {
    const data = await entry.getData(new Uint8ArrayWriter());
    return successResult(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  } catch (entryErr) {
    return failureResult(
      {
        en: `Failed to read pkg file in zip package: ${entry.filename}`,
        'zh-CN': `读取 zip 包内 pkg 文件失败: ${entry.filename}`
      },
      entryErr
    );
  }
};

export class PluginPKFFileResolver implements PluginPKGFilePort {
  constructor(private deps: PluginFileResolverDeps) {}

  private createParsedFileObject(file: ParsedPkgFile): FileObject {
    return createMemoryFileObject({
      file: file.buffer,
      fileName: file.filename,
      contentType: file.contentType
    });
  }

  async parsePluginZipFiles(zipFile: FileObject): Promise<Result<FileObject[]>> {
    const [buffer, bufferErr] = await zipFile.fileBuffer;

    if (bufferErr) {
      return failureResult(
        {
          en: 'Failed to read uploaded zip package',
          'zh-CN': '读取上传的 zip 包失败'
        },
        bufferErr
      );
    }

    const zipReader = openZipReader(buffer);

    try {
      const entries = await zipReader.getEntries();
      const files = entries.filter((entry) => !entry.directory);
      const invalidFile = files.find((entry) => !entry.filename.toLowerCase().endsWith('.pkg'));

      if (files.length === 0 || invalidFile) {
        return failureResult({
          en: 'Zip package must contain only .pkg files',
          'zh-CN': 'zip 包内只能包含 .pkg 文件'
        });
      }

      const pkgFiles: FileObject[] = [];

      for (const entry of files) {
        if (!('getData' in entry) || typeof entry.getData !== 'function') {
          return failureResult({
            en: `Missing file stream in zip package: ${entry.filename}`,
            'zh-CN': `zip 包内文件流缺失: ${entry.filename}`
          });
        }

        const [entryBuffer, entryErr] = await readZipEntryBuffer(entry);
        if (entryErr) {
          return failureResult(entryErr);
        }

        if (detectMimeTypeFromContent(entryBuffer) !== 'application/zip') {
          return failureResult({
            en: `Invalid pkg file in zip package: ${entry.filename}`,
            'zh-CN': `zip 包内 pkg 文件无效: ${entry.filename}`
          });
        }

        pkgFiles.push(
          createMemoryFileObject({
            file: entryBuffer,
            fileName: entry.filename,
            contentType: 'application/zip'
          })
        );
      }

      return successResult(pkgFiles);
    } catch (error) {
      return failureResult(
        {
          en: 'Failed to parse zip package',
          'zh-CN': '解析 zip 包失败'
        },
        error
      );
    } finally {
      await zipReader.close().catch(() => {});
    }
  }

  async parsePluginPkg(
    pkgFile: FileObject,
    pending: boolean,
    source: PluginSourceType = 'system'
  ): Promise<
    Result<{
      files: PkgContentFileObjects;
      info: PluginType;
    }>
  > {
    const [buffer, err] = await pkgFile.fileBuffer;

    if (err) {
      return failureResult({ en: 'get file buffer error', 'zh-CN': '获取文件缓冲区错误' }, err);
    }

    const [parsed, parseErr] = await parsePkg({
      input: buffer,
      getAccessURL: async ({ filePath, pluginId, version, etag }) => {
        return this.deps.pluginRepo.getPluginFileAccessURL(
          {
            etag,
            pluginId,
            version
          },
          filePath,
          pending,
          source
        );
      }
    });

    if (parseErr) {
      return failureResult(
        {
          en: 'Can not load plugin',
          'zh-CN': '无法加载插件'
        },
        parseErr
      );
    }

    const result: PkgContentFileObjects = {
      index: this.createParsedFileObject(parsed.files.index),
      manifest: this.createParsedFileObject(parsed.files.manifest)
    };

    if (parsed.files.readme) {
      result.readme = this.createParsedFileObject(parsed.files.readme);
    }

    if (parsed.files.readmes) {
      const readmes: NonNullable<PkgContentFileObjects['readmes']> = {};

      for (const locale of I18nLangSchema.options) {
        const parsedReadme = parsed.files.readmes[locale];
        if (!parsedReadme) continue;

        readmes[locale] = this.createParsedFileObject(parsedReadme);
      }

      if (Object.keys(readmes).length > 0) {
        result.readmes = readmes;
      }
    }

    if (parsed.files.assets?.length) {
      result.assets = parsed.files.assets.map((asset) => this.createParsedFileObject(asset));
    }

    if (parsed.files.logos?.length) {
      result.logos = parsed.files.logos.map((logo) => this.createParsedFileObject(logo));
    }

    return successResult({
      files: result,
      info: parsed.info
    });
  }
}
