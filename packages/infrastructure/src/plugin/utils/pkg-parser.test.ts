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
    expect(parsed?.files.index?.size).toBe(Buffer.byteLength(largeIndex));
    expect(parsed?.files.index?.buffer.toString('utf8')).toBe(largeIndex);
    expect(parsed?.files.readme?.buffer.toString('utf8')).toBe('# readme\n');
  });

  it('parses a type: model preset package without index.js and resolves nested channel assets', async () => {
    const manifest = {
      pluginId: 'model-provider-openai',
      version: '1.0.0',
      type: 'model',
      name: { en: 'OpenAI', 'zh-CN': 'OpenAI', 'zh-Hant': 'OpenAI' },
      description: { en: 'OpenAI model presets', 'zh-CN': 'OpenAI 模型预设' },
      icon: 'logo.svg',
      meta: {
        schemaVersion: 1,
        provider: 'OpenAI',
        order: 1,
        modelCount: 1,
        models: [
          {
            model: 'gpt-6.3-astra',
            name: 'gpt-6.3-astra',
            type: 'llm',
            maxContext: 1050000,
            vision: true,
            reasoning: true,
            toolChoice: false
          }
        ]
      }
    };
    const presets = {
      schemaVersion: 1,
      provider: {
        provider: 'OpenAI',
        value: { en: 'OpenAI', 'zh-CN': 'OpenAI', 'zh-Hant': 'OpenAI' },
        avatar: 'logo.svg',
        order: 1
      },
      aiproxyChannels: [
        {
          channelId: 1,
          name: { en: 'OpenAI', 'zh-CN': 'OpenAI', 'zh-Hant': 'OpenAI' },
          avatar: 'openai',
          avatarFile: 'assets/channels/openai.svg',
          website: 'https://openai.com',
          order: 1
        }
      ],
      models: [
        {
          type: 'llm',
          provider: 'OpenAI',
          model: 'gpt-6.3-astra',
          name: 'gpt-6.3-astra',
          maxContext: 1050000,
          maxTokens: 128000,
          quoteMaxToken: 922000,
          vision: true,
          reasoning: true,
          reasoningEffort: true,
          toolChoice: false
        }
      ]
    };

    const writer = new ZipWriter(new BlobWriter('application/zip'));
    await writer.add('manifest.json', new Uint8ArrayReader(Buffer.from(JSON.stringify(manifest))));
    await writer.add('presets.json', new Uint8ArrayReader(Buffer.from(JSON.stringify(presets))));
    await writer.add(
      'logo.svg',
      new Uint8ArrayReader(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))
    );
    await writer.add(
      'assets/channels/openai.svg',
      new Uint8ArrayReader(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))
    );
    const pkgBuffer = Buffer.from(await (await writer.close()).arrayBuffer());

    const [parsed, err] = await parsePkg({
      input: pkgBuffer,
      getAccessURL: async ({ filePath }) =>
        successResult(`https://cdn.example.com/${filePath.join('/')}`)
    });

    expect(err).toBeNull();
    expect(parsed?.info.type).toBe('model');
    if (parsed?.info.type !== 'model') throw new Error('expected model preset plugin');
    expect(parsed.info.icon).toBe('https://cdn.example.com/logo.svg');
    expect(parsed.info.meta.provider).toBe('OpenAI');
    expect(parsed.info.meta.modelCount).toBe(1);
    expect(parsed.files.index).toBeUndefined();
    expect(parsed.files.presets).toBeDefined();
    expect(parsed.files.logos?.map((file) => file.filename)).toEqual(['logo.svg']);
    expect(parsed.files.assets?.map((file) => file.filename)).toEqual([
      'assets/channels/openai.svg'
    ]);
  });

  it('rejects a model preset package missing presets.json or containing path traversal entries', async () => {
    const missingPresetsWriter = new ZipWriter(new BlobWriter('application/zip'));
    await missingPresetsWriter.add(
      'manifest.json',
      new Uint8ArrayReader(
        Buffer.from(
          JSON.stringify({
            pluginId: 'model-provider-openai',
            version: '1.0.0',
            type: 'model',
            name: { en: 'OpenAI', 'zh-CN': 'OpenAI' },
            description: { en: 'OpenAI', 'zh-CN': 'OpenAI' },
            icon: 'logo.svg',
            meta: {
              schemaVersion: 1,
              provider: 'OpenAI',
              modelCount: 0,
              models: []
            }
          })
        )
      )
    );
    await missingPresetsWriter.add(
      'logo.svg',
      new Uint8ArrayReader(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))
    );
    const missingPresetsPkg = Buffer.from(await (await missingPresetsWriter.close()).arrayBuffer());

    const [missingParsed, missingErr] = await parsePkg({ input: missingPresetsPkg });
    expect(missingParsed).toBeNull();
    expect(missingErr?.reason.en).toContain('presets.json');

    const traversalWriter = new ZipWriter(new BlobWriter('application/zip'));
    await traversalWriter.add('../evil.txt', new Uint8ArrayReader(Buffer.from('bad')));
    const traversalPkg = Buffer.from(await (await traversalWriter.close()).arrayBuffer());

    const [traversalParsed, traversalErr] = await parsePkg({ input: traversalPkg });
    expect(traversalParsed).toBeNull();
    expect(traversalErr?.reason.en).toContain('Invalid file path');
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
  });
});
