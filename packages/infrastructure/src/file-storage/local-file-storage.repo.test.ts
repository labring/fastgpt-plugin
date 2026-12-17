import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

const tempRoots: string[] = [];

const createRepo = async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'fastgpt-plugin-storage-'));
  const basePath = path.join(tempRoot, 'cache');
  tempRoots.push(tempRoot);
  vi.doMock('@infrastructure/env', () => ({
    env: {
      LOCAL_FILE_BASE_PATH: basePath
    }
  }));

  const { LocalFileStorageRepo } = await import('./local-file-storage.repo');
  const repo = LocalFileStorageRepo.getInstance();
  await repo.initialize();

  return { repo, basePath };
};

describe('LocalFileStorageRepo', () => {
  afterEach(async () => {
    vi.doUnmock('@infrastructure/env');
    vi.resetModules();
    await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('creates private cache directories and files', async () => {
    const previousUmask = process.umask(0o022);

    try {
      const { repo, basePath } = await createRepo();

      const fileKey = path.join('plugin', 'weather', '1.0.0', 'etag', 'index.js');
      const [file, error] = await repo.save({
        file: Buffer.from('export default {}'),
        fileKey,
        fileName: 'index.js'
      });

      expect(error).toBeNull();
      expect(file).toBeDefined();
      expect(file?.metaData.contentType).toBe('application/javascript');
      await expectMode(basePath, 0o700);
      await expectMode(path.dirname(path.join(basePath, fileKey)), 0o700);
      await expectMode(path.join(basePath, fileKey), 0o600);
      await expectMode(`${path.join(basePath, fileKey)}.meta.json`, 0o600);

      await rm(`${path.join(basePath, fileKey)}.meta.json`);
      const [legacyMeta, legacyError] = await repo.getInfo(fileKey);
      expect(legacyError).toBeNull();
      expect(legacyMeta).toMatchObject({
        fileKey,
        contentType: 'application/javascript',
        size: Buffer.byteLength('export default {}')
      });
    } finally {
      process.umask(previousUmask);
    }
  });

  it('resolves MIME types accurately for ASCII text and empty files from Buffer and Readable', async () => {
    const { repo } = await createRepo();

    const cases = [
      {
        fileKey: 'buf/README.en.md',
        fileName: 'README.en.md',
        file: Buffer.from('# English README\n'),
        expected: 'text/markdown'
      },
      {
        fileKey: 'buf/index.js',
        fileName: 'index.js',
        file: Buffer.from('export default 1;\n'),
        expected: 'application/javascript'
      },
      {
        fileKey: 'buf/data.csv',
        fileName: 'data.csv',
        file: Buffer.from('a,b\n1,2\n'),
        expected: 'text/csv'
      },
      {
        fileKey: 'buf/LICENSE',
        fileName: 'LICENSE',
        file: Buffer.from('MIT License\n'),
        expected: 'text/plain'
      },
      {
        fileKey: 'buf/empty.bin',
        fileName: 'empty.bin',
        file: Buffer.alloc(0),
        expected: 'application/octet-stream'
      },
      {
        fileKey: 'stream/README.en.md',
        fileName: 'README.en.md',
        file: Readable.from([Buffer.from('# Stream README\n')]),
        expected: 'text/markdown'
      },
      {
        fileKey: 'stream/index.js',
        fileName: 'index.js',
        file: Readable.from([Buffer.from('export default 2;\n')]),
        expected: 'application/javascript'
      },
      {
        fileKey: 'stream/LICENSE',
        fileName: 'LICENSE',
        file: Readable.from([Buffer.from('Apache License\n')]),
        expected: 'text/plain'
      },
      {
        fileKey: 'stream/empty.bin',
        fileName: 'empty.bin',
        file: Readable.from([]),
        expected: 'application/octet-stream'
      }
    ] as const;

    for (const testCase of cases) {
      const [saved, err] = await repo.save({
        file: testCase.file,
        fileKey: testCase.fileKey,
        fileName: testCase.fileName
      });

      expect(err).toBeNull();
      expect(saved?.metaData.contentType).toBe(testCase.expected);
    }
  });
});

async function expectMode(targetPath: string, expectedMode: number): Promise<void> {
  const fileStat = await stat(targetPath);
  expect(fileStat.mode & 0o777).toBe(expectedMode);
}
