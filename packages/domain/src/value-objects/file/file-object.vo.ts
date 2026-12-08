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
  fileKey?: string;
  fileName?: string;
  contentType?: MIMEType;
  etag?: string;
  createTime?: Date;
};

export type CreateMemoryFileObjectFromStreamInput = {
  file: Readable;
  fileKey?: string;
  fileName?: string;
  contentType?: MIMEType;
  createTime?: Date;
};

const createBufferReadable = (buffer: Buffer): Readable =>
  Readable.from(buffer.length > 0 ? [buffer] : [], { objectMode: false });

const resolveMemoryContentType = ({
  provided,
  detected,
  fileName
}: {
  provided?: MIMEType;
  detected: MIMEType;
  fileName: string;
}): MIMEType => {
  if (provided) {
    return provided;
  }

  if (detected !== 'application/octet-stream') {
    return detected;
  }

  return getMimeTypeFromFilename(fileName) ?? detected;
};

export const createMemoryFileObject = (input: CreateMemoryFileObjectInput): FileObject => {
  const buffer = Buffer.isBuffer(input.file) ? input.file : Buffer.from(input.file);
  const fileKey = input.fileKey ?? randomUUID();
  const fileName = input.fileName ?? fileKey;
  const contentType = resolveMemoryContentType({
    provided: input.contentType,
    detected: detectMimeTypeFromContent(buffer),
    fileName
  });
  const metaData: FileMetaType = {
    fileKey,
    fileName,
    contentType,
    size: buffer.length,
    etag: input.etag ?? createHash('md5').update(buffer).digest('hex'),
    createTime: input.createTime ?? new Date()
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
    const buffer = Buffer.concat(chunks);

    return successResult(
      createMemoryFileObject({
        file: buffer,
        fileKey: input.fileKey,
        fileName: input.fileName,
        contentType: input.contentType,
        createTime: input.createTime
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
