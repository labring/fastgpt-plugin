import { Readable } from 'node:stream';
import { buffer as readStreamToBuffer } from 'node:stream/consumers';

import { describe, expect, it } from 'vitest';

import { FileObject } from './file-object.vo';
import { createMemoryFileObject, createMemoryFileObjectFromStream } from './memory-file-object';

describe('createMemoryFileObject', () => {
  it('builds a FileObject backed by memory with repeatable non-objectMode streams', async () => {
    const content = Buffer.from('export default { ok: true };\n');
    const file = createMemoryFileObject({
      file: content,
      fileName: 'index.js',
      contentType: 'application/javascript'
    });

    expect(file).toBeInstanceOf(FileObject);
    expect(file.metaData).toMatchObject({
      fileName: 'index.js',
      contentType: 'application/javascript',
      size: content.length
    });
    expect(file.metaData.fileKey).toBeTruthy();
    expect(file.metaData.etag).toMatch(/^[a-f0-9]{32}$/);

    const [buf, bufErr] = await file.fileBuffer;
    expect(bufErr).toBeNull();
    expect(buf?.equals(content)).toBe(true);

    const [stream1, streamErr1] = await file.fileStream;
    const [stream2, streamErr2] = await file.fileStream;
    expect(streamErr1).toBeNull();
    expect(streamErr2).toBeNull();
    expect(stream1?.readableObjectMode).toBe(false);
    expect(stream2?.readableObjectMode).toBe(false);
    expect((await readStreamToBuffer(stream1!)).equals(content)).toBe(true);
    expect((await readStreamToBuffer(stream2!)).equals(content)).toBe(true);
  });

  it('wraps Uint8Array views without copying underlying bytes', async () => {
    const backing = new Uint8Array([0x00, 0x01, 0x61, 0x62, 0x63, 0xff]);
    const view = backing.subarray(2, 5);
    const file = createMemoryFileObject({
      file: view,
      fileName: 'slice.txt'
    });

    const [buf, err] = await file.fileBuffer;
    expect(err).toBeNull();
    expect(buf?.buffer).toBe(backing.buffer);
    expect(buf?.byteOffset).toBe(view.byteOffset);
    expect(buf?.byteLength).toBe(view.byteLength);
    expect(buf?.toString('utf8')).toBe('abc');
  });

  it('handles empty buffers and detects content type from content or filename', async () => {
    const emptyFile = createMemoryFileObject({
      file: Buffer.alloc(0),
      fileName: 'empty.bin'
    });
    expect(emptyFile.metaData.size).toBe(0);

    const [stream, err] = await emptyFile.fileStream;
    expect(err).toBeNull();
    expect(stream?.readableObjectMode).toBe(false);
    expect((await readStreamToBuffer(stream!)).length).toBe(0);

    const utf8Markdown = createMemoryFileObject({
      file: Buffer.from('# 中文文档\n'),
      fileName: 'README.zh-CN.md'
    });
    expect(utf8Markdown.metaData.contentType).toBe('text/markdown');
  });
});

describe('createMemoryFileObjectFromStream', () => {
  it('reads a Readable stream into an in-memory FileObject', async () => {
    const [file, err] = await createMemoryFileObjectFromStream({
      file: Readable.from([Buffer.from('hello '), Buffer.from('world')]),
      fileName: 'demo.pkg',
      contentType: 'application/zip'
    });

    expect(err).toBeNull();
    expect(file?.metaData.fileName).toBe('demo.pkg');
    expect(file?.metaData.contentType).toBe('application/zip');
    expect(file?.metaData.size).toBe(11);

    const [buf] = await file!.fileBuffer;
    expect(buf?.toString('utf8')).toBe('hello world');
  });

  it('wraps a single Uint8Array stream chunk without copying underlying bytes', async () => {
    const backing = new Uint8Array([0x10, 0x68, 0x69, 0x20]);
    const view = backing.subarray(1, 3);
    const [file, err] = await createMemoryFileObjectFromStream({
      file: Readable.from([view], { objectMode: true }),
      fileName: 'chunk.pkg',
      contentType: 'application/zip'
    });

    expect(err).toBeNull();
    const [buf] = await file!.fileBuffer;
    expect(buf?.buffer).toBe(backing.buffer);
    expect(buf?.byteOffset).toBe(view.byteOffset);
    expect(buf?.byteLength).toBe(view.byteLength);
    expect(buf?.toString('utf8')).toBe('hi');
  });

  it('returns a failureResult when the input stream errors', async () => {
    const failingStream = new Readable({
      read() {
        this.destroy(new Error('stream broken'));
      }
    });

    const [file, err] = await createMemoryFileObjectFromStream({
      file: failingStream,
      fileName: 'broken.pkg'
    });

    expect(file).toBeNull();
    expect(err?.reason.en).toBe('Failed to read file into memory');
  });

  it('returns a failureResult when an object-mode stream emits an unsupported chunk', async () => {
    const [file, err] = await createMemoryFileObjectFromStream({
      file: Readable.from([{ unsupported: true }], { objectMode: true }),
      fileName: 'invalid-chunk.pkg'
    });

    expect(file).toBeNull();
    expect(err?.reason.en).toBe('Failed to read file into memory');
  });
});
