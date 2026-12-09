import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';

import { BlobWriter, Uint8ArrayReader, ZipWriter } from '@zip.js/zip.js';
import { describe, expect, it, vi } from 'vitest';

import type { PluginRepoPort } from '@domain/ports/plugin/plugin-repo.port';
import type { FileObject } from '@domain/value-objects/file/file-object.vo';
import { failureResult, successResult } from '@domain/value-objects/result.vo';

import { PluginPKFFileResolver } from './plugin-pkg-file-resolver.impl';

const createResolver = (pluginRepo: Partial<PluginRepoPort> = {}) =>
  new PluginPKFFileResolver({
    pluginRepo: pluginRepo as unknown as PluginRepoPort
  });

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
    const resolver = createResolver({
      getPluginFileAccessURL: vi.fn().mockResolvedValue(successResult('https://example.com/readme'))
    });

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
    const resolver = createResolver({
      getPluginFileAccessURL: vi.fn().mockResolvedValue(successResult('https://example.com/readme'))
    });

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
    const resolver = createResolver();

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
    const resolver = createResolver();

    const [parsed, err] = await resolver.parsePluginPkg(failingPkgFile, false);

    expect(parsed).toBeNull();
    expect(err?.reason.en).toBe('get file buffer error');
  });
});

describe('PluginPKFFileResolver.forEachPluginZipPkg', () => {
  it('rejects zip packages that contain non-pkg files before invoking callback', async () => {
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
    const resolver = createResolver();
    const onPkgFile = vi.fn();

    const [, err] = await resolver.forEachPluginZipPkg(fileObject('bundle.zip', bundle), onPkgFile);

    expect(err?.reason.en).toBe('Zip package must contain only .pkg files');
    expect(onPkgFile).not.toHaveBeenCalled();
  });

  it('extracts and streams pkg files from a zip package one entry at a time', async () => {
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
    const resolver = createResolver();
    const seen: { metaData: FileObject['metaData']; buffer: Buffer }[] = [];

    const [, err] = await resolver.forEachPluginZipPkg(
      fileObject('bundle.zip', bundle),
      async (pkgFileResult) => {
        const [pkgFile, entryErr] = pkgFileResult;
        expect(entryErr).toBeNull();
        const [buf] = await pkgFile!.fileBuffer;
        seen.push({ metaData: pkgFile!.metaData, buffer: buf! });
      }
    );

    expect(err).toBeNull();
    expect(seen).toHaveLength(2);
    expect(seen[0]?.metaData).toMatchObject({
      fileName: 'first.pkg',
      contentType: 'application/zip',
      size: firstPkg.length
    });
    expect(seen[1]?.metaData).toMatchObject({
      fileName: 'nested/second.pkg',
      contentType: 'application/zip',
      size: secondPkg.length
    });
    expect(seen[0]?.metaData.fileKey).not.toBe(seen[1]?.metaData.fileKey);
    expect(seen[0]?.buffer.equals(firstPkg)).toBe(true);
    expect(seen[1]?.buffer.equals(secondPkg)).toBe(true);
  });

  it('returns failure when reading the uploaded zip buffer fails', async () => {
    const failingZipFile = {
      ...fileObject('bundle.zip', Buffer.alloc(0)),
      get fileBuffer() {
        return Promise.resolve(failureResult({ en: 'read failed', 'zh-CN': '读取失败' }));
      }
    } as FileObject;
    const resolver = createResolver();
    const onPkgEntry = vi.fn();

    const [, err] = await resolver.forEachPluginZipPkg(failingZipFile, onPkgEntry);

    expect(err?.reason.en).toBe('Failed to read uploaded zip package');
    expect(onPkgEntry).not.toHaveBeenCalled();
  });

  it('returns failure when the zip package itself is corrupt', async () => {
    const resolver = createResolver();
    const onPkgEntry = vi.fn();

    const [, err] = await resolver.forEachPluginZipPkg(
      fileObject('broken.zip', Buffer.from('not-a-valid-zip')),
      onPkgEntry
    );

    expect(err?.reason.en).toBe('Failed to parse zip package');
    expect(onPkgEntry).not.toHaveBeenCalled();
  });

  it('reports invalid .pkg entries per entry and continues extracting subsequent entries', async () => {
    const validPkg = await fixturePkgBuffer();
    const bundle = await zipBuffer([
      {
        filename: 'first.pkg',
        buffer: validPkg
      },
      {
        filename: 'fake.pkg',
        buffer: Buffer.from('plain text masquerading as pkg')
      },
      {
        filename: 'third.pkg',
        buffer: validPkg
      }
    ]);
    const resolver = createResolver();
    const received: { fileName: string; ok: boolean; errorEn?: string }[] = [];

    const [, err] = await resolver.forEachPluginZipPkg(
      fileObject('bundle.zip', bundle),
      async (pkgFileResult, entryFileName) => {
        const [, entryErr] = pkgFileResult;
        received.push({
          fileName: entryFileName,
          ok: entryErr === null,
          errorEn: entryErr?.reason.en
        });
      }
    );

    expect(err).toBeNull();
    expect(received).toEqual([
      { fileName: 'first.pkg', ok: true, errorEn: undefined },
      {
        fileName: 'fake.pkg',
        ok: false,
        errorEn: 'Invalid pkg file in zip package: fake.pkg'
      },
      { fileName: 'third.pkg', ok: true, errorEn: undefined }
    ]);
  });

  it('reports corrupt .pkg entry extraction errors per entry without failing the outer zip', async () => {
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

    const resolver = createResolver();
    const seenErrors: { entryFileName: string; reasonEn?: string }[] = [];

    const [, err] = await resolver.forEachPluginZipPkg(
      fileObject('bundle.zip', tampered),
      async (pkgFileResult, entryFileName) => {
        const [, entryErr] = pkgFileResult;
        seenErrors.push({ entryFileName, reasonEn: entryErr?.reason.en });
      }
    );

    expect(err).toBeNull();
    expect(seenErrors).toEqual([
      {
        entryFileName: 'corrupt.pkg',
        reasonEn: 'Failed to read pkg file in zip package: corrupt.pkg'
      }
    ]);
  });

  it('propagates unexpected callback exceptions instead of rewriting them as zip parse errors', async () => {
    const validPkg = await fixturePkgBuffer();
    const bundle = await zipBuffer([
      {
        filename: 'first.pkg',
        buffer: validPkg
      }
    ]);
    const resolver = createResolver();

    await expect(
      resolver.forEachPluginZipPkg(fileObject('bundle.zip', bundle), async () => {
        throw new Error('unexpected callback boom');
      })
    ).rejects.toThrow('unexpected callback boom');
  });
});
