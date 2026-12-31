import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { buffer as readStreamToBuffer } from 'node:stream/consumers';

import { describe, expect, it } from 'vitest';

import { type ParsedPkgFile, parsePkg, type ParsePkgParams } from './index';

describe('sdk/client parsePkg exports', () => {
  it('parses Buffer and Readable inputs and exposes matching buffer and stream on ParsedPkgFile', async () => {
    const pkgBuffer = await readFile('test/fixtures/tools/getTime/getTime.pkg');

    const bufferParams: ParsePkgParams = { input: pkgBuffer };
    const [fromBuffer, bufferErr] = await parsePkg(bufferParams);
    expect(bufferErr).toBeNull();

    const streamParams: ParsePkgParams = {
      input: Readable.from([pkgBuffer], { objectMode: false })
    };
    const [fromStream, streamErr] = await parsePkg(streamParams);
    expect(streamErr).toBeNull();

    expect(fromBuffer?.files.index).toBeDefined();
    expect(fromStream?.files.index).toBeDefined();
    const indexFromBuffer: ParsedPkgFile = fromBuffer!.files.index!;
    const indexFromStream: ParsedPkgFile = fromStream!.files.index!;

    expect(Buffer.isBuffer(indexFromBuffer.buffer)).toBe(true);
    expect(indexFromBuffer.size).toBe(indexFromBuffer.buffer.length);
    expect(indexFromBuffer.buffer.equals(indexFromStream.buffer)).toBe(true);
    expect((await readStreamToBuffer(indexFromBuffer.stream)).equals(indexFromBuffer.buffer)).toBe(
      true
    );
    expect((await readStreamToBuffer(indexFromStream.stream)).equals(indexFromStream.buffer)).toBe(
      true
    );
  });
});
