import { Readable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import {
  createMemoryFileObject,
  createMemoryFileObjectFromStream,
  FileObject
} from './file-object.vo';

const readAll = async (stream: Readable): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
};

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
    expect((await readAll(stream1!)).equals(content)).toBe(true);
    expect((await readAll(stream2!)).equals(content)).toBe(true);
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
    expect((await readAll(stream!)).length).toBe(0);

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
});
