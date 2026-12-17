import type { IStorage } from '@fastgpt-sdk/storage';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { MongoClient } from '../storage/mongo';

const createRepo = async () => {
  vi.doMock('@infrastructure/env', () => ({
    env: {
      S3_FILE_BASE_PATH: 'files'
    }
  }));

  const uploadObject = vi.fn().mockResolvedValue(undefined);
  const getObjectMetadata = vi.fn().mockResolvedValue({
    etag: 'mock-etag',
    contentLength: 10
  });
  const internalClient = {
    uploadObject,
    getObjectMetadata
  } as unknown as IStorage;

  const { RemoteFileStorageRepo } = await import('./remote-file-storage.repo');
  const repo = new RemoteFileStorageRepo({
    mongoClient: {} as MongoClient,
    s3Clients: {
      internalClient
    }
  });

  return { repo, uploadObject };
};

describe('RemoteFileStorageRepo.save contentType resolution', () => {
  afterEach(() => {
    vi.doUnmock('@infrastructure/env');
    vi.resetModules();
  });

  it('resolves MIME types accurately for ASCII text, empty files, and binary headers', async () => {
    const { repo, uploadObject } = await createRepo();

    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const cases = [
      {
        fileKey: 'plugin/README.en.md',
        fileName: 'README.en.md',
        file: Buffer.from('# English README\n'),
        expected: 'text/markdown'
      },
      {
        fileKey: 'plugin/index.js',
        fileName: 'index.js',
        file: Buffer.from('export default {};\n'),
        expected: 'application/javascript'
      },
      {
        fileKey: 'plugin/LICENSE',
        fileName: 'LICENSE',
        file: Buffer.from('MIT License\n'),
        expected: 'text/plain'
      },
      {
        fileKey: 'plugin/empty.bin',
        fileName: 'empty.bin',
        file: Buffer.alloc(0),
        expected: 'application/octet-stream'
      },
      {
        fileKey: 'plugin/logo.bin',
        fileName: 'logo.bin',
        file: pngHeader,
        expected: 'image/png'
      }
    ] as const;

    for (const testCase of cases) {
      uploadObject.mockClear();

      const [saved, err] = await repo.save({
        file: testCase.file,
        fileKey: testCase.fileKey,
        fileName: testCase.fileName
      });

      expect(err).toBeNull();
      expect(saved?.metaData.contentType).toBe(testCase.expected);
      expect(uploadObject).toHaveBeenCalledWith(
        expect.objectContaining({
          contentType: testCase.expected
        })
      );
    }
  });
});
