import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

import { failureResult, type Result, successResult } from '../result.vo';

import type { FileMetaType } from './file.vo';
import {
  detectMimeTypeFromContent,
  getMimeTypeFromFilename,
  type MIMEType
} from './MIME.vo';

export class FileObject {
  constructor(
    private properties: {
      metaData: FileMetaType;
      getReadStream: () => Promise<Result<Readable>>;
      getBuffer: () => Promise<Result<Buffer>>;
    }
  ) {}

  get metaData() {
    return this.properties.metaData;
  }

  get fileStream() {
    return this.properties.getReadStream();
  }

  get fileBuffer() {
    return this.properties.getBuffer();
  }
}

export type CreateMemoryFileObjectInput = {
  file: Buffer | Uint8Array;
  fileName?: string;
  contentType?: MIMEType;
};

export type CreateMemoryFileObjectFromStreamInput = {
  file: Readable;
  fileName?: string;
  contentType?: MIMEType;
};

const createBufferReadable = (buffer: Buffer): Readable =>
  Readable.from(buffer.length > 0 ? [buffer] : [], { objectMode: false });

export const createMemoryFileObject = (input: CreateMemoryFileObjectInput): FileObject => {
  const buffer = Buffer.isBuffer(input.file) ? input.file : Buffer.from(input.file);
  const fileKey = randomUUID();
  const fileName = input.fileName ?? fileKey;
  const contentType =
    input.contentType ??
    detectMimeTypeFromContent(
      buffer,
      getMimeTypeFromFilename(fileName) ?? 'application/octet-stream'
    );
  const metaData: FileMetaType = {
    fileKey,
    fileName,
    contentType,
    size: buffer.length,
    etag: createHash('md5').update(buffer).digest('hex'),
    createTime: new Date()
  };

  return new FileObject({
    metaData,
    getReadStream: () => Promise.resolve(successResult(createBufferReadable(buffer))),
    getBuffer: () => Promise.resolve(successResult(buffer))
  });
};

export const createMemoryFileObjectFromStream = async (
  input: CreateMemoryFileObjectFromStreamInput
): Promise<Result<FileObject>> => {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of input.file) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const buffer = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);

    return successResult(
      createMemoryFileObject({
        file: buffer,
        fileName: input.fileName,
        contentType: input.contentType
      })
    );
  } catch (error) {
    return failureResult(
      {
        en: 'Failed to read file into memory',
        'zh-CN': '读取文件到内存失败'
      },
      error
    );
  }
};
