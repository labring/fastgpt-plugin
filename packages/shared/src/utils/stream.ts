import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';

export const toBuffer = (data: unknown): Buffer => {
  if (Buffer.isBuffer(data)) {
    return data;
  }

  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }

  if (data instanceof ArrayBuffer) {
    return Buffer.from(data);
  }

  if (typeof data === 'string') {
    return Buffer.from(data);
  }

  throw new TypeError(`Unsupported buffer chunk type: ${typeof data}`);
};

export const bufferToReadable = (buffer: Buffer): Readable =>
  Readable.from(buffer.length > 0 ? [buffer] : [], { objectMode: false });

export const getReadStreamFromURL = async (url: string): Promise<Readable | undefined> => {
  const response = await fetch(url);
  if (!response.ok) return undefined;
  if (!response.body) return undefined;

  // HACK: Type assertion to `ReadableStream` is necessary to avoid type errors
  // @refer: https://github.com/DefinitelyTyped/DefinitelyTyped/discussions/65542
  return Readable.fromWeb(response.body as ReadableStream);
};
