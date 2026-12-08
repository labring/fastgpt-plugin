import { createHash } from 'node:crypto';
import type { WriteStream } from 'node:fs';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import {
  detectMimeTypeFromContent,
  getMimeTypeFromFilename,
  type MIMEType
} from '@domain/value-objects/file/MIME.vo';

export function resolveContentType({
  provided,
  detected,
  fileName
}: {
  provided?: MIMEType;
  detected: MIMEType;
  fileName: string;
}): MIMEType {
  if (provided) {
    return provided;
  }

  if (detected !== 'application/octet-stream' && detected !== 'text/plain') {
    return detected;
  }

  return getMimeTypeFromFilename(fileName) ?? detected;
}

export function calculateMD5(buffer: Buffer): string {
  return createHash('md5').update(buffer).digest('hex');
}

function createMetaTracker() {
  const hash = createHash('md5');
  const chunks: Buffer[] = [];
  let total = 0;
  let size = 0;

  const transform = new Transform({
    transform(chunk, _encoding, callback) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hash.update(buffer);
      size += buffer.length;

      if (total < 512) {
        const slice = buffer.subarray(0, 512 - total);
        chunks.push(slice);
        total += slice.length;
      }

      callback(null, buffer);
    }
  });

  return {
    transform,
    getMeta: () => ({
      etag: hash.digest('hex'),
      contentType: detectMimeTypeFromContent(Buffer.concat(chunks)),
      size
    })
  };
}

/**
 * Extracts the meta information from the stream.
 */
export async function getMetaFromStream(stream: Readable) {
  const { transform, getMeta } = createMetaTracker();
  await pipeline(
    stream,
    transform,
    new Writable({
      write(_c, _e, cb) {
        cb();
      }
    })
  );
  return getMeta();
}

/**
 * Saves the file to the write stream and returns the meta information.
 */
export async function saveFileAndGetMeta(writeStream: WriteStream, stream: Readable) {
  const { transform, getMeta } = createMetaTracker();
  await pipeline(stream, transform, writeStream);
  return getMeta();
}
