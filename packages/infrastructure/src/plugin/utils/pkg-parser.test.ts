import { Readable } from 'node:stream';

import { BlobWriter, Uint8ArrayReader, ZipWriter } from '@zip.js/zip.js';
import { describe, expect, it } from 'vitest';

import { successResult } from '@domain/value-objects/result.vo';

import { parsePkg } from './pkg-parser';

const baseManifest = {
  pluginId: 'etag-demo',
  version: '1.0.0',
  type: 'tool',
  name: {
    en: 'Etag demo',
    'zh-CN': 'Etag 示例'
  },
  icon: 'logo.svg',
  description: {
    en: 'Etag demo',
    'zh-CN': 'Etag 示例'
  },
  toolDescription: 'Etag demo',
  secretSchema: {}
};

const createPkg = async ({
  index = 'export default {};\n',
  lastModDate,
  reverseEntries = false,
  manifest = baseManifest,
  withReadme = false
}: {
  index?: string;
  lastModDate: Date;
  reverseEntries?: boolean;
  manifest?: Record<string, unknown>;
  withReadme?: boolean;
}) => {
  const entries = [
    {
      filename: 'index.js',
      buffer: Buffer.from(index)
    },
    {
      filename: 'manifest.json',
      buffer: Buffer.from(JSON.stringify(manifest, null, 2))
    },
    {
      filename: 'logo.svg',
      buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')
    },
    ...(withReadme
      ? [
          {
            filename: 'README.md',
            buffer: Buffer.from('# readme\n')
          }
        ]
      : [])
  ];
  const writer = new ZipWriter(new BlobWriter('application/zip'));

  for (const entry of reverseEntries ? entries.reverse() : entries) {
    await writer.add(entry.filename, new Uint8ArrayReader(entry.buffer), {
      lastModDate
    });
  }

  return Buffer.from(await (await writer.close()).arrayBuffer());
};

describe('parsePkg', () => {
  it('computes the same etag for packages with identical extracted files', async () => {
    const firstPkg = await createPkg({
      lastModDate: new Date('2026-01-01T00:00:00Z')
    });
    const secondPkg = await createPkg({
      lastModDate: new Date('2026-02-01T00:00:00Z'),
      reverseEntries: true
    });

    expect(firstPkg.equals(secondPkg)).toBe(false);

    const [firstParsed, firstErr] = await parsePkg({ input: firstPkg });
    const [secondParsed, secondErr] = await parsePkg({ input: secondPkg });

    expect(firstErr).toBeNull();
    expect(secondErr).toBeNull();
    expect(firstParsed?.info.etag).toBe(secondParsed?.info.etag);
  });

  it('changes the etag when an extracted file changes', async () => {
    const firstPkg = await createPkg({
      lastModDate: new Date('2026-01-01T00:00:00Z')
    });
    const secondPkg = await createPkg({
      index: 'export const changed = true;\n',
      lastModDate: new Date('2026-01-01T00:00:00Z')
    });

    const [firstParsed, firstErr] = await parsePkg({ input: firstPkg });
    const [secondParsed, secondErr] = await parsePkg({ input: secondPkg });

    expect(firstErr).toBeNull();
    expect(secondErr).toBeNull();
    expect(firstParsed?.info.etag).not.toBe(secondParsed?.info.etag);
  });

  it('loads a moderation package with its meta and resolved assets', async () => {
    const pkg = await createPkg({
      lastModDate: new Date('2026-01-01T00:00:00Z'),
      withReadme: true,
      manifest: {
        pluginId: 'keyword-moderation',
        version: '1.0.0',
        type: 'moderation',
        name: { en: 'Keyword Moderation', 'zh-CN': '关键词审查' },
        icon: 'logo.svg',
        description: { en: 'Keyword Moderation', 'zh-CN': '关键词审查' },
        meta: { provider: 'keyword' },
        secretSchema: { type: 'object', properties: {} }
      }
    });

    const [parsed, err] = await parsePkg({
      input: pkg,
      getAccessURL: async ({ filePath }) =>
        successResult(`https://cdn.example.com/${filePath.join('/')}`)
    });

    expect(err).toBeNull();
    const loaded = parsed?.info;
    expect(loaded?.type).toBe('moderation');
    if (loaded?.type !== 'moderation') throw new Error('expected a moderation plugin');
    expect(loaded.meta).toEqual({ provider: 'keyword' });
    expect(loaded.icon).toBe('https://cdn.example.com/logo.svg');
    expect(loaded.readmeUrl).toBe('https://cdn.example.com/README.md');
  });

  it('parses packages with entries larger than stream highWaterMark without deadlocking', async () => {
    const largeIndex = `export const payload = "${'a'.repeat(1024 * 1024 + 128)}";\n`;
    const pkg = await createPkg({
      index: largeIndex,
      lastModDate: new Date('2026-01-01T00:00:00Z'),
      withReadme: true
    });

    const [parsed, err] = await parsePkg({
      input: Readable.from([pkg], { objectMode: false })
    });

    expect(err).toBeNull();
    expect(parsed?.files.index.size).toBe(Buffer.byteLength(largeIndex));
    expect(parsed?.files.index.buffer.toString('utf8')).toBe(largeIndex);
    expect(parsed?.files.readme?.buffer.toString('utf8')).toBe('# readme\n');
  });

  it('returns failureResult when the input stream fails', async () => {
    const failingStream = new Readable({
      read() {
        this.destroy(new Error('read boom'));
      }
    });

    const [parsed, err] = await parsePkg({ input: failingStream });

    expect(parsed).toBeNull();
    expect(err?.reason.en).toBe('Failed to read plugin package');
    expect(err?.code).toBe('http.bad_request');
  });

  it('validates manifest engines.pluginServer and rejects blank or invalid SemVer ranges', async () => {
    const validPkg = await createPkg({
      lastModDate: new Date('2026-01-01T00:00:00Z'),
      manifest: {
        ...baseManifest,
        engines: { pluginServer: '>=1.4.0 <2.0.0' }
      }
    });
    const [validParsed, validErr] = await parsePkg({ input: validPkg });
    expect(validErr).toBeNull();
    expect(validParsed?.info.engines).toEqual({ pluginServer: '>=1.4.0 <2.0.0' });

    for (const badRange of ['   ', 'not-a-semver']) {
      const pkg = await createPkg({
        lastModDate: new Date('2026-01-01T00:00:00Z'),
        manifest: {
          ...baseManifest,
          engines: { pluginServer: badRange }
        }
      });

      const [parsed, err] = await parsePkg({ input: pkg });

      expect(parsed).toBeNull();
      expect(err?.code).toBe('http.validation_failed');
    }
  });
});
