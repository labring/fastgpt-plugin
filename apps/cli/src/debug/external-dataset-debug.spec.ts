import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, describe, expect, it } from 'vitest';

import { ConnectionGatewayPluginDebugRequestPayloadSchema } from '@domain/value-objects/connection-gateway-debug.vo';

import { loadDebugSession, runDebugPlugin } from './session';

const tempDirs: string[] = [];
const SDK_FACTORY_ENTRY = fileURLToPath(
  new URL('../../../../sdk/factory/src/index.ts', import.meta.url)
);

describe('externalDataset CLI debug session & gateway payload', () => {
  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  });

  it('loads externalDataset snapshot with inputSchema/supportedEvents and runs validate & search with remoteDatasetId', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fastgpt-ext-debug-'));
    tempDirs.push(tempDir);
    const uploadDir = path.join(tempDir, 'uploads');

    await fs.writeFile(
      path.join(tempDir, 'index.ts'),
      [
        `import z from 'zod';`,
        `import { defineExternalDataset, defineExternalDatasetManifest } from ${JSON.stringify(SDK_FACTORY_ENTRY)};`,
        `export default defineExternalDataset({`,
        `  manifest: defineExternalDatasetManifest({`,
        `    pluginId: 'debug-ext-kb',`,
        `    version: '1.0.0',`,
        `    name: { en: 'Debug Ext KB', 'zh-CN': '调试外部库' },`,
        `    description: { en: 'Debug Ext KB', 'zh-CN': '调试外部库' },`,
        `    meta: { provider: 'mock-ext' }`,
        `  }),`,
        `  secretSchema: z.object({ apiKey: z.string() }),`,
        `  inputSchema: z.object({ query: z.string().min(1), topK: z.number().optional() }),`,
        `  provider: {`,
        `    search: async (input, ctx) => ({`,
        `      chunks: [{ id: 'c1', content: ctx.remoteDatasetId + ':' + input.query + ':' + ctx.secrets.apiKey }]`,
        `    }),`,
        `    validate: async (ctx) => ({ ok: true, message: String(ctx.remoteDatasetId ?? '') })`,
        `  }`,
        `});`
      ].join('\n'),
      'utf8'
    );

    const session = await loadDebugSession({ entryDir: tempDir, uploadDir });
    try {
      expect(session.snapshot.type).toBe('externalDataset');
      expect(session.snapshot.pluginId).toBe('debug-ext-kb');
      expect(session.snapshot.supportedEvents).toEqual(['search', 'validate']);
      expect(session.snapshot.inputSchema).toMatchObject({
        type: 'object',
        properties: {
          query: expect.any(Object),
          topK: expect.any(Object)
        }
      });

      // Validate gateway payload schema accepts omitted input and preserves remoteDatasetId
      const parsedValidateReq = ConnectionGatewayPluginDebugRequestPayloadSchema.parse({
        kind: 'plugin-debug.run',
        eventName: 'validate',
        payload: {
          pluginId: 'debug-ext-kb',
          remoteDatasetId: 'kb-42',
          secrets: { apiKey: 'sk-1' },
          systemVar: {
            app: { id: 'app-1', name: 'App' },
            chat: { chatId: 'chat-1' },
            invokeToken: 'tok-1',
            time: '2026-12-24T00:00:00.000Z'
          }
        }
      });
      expect(parsedValidateReq.payload.remoteDatasetId).toBe('kb-42');
      expect(parsedValidateReq.payload.input).toBeUndefined();

      const validateRes = await runDebugPlugin({
        runtime: session.runtime,
        snapshot: session.snapshot,
        eventName: 'validate',
        input: parsedValidateReq.payload.input,
        remoteDatasetId: parsedValidateReq.payload.remoteDatasetId,
        secrets: parsedValidateReq.payload.secrets,
        systemVar: parsedValidateReq.payload.systemVar
      });
      expect(validateRes.error).toBeUndefined();
      expect(validateRes.response).toEqual({ ok: true, message: 'kb-42' });

      const searchRes = await runDebugPlugin({
        runtime: session.runtime,
        snapshot: session.snapshot,
        eventName: 'search',
        input: { query: 'hello' },
        remoteDatasetId: 'kb-42',
        secrets: { apiKey: 'sk-1' }
      });
      expect(searchRes.error).toBeUndefined();
      expect(searchRes.response).toEqual({
        chunks: [{ id: 'c1', content: 'kb-42:hello:sk-1' }]
      });
    } finally {
      await session.runtime.shutdown({ reason: 'test_done' });
    }
  });
});
