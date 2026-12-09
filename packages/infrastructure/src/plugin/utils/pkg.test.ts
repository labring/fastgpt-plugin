import { Readable } from 'node:stream';

import { BlobWriter, Uint8ArrayReader, ZipWriter } from '@zip.js/zip.js';
import { describe, expect, it } from 'vitest';

import { bufferToReadable } from '@domain/value-objects/file/file-object.vo';

import { iterZipEntries, openZipEntries } from './pkg';

const createZipBuffer = async (
  entries: { filename: string; content?: string; directory?: boolean }[]
): Promise<Buffer> => {
  const writer = new ZipWriter(new BlobWriter('application/zip'));

  for (const entry of entries) {
    if (entry.directory) {
      await writer.add(entry.filename, undefined, { directory: true });
      continue;
    }

    await writer.add(entry.filename, new Uint8ArrayReader(Buffer.from(entry.content ?? '')));
  }

  return Buffer.from(await (await writer.close()).arrayBuffer());
};

describe('pkg zip utilities', () => {
  it('opens and iterates entries from both Buffer and Readable inputs', async () => {
    const zip = await createZipBuffer([
      { filename: 'assets/', directory: true },
      { filename: 'manifest.json', content: '{"name":"demo"}' },
      { filename: 'assets/note.txt', content: 'hello' }
    ]);

    const fromBuffer: string[] = [];
    for await (const entry of iterZipEntries(zip)) {
      fromBuffer.push(entry.filename);
    }
    expect(fromBuffer).toEqual(['assets/', 'manifest.json', 'assets/note.txt']);

    const fromStream: Record<string, string | undefined> = {};
    for await (const entry of iterZipEntries(bufferToReadable(zip))) {
      fromStream[entry.filename] = entry.getBuffer
        ? (await entry.getBuffer()).toString('utf8')
        : undefined;
    }

    expect(fromStream).toEqual({
      'assets/': undefined,
      'manifest.json': '{"name":"demo"}',
      'assets/note.txt': 'hello'
    });
  });

  it('closes the underlying ZipReader cleanly on early break', async () => {
    const zip = await createZipBuffer([
      { filename: 'first.txt', content: 'first' },
      { filename: 'second.txt', content: 'second' }
    ]);

    const seen: string[] = [];
    for await (const entry of iterZipEntries(zip)) {
      seen.push(entry.filename);
      break;
    }

    expect(seen).toEqual(['first.txt']);
  });

  it('streams entries larger than stream highWaterMark from Readable without deadlocking', async () => {
    const largeContent = 'z'.repeat(1024 * 1024 + 64);
    const zip = await createZipBuffer([{ filename: 'index.js', content: largeContent }]);

    const files = new Map<string, string>();
    for await (const entry of iterZipEntries(Readable.from([zip], { objectMode: false }))) {
      if (entry.getBuffer) {
        files.set(entry.filename, (await entry.getBuffer()).toString('utf8'));
      }
    }

    expect(files.get('index.js')).toBe(largeContent);
  });

  it('lists central-directory entries and lazily extracts one entry at a time via openZipEntries', async () => {
    const zip = await createZipBuffer([
      { filename: 'dir/', directory: true },
      { filename: 'first.pkg', content: 'first-data' },
      { filename: 'second.pkg', content: 'second-data' }
    ]);

    const archive = await openZipEntries(zip);
    try {
      expect(archive.entries.map(({ filename, directory }) => ({ filename, directory }))).toEqual([
        { filename: 'dir/', directory: true },
        { filename: 'first.pkg', directory: false },
        { filename: 'second.pkg', directory: false }
      ]);

      const contents: string[] = [];
      for (const entry of archive.entries) {
        if (!entry.getBuffer) continue;
        contents.push((await entry.getBuffer()).toString('utf8'));
      }
      expect(contents).toEqual(['first-data', 'second-data']);
    } finally {
      await archive.close();
    }
  });
});
