import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';

import { failureResult, type Result, successResult } from '../result.vo';

import type { FileMetaType } from './file.vo';
import { detectFileMimeType, type MIMEType } from './MIME.vo';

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

export const toBuffer = (data: Buffer | Uint8Array | ArrayBuffer | string): Buffer => {
  if (Buffer.isBuffer(data)) {
    return data;
  }

  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }

  if (data instanceof ArrayBuffer) {
    return Buffer.from(data);
  }

  return Buffer.from(data);
};

export const bufferToReadable = (buffer: Buffer): Readable =>
  Readable.from(buffer.length > 0 ? [buffer] : [], { objectMode: false });

export const createMemoryFileObject = (input: CreateMemoryFileObjectInput): FileObject => {
  const buffer = toBuffer(input.file);
  const fileKey = randomUUID();
  const fileName = input.fileName ?? fileKey;
  const contentType = input.contentType ?? detectFileMimeType(buffer, fileName);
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
    getReadStream: () => Promise.resolve(successResult(bufferToReadable(buffer))),
    getBuffer: () => Promise.resolve(successResult(buffer))
  });
};

export const createMemoryFileObjectFromStream = async (
  input: CreateMemoryFileObjectFromStreamInput
): Promise<Result<FileObject>> => {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of input.file) {
      chunks.push(toBuffer(chunk));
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
