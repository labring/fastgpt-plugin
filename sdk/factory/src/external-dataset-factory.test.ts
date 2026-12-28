import {
  createLocalDebugRuntime,
  setCurrentLocalDebugRuntime
} from '@fastgpt-plugin/cli/debug/runtime';
import { afterEach, describe, expect, it } from 'vitest';
import z from 'zod';

import {
  ExternalDatasetDownloadDocumentResultSchema,
  ExternalDatasetGetChunkResultSchema,
  ExternalDatasetGetDocumentResultSchema,
  ExternalDatasetListDatasetsResultSchema,
  ExternalDatasetSearchResultSchema,
  ExternalDatasetValidateResultSchema
} from '@domain/value-objects/external-dataset.vo';
import type { PluginStreamMessageType } from '@domain/value-objects/plugin-stream.vo';
import { PluginChannelHostMethod } from '@infrastructure/plugin/plugin-runtime/ports/channel';

import {
  defineExternalDataset,
  defineExternalDatasetManifest,
  type ExternalDatasetProvider
} from './index';

const RUNTIME_SYSTEM_VAR = {
  app: { id: 'test-app', name: 'Test App' },
  chat: { chatId: 'test-chat', uid: 'tester' },
  time: new Date().toISOString()
};

describe('ExternalDatasetFactory', () => {
  const previousRuntimeMode = process.env.RUNTIME_MODE;

  afterEach(() => {
    setCurrentLocalDebugRuntime(undefined);
    if (previousRuntimeMode === undefined) {
      delete process.env.RUNTIME_MODE;
    } else {
      process.env.RUNTIME_MODE = previousRuntimeMode;
    }
  });

  async function invokeEvent(
    runtime: ReturnType<typeof createLocalDebugRuntime>,
    eventName:
      | 'search'
      | 'validate'
      | 'listDatasets'
      | 'getDocument'
      | 'getChunk'
      | 'downloadDocument',
    payload: Record<string, unknown>
  ): Promise<PluginStreamMessageType[]> {
    const response = await runtime.invokePlugin<
      Record<string, unknown>,
      void,
      never,
      PluginStreamMessageType
    >(eventName, payload, { traceId: 'ext-trace-1' });

    const messages: PluginStreamMessageType[] = [];
    await response.output?.stream.consume((chunk) => {
      messages.push(chunk as PluginStreamMessageType);
    });
    return messages;
  }

  it('handles search, validate, listDatasets, getDocument with stripped runtime systemVar and preserves ping/shutdown lifecycle', async () => {
    const runtime = createLocalDebugRuntime();
    setCurrentLocalDebugRuntime(runtime);
    process.env.RUNTIME_MODE = 'dev';

    let startupCount = 0;
    const shutdownLog: string[] = [];
    const capturedSystemVars: Record<string, unknown>[] = [];
    const secretSchema = z.object({ apiKey: z.string().min(1) });

    defineExternalDataset({
      manifest: defineExternalDatasetManifest({
        pluginId: 'ext-factory-test',
        version: '1.0.0',
        name: { en: 'External Test', 'zh-CN': '外部测试' },
        description: { en: 'External Test', 'zh-CN': '外部测试' },
        meta: { provider: 'mock' }
      }),
      secretSchema,
      startup: async () => {
        startupCount += 1;
        return { tag: 'warm-ext' };
      },
      shutdown: async (appState) => {
        shutdownLog.push(appState.tag);
      },
      provider: {
        search: async (input, ctx) => {
          capturedSystemVars.push(ctx.systemVar as unknown as Record<string, unknown>);
          return {
            chunks: [
              {
                id: 'chunk-1',
                documentId: 'doc-1',
                content: `${ctx.appState.tag}:${ctx.remoteDatasetId}:${input.query}:${ctx.secrets.apiKey}`,
                score: 0.95
              }
            ]
          };
        },
        validate: async (ctx) => {
          capturedSystemVars.push(ctx.systemVar as unknown as Record<string, unknown>);
          return { ok: true, message: `${ctx.appState.tag}:${ctx.remoteDatasetId}` };
        },
        listDatasets: async (input, ctx) => {
          capturedSystemVars.push(ctx.systemVar as unknown as Record<string, unknown>);
          return {
            datasets: [{ id: 'ds-1', name: input.keyword ? `match-${input.keyword}` : 'default' }],
            hasMore: false
          };
        },
        getDocument: async (input, ctx) => {
          capturedSystemVars.push(ctx.systemVar as unknown as Record<string, unknown>);
          return {
            kind: 'chunks',
            documentId: input.documentId,
            chunks: [{ id: 'chunk-1', content: `doc:${ctx.remoteDatasetId}:${input.documentId}` }]
          };
        },
        getChunk: async (input, ctx) => {
          capturedSystemVars.push(ctx.systemVar as unknown as Record<string, unknown>);
          return {
            chunkId: input.chunkId,
            documentId: input.documentId,
            content: `chunk:${ctx.remoteDatasetId}:${input.documentId}:${input.chunkId}`
          };
        },
        downloadDocument: async (input, ctx) => {
          capturedSystemVars.push(ctx.systemVar as unknown as Record<string, unknown>);
          return {
            documentId: input.documentId,
            filename: 'manual.pdf',
            mimeType: 'application/pdf',
            contentBase64: Buffer.from(`file:${ctx.remoteDatasetId}:${input.documentId}`).toString(
              'base64'
            )
          };
        }
      }
    });

    await runtime.waitUntilReady();

    // Host ping RPC must stay intact on PluginFactory
    const pingTimestamp = Date.now();
    const pingRes = await runtime.hostChannel.request(PluginChannelHostMethod.ping, {
      timestamp: pingTimestamp
    });
    expect(pingRes.result).toMatchObject({
      timestamp: pingTimestamp,
      receivedAt: expect.any(Number)
    });

    // All 4 events work with stripped systemVar (no invokeToken / teamId)
    const searchMsgs = await invokeEvent(runtime, 'search', {
      input: { query: 'hello' },
      remoteDatasetId: 'remote-1',
      secrets: { apiKey: 'sk-1', extra: 'ignored' },
      systemVar: RUNTIME_SYSTEM_VAR
    });
    expect(ExternalDatasetSearchResultSchema.parse(searchMsgs[0]?.data).chunks[0]?.content).toBe(
      'warm-ext:remote-1:hello:sk-1'
    );

    const validateMsgs = await invokeEvent(runtime, 'validate', {
      remoteDatasetId: 'remote-1',
      secrets: { apiKey: 'sk-1' },
      systemVar: RUNTIME_SYSTEM_VAR
    });
    expect(ExternalDatasetValidateResultSchema.parse(validateMsgs[0]?.data)).toEqual({
      ok: true,
      message: 'warm-ext:remote-1'
    });

    const listMsgs = await invokeEvent(runtime, 'listDatasets', {
      input: { keyword: 'docs' },
      secrets: { apiKey: 'sk-1' },
      systemVar: RUNTIME_SYSTEM_VAR
    });
    expect(ExternalDatasetListDatasetsResultSchema.parse(listMsgs[0]?.data)).toEqual({
      datasets: [{ id: 'ds-1', name: 'match-docs' }],
      hasMore: false
    });

    const docMsgs = await invokeEvent(runtime, 'getDocument', {
      input: { documentId: 'doc-1' },
      remoteDatasetId: 'remote-1',
      secrets: { apiKey: 'sk-1' },
      systemVar: RUNTIME_SYSTEM_VAR
    });
    expect(ExternalDatasetGetDocumentResultSchema.parse(docMsgs[0]?.data)).toMatchObject({
      kind: 'chunks',
      documentId: 'doc-1',
      chunks: [{ id: 'chunk-1', content: 'doc:remote-1:doc-1' }]
    });

    const chunkMsgs = await invokeEvent(runtime, 'getChunk', {
      input: { documentId: 'doc-1', chunkId: 'chunk-1' },
      remoteDatasetId: 'remote-1',
      secrets: { apiKey: 'sk-1' },
      systemVar: RUNTIME_SYSTEM_VAR
    });
    expect(ExternalDatasetGetChunkResultSchema.parse(chunkMsgs[0]?.data)).toMatchObject({
      chunkId: 'chunk-1',
      documentId: 'doc-1',
      content: 'chunk:remote-1:doc-1:chunk-1'
    });

    const dlMsgs = await invokeEvent(runtime, 'downloadDocument', {
      input: { documentId: 'doc-1' },
      remoteDatasetId: 'remote-1',
      secrets: { apiKey: 'sk-1' },
      systemVar: RUNTIME_SYSTEM_VAR
    });
    expect(ExternalDatasetDownloadDocumentResultSchema.parse(dlMsgs[0]?.data)).toMatchObject({
      documentId: 'doc-1',
      filename: 'manual.pdf',
      mimeType: 'application/pdf'
    });

    expect(startupCount).toBe(1);
    expect(capturedSystemVars).toHaveLength(6);
    for (const sv of capturedSystemVars) {
      expect(sv).not.toHaveProperty('invokeToken');
      expect(sv).not.toHaveProperty('teamId');
    }

    // Host shutdown RPC must execute shutdown(appState)
    const shutdownRes = await runtime.hostChannel.request(PluginChannelHostMethod.shutdown, {
      reason: 'test-end'
    });
    expect(shutdownRes.result).toEqual({ accepted: true });
    expect(shutdownLog).toEqual(['warm-ext']);
  });

  it('reports errors on missing optional handlers and invalid secrets', async () => {
    const runtime = createLocalDebugRuntime();
    setCurrentLocalDebugRuntime(runtime);
    process.env.RUNTIME_MODE = 'dev';

    const minimalProvider: ExternalDatasetProvider = {
      search: async () => ({ chunks: [] })
    };

    const factory = defineExternalDataset({
      manifest: defineExternalDatasetManifest({
        pluginId: 'ext-minimal-test',
        version: '1.0.0',
        name: { en: 'Minimal', 'zh-CN': '极简' },
        description: { en: 'Minimal', 'zh-CN': '极简' }
      }),
      secretSchema: z.object({ token: z.string().min(1) }),
      provider: minimalProvider
    });

    expect(factory.getSupportedEvents()).toEqual(['search']);
    await runtime.waitUntilReady();

    const invalidSecretMsgs = await invokeEvent(runtime, 'search', {
      input: { query: 'q' },
      secrets: { token: '' },
      systemVar: RUNTIME_SYSTEM_VAR
    });
    expect(invalidSecretMsgs[0]?.type).toBe('error');

    const unsupportedValidate = await invokeEvent(runtime, 'validate', {
      secrets: { token: 'ok' },
      systemVar: RUNTIME_SYSTEM_VAR
    });
    expect(unsupportedValidate[0]?.type).toBe('error');
    expect(String(unsupportedValidate[0]?.data)).toContain('does not implement validate');
  });
});
