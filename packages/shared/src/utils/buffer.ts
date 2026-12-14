import { Readable } from 'node:stream';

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
