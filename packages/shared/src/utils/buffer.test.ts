import { describe, expect, it } from 'vitest';

import { bufferToReadable, toBuffer } from './buffer';

const readStream = async (stream: NodeJS.ReadableStream): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(toBuffer(chunk));
  }
  return Buffer.concat(chunks);
};

describe('toBuffer', () => {
  it('returns the exact same Buffer instance when passed a Buffer', () => {
    const input = Buffer.from('hello');
    const result = toBuffer(input);
    expect(result).toBe(input);
  });

  it('converts Uint8Array and DataView views respecting byteOffset and byteLength', () => {
    const backing = new Uint8Array([0, 1, 2, 3, 4, 5]).buffer;
    const uint8Slice = new Uint8Array(backing, 1, 3);
    const dataViewSlice = new DataView(backing, 2, 2);

    expect(toBuffer(uint8Slice)).toEqual(Buffer.from([1, 2, 3]));
    expect(toBuffer(dataViewSlice)).toEqual(Buffer.from([2, 3]));
  });

  it('converts ArrayBuffer and UTF-8 string values', () => {
    const arrayBuffer = new Uint8Array([10, 20, 30]).buffer;
    expect(toBuffer(arrayBuffer)).toEqual(Buffer.from([10, 20, 30]));
    expect(toBuffer('hello 世界')).toEqual(Buffer.from('hello 世界', 'utf8'));
  });

  it('throws TypeError for unsupported chunk values', () => {
    expect(() => toBuffer({})).toThrow(TypeError);
    expect(() => toBuffer(123)).toThrow('Unsupported buffer chunk type: number');
    expect(() => toBuffer(null)).toThrow('Unsupported buffer chunk type: object');
  });
});

describe('bufferToReadable', () => {
  it('creates a non-objectMode Readable yielding exact bytes for non-empty buffers', async () => {
    const input = Buffer.from('plugin-payload');
    const stream = bufferToReadable(input);

    expect(stream.readableObjectMode).toBe(false);
    expect(await readStream(stream)).toEqual(input);
  });

  it('ends cleanly with zero bytes for an empty buffer', async () => {
    const stream = bufferToReadable(Buffer.alloc(0));

    expect(stream.readableObjectMode).toBe(false);
    expect(await readStream(stream)).toEqual(Buffer.alloc(0));
  });
});
