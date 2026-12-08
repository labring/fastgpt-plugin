import { Readable } from 'node:stream';
import { ReadableStream } from 'node:stream/web';

import { Uint8ArrayReader, Uint8ArrayWriter, ZipReader, ZipWriterStream } from '@zip.js/zip.js';

export const bufferToReadable = (buffer: Buffer): Readable =>
  Readable.from(buffer.length > 0 ? [buffer] : [], { objectMode: false });

const toBuffer = (data: Uint8Array): Buffer =>
  Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);

/**
 * @example
 * ```ts
 * // a normal file
 * {
 *   filename: 'manifest.json',
 *   directory: false,
 *   readable: new Blob(['demo']).stream(),
 * };
 *
 * // a directory
 * {
 *   filename: 'assets',
 *   directory: true,
 * };
 * ```
 */
export type PkgEntry = {
  filename: string;
  directory?: boolean;
  stream?: Readable;
};

export type PkgBufferEntry = {
  filename: string;
  directory?: boolean;
  getBuffer?: () => Promise<Buffer>;
};

export type PkgEntries = PkgEntry[];
export type EntiesType = PkgEntries;

/**
 * Build a PKG package from a stream of entries.
 *
 * The input stream may contain directory entries and file entries.
 * For file entries, `readable` must be provided. For directory entries,
 * set `directory: true` and omit `readable`.
 *
 * @example
 * ```ts
 * const input = ReadableStream.from([
 *   {
 *     filename: 'manifest.json',
 *     readable: new Blob(['demo']).stream(),
 *   },
 *   {
 *     filename: 'assets',
 *     directory: true,
 *   },
 *   {
 *     filename: 'assets/pic.png',
 *     readable: new Blob(['']).stream(),
 *   },
 * ]);
 *
 * const pkgStream = pkg(input);
 * ```
 */
export const pkg = async (entries: PkgEntries): Promise<Readable> => {
  const zipWriter = new ZipWriterStream();

  for (const entry of entries) {
    if (entry.directory) {
      const writer = zipWriter.writable(entry.filename);
      writer.getWriter().close();
      continue;
    }

    if (!entry.stream) {
      throw new Error(`Missing readable stream for file: ${entry.filename}`);
    }
    const stream = Readable.toWeb(entry.stream) as ReadableStream<Uint8Array>;

    await stream.pipeTo(zipWriter.writable(entry.filename));
  }

  return Readable.fromWeb(zipWriter.readable as ReadableStream);
};

const openZipReader = (input: Buffer | Readable): ZipReader<unknown> => {
  if (Buffer.isBuffer(input)) {
    return new ZipReader(new Uint8ArrayReader(input));
  }

  return new ZipReader(Readable.toWeb(input) as globalThis.ReadableStream<Uint8Array>);
};

const toPkgBufferEntry = (entry: {
  filename: string;
  directory: boolean;
  getData?: (writer: Uint8ArrayWriter) => Promise<Uint8Array>;
}): PkgBufferEntry => {
  const getData =
    !entry.directory && typeof entry.getData === 'function' ? entry.getData.bind(entry) : undefined;

  return {
    filename: entry.filename,
    directory: entry.directory,
    getBuffer: getData ? async () => toBuffer(await getData(new Uint8ArrayWriter())) : undefined
  };
};

export const withZipEntries = async <T>(
  input: Buffer | Readable,
  callback: (entries: PkgBufferEntry[]) => Promise<T>
): Promise<T> => {
  const zipReader = openZipReader(input);

  try {
    const entries = await zipReader.getEntries();
    return await callback(entries.map(toPkgBufferEntry));
  } finally {
    await zipReader.close().catch(() => {});
  }
};

export async function* iterZipEntries(input: Buffer | Readable): AsyncGenerator<PkgBufferEntry> {
  const zipReader = openZipReader(input);

  try {
    for await (const entry of zipReader.getEntriesGenerator()) {
      yield toPkgBufferEntry(entry);
    }
  } finally {
    await zipReader.close().catch(() => {});
  }
}

/**
 * Unzip a PKG stream and return all extracted entries.
 */
export const unpkg = async (_pkgStream: Readable): Promise<PkgEntries> => {
  const entries: PkgEntries = [];

  for await (const entry of iterZipEntries(_pkgStream)) {
    if (entry.directory || !entry.getBuffer) {
      entries.push({
        filename: entry.filename,
        directory: entry.directory,
        stream: undefined
      });
      continue;
    }

    const buffer = await entry.getBuffer();
    entries.push({
      filename: entry.filename,
      directory: entry.directory,
      stream: bufferToReadable(buffer)
    });
  }

  return entries;
};
