import { describe, expect, it } from 'vitest';

import {
  detectFileMimeType,
  detectMimeTypeFromContent,
  getMimeTypeFromFilename
} from './MIME.vo';

describe('detectMimeTypeFromContent', () => {
  it('returns fallback instead of text/plain for empty buffers', () => {
    expect(detectMimeTypeFromContent(Buffer.alloc(0))).toBe('application/octet-stream');
    expect(
      detectMimeTypeFromContent(
        Buffer.alloc(0),
        getMimeTypeFromFilename('empty.bin') ?? 'application/octet-stream'
      )
    ).toBe('application/octet-stream');
    expect(
      detectMimeTypeFromContent(
        Buffer.alloc(0),
        getMimeTypeFromFilename('README.md') ?? 'application/octet-stream'
      )
    ).toBe('text/markdown');
  });

  it('preserves specific filename fallback for printable ASCII text files', () => {
    expect(
      detectMimeTypeFromContent(
        Buffer.from('# English README\n'),
        getMimeTypeFromFilename('README.en.md') ?? 'application/octet-stream'
      )
    ).toBe('text/markdown');

    expect(
      detectMimeTypeFromContent(
        Buffer.from('export default {};\n'),
        getMimeTypeFromFilename('index.js') ?? 'application/octet-stream'
      )
    ).toBe('application/javascript');

    expect(
      detectMimeTypeFromContent(
        Buffer.from('name,value\na,1\n'),
        getMimeTypeFromFilename('data.csv') ?? 'application/octet-stream'
      )
    ).toBe('text/csv');
  });

  it('returns text/plain for printable ASCII content when no specific fallback is given', () => {
    expect(detectMimeTypeFromContent(Buffer.from('hello world\n'))).toBe('text/plain');
    expect(
      detectMimeTypeFromContent(
        Buffer.from('hello world\n'),
        getMimeTypeFromFilename('LICENSE') ?? 'application/octet-stream'
      )
    ).toBe('text/plain');
  });

  it('uses fallback for UTF-8 text containing non-ASCII characters', () => {
    expect(
      detectMimeTypeFromContent(
        Buffer.from('# 中文文档\n'),
        getMimeTypeFromFilename('README.zh-CN.md') ?? 'application/octet-stream'
      )
    ).toBe('text/markdown');

    expect(detectMimeTypeFromContent(Buffer.from('# 中文文档\n'))).toBe('application/octet-stream');
  });

  it('prefers binary magic bytes and structured content signatures over fallback', () => {
    const pngHeader = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const zipHeader = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
    const pdfHeader = Buffer.from('%PDF-1.7\n');

    expect(detectMimeTypeFromContent(pngHeader, 'text/plain')).toBe('image/png');
    expect(detectMimeTypeFromContent(zipHeader, 'text/plain')).toBe('application/zip');
    expect(detectMimeTypeFromContent(pdfHeader, 'text/plain')).toBe('application/pdf');
    expect(detectMimeTypeFromContent(Buffer.from('{"ok":true}'), 'text/plain')).toBe(
      'application/json'
    );
    expect(
      detectMimeTypeFromContent(
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
        'text/plain'
      )
    ).toBe('image/svg+xml');
  });

  it('detects SVG documents with XML declarations, DOCTYPE, comments, or BOM while keeping plain XML as application/xml', () => {
    expect(
      detectMimeTypeFromContent(
        Buffer.from(
          '<?xml version="1.0" standalone="no"?><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd"><svg viewBox="0 0 1024 1024"></svg>'
        )
      )
    ).toBe('image/svg+xml');

    expect(
      detectMimeTypeFromContent(
        Buffer.from('\uFEFF<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg"></svg>')
      )
    ).toBe('image/svg+xml');

    expect(
      detectMimeTypeFromContent(
        Buffer.from('<!-- Generator: Figma -->\n<svg viewBox="0 0 24 24"></svg>')
      )
    ).toBe('image/svg+xml');

    expect(
      detectMimeTypeFromContent(
        Buffer.from('<?xml version="1.0" encoding="UTF-8"?><note><to>FastGPT</to></note>')
      )
    ).toBe('application/xml');
  });
});

describe('detectFileMimeType', () => {
  it('combines content detection with filename fallback', () => {
    expect(detectFileMimeType(Buffer.from('# 中文文档\n'), 'README.zh-CN.md')).toBe(
      'text/markdown'
    );
    expect(detectFileMimeType(Buffer.from('export default {};\n'), 'index.js')).toBe(
      'application/javascript'
    );
    expect(detectFileMimeType(Buffer.from([0x00, 0x01, 0x02]))).toBe('application/octet-stream');
  });
});
