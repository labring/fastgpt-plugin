import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';

import { BlobWriter, Uint8ArrayReader, ZipWriter } from '@zip.js/zip.js';
import { describe, expect, it, vi } from 'vitest';

import type { FileObject } from '@domain/value-objects/file/file-object.vo';
import { failureResult, successResult } from '@domain/value-objects/result.vo';

import { PluginPKFFileResolver } from './plugin-pkg-file-resolver.impl';

const zipBuffer = async (entries: { filename: string; buffer: Buffer }[]) => {
  const writer = new ZipWriter(new BlobWriter('application/zip'));

  for (const entry of entries) {
    await writer.add(entry.filename, new Uint8ArrayReader(entry.buffer));
  }

  return Buffer.from(await (await writer.close()).arrayBuffer());
};
const fixturePkgBuffer = () => readFile('test/fixtures/tools/getTime/getTime.pkg');

const createPkgBuffer = async (
  readmeFiles: { filename: string; content: string }[] = [],
  indexContent = 'export default {};\n'
): Promise<Buffer> =>
  zipBuffer([
    { filename: 'index.js', buffer: Buffer.from(indexContent) },
    {
      filename: 'manifest.json',
      buffer: Buffer.from(
        JSON.stringify({
          pluginId: 'readme-demo',
          version: '1.0.0',
          type: 'tool',
          name: { en: 'README demo', 'zh-CN': 'README 示例' },
          icon: 'logo.svg',
          description: { en: 'README demo', 'zh-CN': 'README 示例' },
          toolDescription: 'README demo',
          secretSchema: {}
        })
      )
    },
    ...readmeFiles.map(({ filename, content }) => ({ filename, buffer: Buffer.from(content) }))
  ]);

const fileObject = (fileName: string, buffer: Buffer) =>
  ({
    metaData: {
      fileKey: fileName,
      fileName,
      contentType: 'application/zip',
      size: buffer.length,
      etag: fileName,
      createTime: new Date('2026-01-01T00:00:00Z')
    },
    get fileBuffer() {
      return Promise.resolve(successResult(buffer));
    },
    get fileStream() {
      return Promise.resolve(
        successResult(Readable.from(buffer.length > 0 ? [buffer] : [], { objectMode: false }))
      );
    }
  }) as FileObject;

describe('PluginPKFFileResolver.parsePluginPkg', () => {
  it('preserves the legacy single README file in memory without touching local disk', async () => {
    const pkg = await createPkgBuffer([{ filename: 'README.md', content: 'Legacy README' }]);
    const resolver = new PluginPKFFileResolver({
      pluginRepo: {
        getPluginFileAccessURL: vi.fn().mockResolvedValue(successResult('https://example.com/readme'))
      }
    } as never);

    const [parsed, err] = await resolver.parsePluginPkg(fileObject('tool.pkg', pkg), false);

    expect(err).toBeNull();
    expect(parsed?.files.index.metaData.fileName).toBe('index.js');
    expect(parsed?.files.manifest.metaData.fileName).toBe('manifest.json');
    expect(parsed?.files.readme?.metaData.fileName).toBe('README.md');
    expect(parsed?.files).not.toHaveProperty('readmes');

    const [readmeBuf] = await parsed!.files.readme!.fileBuffer;
    expect(readmeBuf?.toString('utf8')).toBe('Legacy README');
  });

  it('resolves each README variant in memory with its stable filename and locale', async () => {
    const pkg = await createPkgBuffer([
      { filename: 'README.md', content: 'Legacy README' },
      { filename: 'README.en.md', content: 'English README' },
      { filename: 'README.zh-CN.md', content: '简体中文 README' },
      { filename: 'README.zh-Hant.md', content: '繁體中文 README' }
    ]);
    const resolver = new PluginPKFFileResolver({
      pluginRepo: {
        getPluginFileAccessURL: vi.fn().mockResolvedValue(successResult('https://example.com/readme'))
      }
    } as never);

    const [parsed, err] = await resolver.parsePluginPkg(fileObject('tool.pkg', pkg), false);

    expect(err).toBeNull();
    expect(parsed?.files.readme?.metaData.fileName).toBe('README.md');
    expect(parsed?.files.readmes).toMatchObject({
      en: { metaData: { fileName: 'README.en.md' } },
      'zh-CN': { metaData: { fileName: 'README.zh-CN.md' } },
      'zh-Hant': { metaData: { fileName: 'README.zh-Hant.md' } }
    });
    expect(parsed?.files.assets).toBeUndefined();

    const [zhCnBuf] = await parsed!.files.readmes!['zh-CN']!.fileBuffer;
    expect(zhCnBuf?.toString('utf8')).toBe('简体中文 README');
  });

  it('keeps the no-README result shape for older packages', async () => {
    const pkg = await createPkgBuffer();
    const resolver = new PluginPKFFileResolver({
      pluginRepo: {}
    } as never);

    const [parsed, err] = await resolver.parsePluginPkg(fileObject('tool.pkg', pkg), false);

    expect(err).toBeNull();
    expect(parsed?.files.index.metaData.fileName).toBe('index.js');
    expect(parsed?.files.manifest.metaData.fileName).toBe('manifest.json');
    expect(parsed?.files).not.toHaveProperty('readme');
    expect(parsed?.files).not.toHaveProperty('readmes');
  });

  it('returns failure when reading the pkg file buffer fails', async () => {
    const failingPkgFile = {
      ...fileObject('tool.pkg', Buffer.alloc(0)),
      get fileBuffer() {
        return Promise.resolve(failureResult({ en: 'read failed', 'zh-CN': '读取失败' }));
      }
    } as FileObject;
    const resolver = new PluginPKFFileResolver({
      pluginRepo: {}
    } as never);

    const [parsed, err] = await resolver.parsePluginPkg(failingPkgFile, false);

    expect(parsed).toBeNull();
    expect(err?.reason.en).toBe('get file buffer error');
  });
});

describe('PluginPKFFileResolver.parsePluginZipFiles', () => {
  it('rejects zip packages that contain non-pkg files', async () => {
    const toolPkg = await fixturePkgBuffer();
    const bundle = await zipBuffer([
      {
        filename: 'tool.pkg',
        buffer: toolPkg
      },
      {
        filename: 'README.md',
        buffer: Buffer.from('demo')
      }
    ]);
    const resolver = new PluginPKFFileResolver({
      pluginRepo: {}
    } as never);

    const [, err] = await resolver.parsePluginZipFiles(fileObject('bundle.zip', bundle));

    expect(err?.reason.en).toBe('Zip package must contain only .pkg files');
  });

  it('extracts pkg files from a zip package into in-memory FileObjects', async () => {
    const firstPkg = await fixturePkgBuffer();
    const secondPkg = await createPkgBuffer([], `export const large = "${'x'.repeat(256 * 1024)}";\n`);
    const bundle = await zipBuffer([
      {
        filename: 'first.pkg',
        buffer: firstPkg
      },
      {
        filename: 'nested/second.pkg',
        buffer: secondPkg
      }
    ]);
    const resolver = new PluginPKFFileResolver({
      pluginRepo: {}
    } as never);

    const [files, err] = await resolver.parsePluginZipFiles(fileObject('bundle.zip', bundle));

    expect(err).toBeNull();
    expect(files).toHaveLength(2);
    expect(files?.[0]?.metaData).toMatchObject({
      fileName: 'first.pkg',
      contentType: 'application/zip',
      size: firstPkg.length
    });
    expect(files?.[1]?.metaData).toMatchObject({
      fileName: 'nested/second.pkg',
      contentType: 'application/zip',
      size: secondPkg.length
    });
    expect(files?.[0]?.metaData.fileKey).not.toBe(files?.[1]?.metaData.fileKey);

    const [firstBuf] = await files![0]!.fileBuffer;
    const [secondBuf] = await files![1]!.fileBuffer;
    expect(firstBuf?.equals(firstPkg)).toBe(true);
    expect(secondBuf?.equals(secondPkg)).toBe(true);
  });

  it('returns failure when reading the uploaded zip buffer fails', async () => {
    const failingZipFile = {
      ...fileObject('bundle.zip', Buffer.alloc(0)),
      get fileBuffer() {
        return Promise.resolve(failureResult({ en: 'read failed', 'zh-CN': '读取失败' }));
      }
    } as FileObject;
    const resolver = new PluginPKFFileResolver({
      pluginRepo: {}
    } as never);

    const [files, err] = await resolver.parsePluginZipFiles(failingZipFile);

    expect(files).toBeNull();
    expect(err?.reason.en).toBe('Failed to read uploaded zip package');
  });

  it('returns failure when the zip package itself is corrupt', async () => {
    const resolver = new PluginPKFFileResolver({
      pluginRepo: {}
    } as never);

    const [files, err] = await resolver.parsePluginZipFiles(
      fileObject('broken.zip', Buffer.from('not-a-valid-zip'))
    );

    expect(files).toBeNull();
    expect(err?.reason.en).toBe('Failed to parse zip package');
  });

  it('rejects a .pkg entry inside a zip whose content is not a valid zip archive', async () => {
    const bundle = await zipBuffer([
      {
        filename: 'fake.pkg',
        buffer: Buffer.from('plain text masquerading as pkg')
      }
    ]);
    const resolver = new PluginPKFFileResolver({
      pluginRepo: {}
    } as never);

    const [files, err] = await resolver.parsePluginZipFiles(fileObject('bundle.zip', bundle));

    expect(files).toBeNull();
    expect(err?.reason.en).toBe('Invalid pkg file in zip package: fake.pkg');
  });

  it('returns failure when extracting a corrupt .pkg entry from a zip fails', async () => {
    const payload = Buffer.from('x'.repeat(4096));
    const bundle = await zipBuffer([
      {
        filename: 'corrupt.pkg',
        buffer: payload
      }
    ]);
    // Corrupt the compressed entry stream right after the local file header + filename + extra field
    const filenameLen = bundle.readUInt16LE(26);
    const extraFieldLen = bundle.readUInt16LE(28);
    const dataOffset = 30 + filenameLen + extraFieldLen;
    const tampered = Buffer.from(bundle);
    for (let i = 0; i < 8; i++) {
      tampered[dataOffset + i] = (tampered[dataOffset + i]! ^ 0xff) & 0xff;
    }

    const resolver = new PluginPKFFileResolver({
      pluginRepo: {}
    } as never);

    const [files, err] = await resolver.parsePluginZipFiles(fileObject('bundle.zip', tampered));

    expect(files).toBeNull();
    expect(err?.reason.en).toBe('Failed to read pkg file in zip package: corrupt.pkg');
  });
});
