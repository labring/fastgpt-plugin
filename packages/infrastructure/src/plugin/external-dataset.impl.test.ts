import { describe, expect, it, vi } from 'vitest';

import { ExternalDatasetSchema } from '@domain/entities/external-dataset.entity';
import { PluginTypeEnum } from '@domain/entities/plugin-base.entity';
import {
  isKnownPluginEvent,
  isPluginEventSupported,
  PluginTypeEventNames
} from '@domain/ports/plugin/plugin-runtime-manager.port';
import { createError } from '@domain/value-objects/error.vo';
import { failureResult, successResult } from '@domain/value-objects/result.vo';
import { StreamData } from '@domain/value-objects/stream.vo';
import { ErrorCode } from '@infrastructure/errors/error.registry';

import { externalDatasetPluginCodec } from './codec/external-dataset.codec';
import { ExternalDatasetManager } from './external-dataset.impl';

const makeExternalDatasetPlugin = (
  supportedEvents: (
    | 'search'
    | 'validate'
    | 'listDatasets'
    | 'getDocument'
    | 'getChunk'
    | 'downloadDocument'
  )[] = ['search', 'validate', 'listDatasets', 'getDocument', 'getChunk', 'downloadDocument']
) =>
  ExternalDatasetSchema.parse({
    pluginId: 'dify-dataset',
    version: '1.0.0',
    etag: 'etag-1',
    type: PluginTypeEnum.externalDataset,
    name: { en: 'Dify Dataset', 'zh-CN': 'Dify 知识库' },
    description: { en: 'Dify external KB', 'zh-CN': 'Dify 外部知识库' },
    icon: 'logo.svg',
    secretSchema: { type: 'object', properties: { apiKey: { type: 'string' } } },
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, topK: { type: 'number' } } },
    supportedEvents,
    meta: { provider: 'dify' }
  });

describe('externalDataset codec & event gates', () => {
  it('registers search, validate, listDatasets, getDocument, getChunk, downloadDocument in PluginTypeEventNames', () => {
    expect(PluginTypeEventNames.externalDataset).toEqual([
      'search',
      'validate',
      'listDatasets',
      'getDocument',
      'getChunk',
      'downloadDocument'
    ]);
    expect(isPluginEventSupported('externalDataset', 'search')).toBe(true);
    expect(isPluginEventSupported('externalDataset', 'validate')).toBe(true);
    expect(isPluginEventSupported('externalDataset', 'listDatasets')).toBe(true);
    expect(isPluginEventSupported('externalDataset', 'getDocument')).toBe(true);
    expect(isPluginEventSupported('externalDataset', 'getChunk')).toBe(true);
    expect(isPluginEventSupported('externalDataset', 'downloadDocument')).toBe(true);
    expect(isPluginEventSupported('externalDataset', 'run')).toBe(false);
    expect(isPluginEventSupported('tool', 'search')).toBe(false);
    expect(isKnownPluginEvent('search')).toBe(true);
    expect(isKnownPluginEvent('listDatasets')).toBe(true);
    expect(isKnownPluginEvent('getDocument')).toBe(true);
    expect(isKnownPluginEvent('getChunk')).toBe(true);
    expect(isKnownPluginEvent('downloadDocument')).toBe(true);
  });

  it('roundtrips externalDataset entity through codec', () => {
    const plugin = makeExternalDatasetPlugin(['search', 'validate']);
    const record = externalDatasetPluginCodec.toRecord(plugin);
    const restored = externalDatasetPluginCodec.fromRecord({
      ...record,
      source: 'system',
      status: 'active',
      createdAt: new Date(),
      updatedAt: new Date()
    } as any);

    expect(restored.pluginId).toBe('dify-dataset');
    expect(restored.type).toBe('externalDataset');
    expect(restored.supportedEvents).toEqual(['search', 'validate']);
    expect(restored.inputSchema).toEqual(plugin.inputSchema);
  });
});

describe('ExternalDatasetManager', () => {
  const systemVar = {
    app: { id: 'app1', name: 'app' },
    chat: { chatId: 'chat1', uid: 'u1' },
    invokeToken: 'tok-1',
    time: '2026-12-15'
  };

  const createManager = (plugin: ReturnType<typeof makeExternalDatasetPlugin>, invokeResult: unknown) => {
    const pluginRepo = {
      listVersions: vi.fn().mockResolvedValue(successResult([{ version: '1.0.0' }])),
      getPluginByUserPluginId: vi.fn().mockResolvedValue(successResult(plugin))
    };
    const pluginRuntimeManager = {
      invoke: vi.fn().mockImplementation(async () => {
        const stream = StreamData.create<any>();
        queueMicrotask(() => {
          stream.send({ type: 'response', data: invokeResult });
          stream.end();
        });
        return successResult(stream);
      })
    };
    // Bypass singleton for isolated tests
    return {
      manager: new (ExternalDatasetManager as any)({
        pluginRepo,
        pluginRuntimeManager,
        fastgptBaseUrl: 'http://localhost:3000'
      }) as ExternalDatasetManager,
      pluginRepo,
      pluginRuntimeManager
    };
  };

  it('returns detail for externalDataset plugin and rejects mismatched type', async () => {
    const plugin = makeExternalDatasetPlugin();
    const { manager, pluginRepo } = createManager(plugin, {});

    const [detail, err] = await manager.detail({ pluginId: 'dify-dataset' });
    expect(err).toBeNull();
    expect(detail?.supportedEvents).toEqual([
      'search',
      'validate',
      'listDatasets',
      'getDocument',
      'getChunk',
      'downloadDocument'
    ]);
    expect(detail?.isLatestVersion).toBe(true);

    pluginRepo.getPluginByUserPluginId.mockResolvedValueOnce(
      successResult({ ...plugin, type: 'tool' })
    );
    const [, typeErr] = await manager.detail({ pluginId: 'dify-dataset' });
    expect(typeErr).not.toBeNull();
  });

  it('invokes search, validate, listDatasets and rejects unsupported optional events', async () => {
    const plugin = makeExternalDatasetPlugin(['search']);
    const { manager, pluginRuntimeManager } = createManager(plugin, {
      chunks: [{ id: 'c1', content: 'hello world', score: 0.91, sourceName: 'doc.md' }]
    });

    const [searchRes, searchErr] = await manager.search({
      pluginId: 'dify-dataset',
      remoteDatasetId: 'remote-1',
      input: { query: 'hello', topK: 5 },
      secrets: { apiKey: 'sk-test' },
      systemVar
    });
    expect(searchErr).toBeNull();
    expect(searchRes?.chunks).toHaveLength(1);
    expect(pluginRuntimeManager.invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: 'search',
        payload: expect.objectContaining({ remoteDatasetId: 'remote-1' })
      })
    );

    const [, validateErr] = await manager.validate({
      pluginId: 'dify-dataset',
      secrets: { apiKey: 'sk-test' },
      systemVar
    });
    expect(validateErr).not.toBeNull();

    const [, listErr] = await manager.listDatasets({
      pluginId: 'dify-dataset',
      secrets: { apiKey: 'sk-test' },
      systemVar
    });
    expect(listErr).not.toBeNull();

    const [, docErr] = await manager.getDocument({
      pluginId: 'dify-dataset',
      remoteDatasetId: 'remote-1',
      input: { documentId: 'doc-1' },
      secrets: { apiKey: 'sk-test' },
      systemVar
    });
    expect(docErr).not.toBeNull();

    const [, chunkErr] = await manager.getChunk({
      pluginId: 'dify-dataset',
      remoteDatasetId: 'remote-1',
      input: { documentId: 'doc-1', chunkId: 'seg-1' },
      secrets: { apiKey: 'sk-test' },
      systemVar
    });
    expect(chunkErr).not.toBeNull();

    const [, downloadErr] = await manager.downloadDocument({
      pluginId: 'dify-dataset',
      remoteDatasetId: 'remote-1',
      input: { documentId: 'doc-1' },
      secrets: { apiKey: 'sk-test' },
      systemVar
    });
    expect(downloadErr).not.toBeNull();
  });

  it('invokes getChunk and downloadDocument when supported and validates outputs', async () => {
    const chunkPlugin = makeExternalDatasetPlugin(['search', 'getChunk']);
    const { manager: chunkManager, pluginRuntimeManager: chunkRuntime } = createManager(
      chunkPlugin,
      {
        chunkId: 'seg-1',
        documentId: 'doc-1',
        content: 'Live external chunk content',
        chunkIndex: 2
      }
    );

    const [chunkRes, chunkErr] = await chunkManager.getChunk({
      pluginId: 'dify-dataset',
      remoteDatasetId: 'remote-1',
      input: { documentId: 'doc-1', chunkId: 'seg-1', chunkIndex: 2 },
      secrets: { apiKey: 'sk-test' },
      systemVar
    });
    expect(chunkErr).toBeNull();
    expect(chunkRes?.content).toBe('Live external chunk content');
    expect(chunkRuntime.invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: 'getChunk',
        payload: expect.objectContaining({
          remoteDatasetId: 'remote-1',
          input: expect.objectContaining({ documentId: 'doc-1', chunkId: 'seg-1' })
        })
      })
    );

    const downloadPlugin = makeExternalDatasetPlugin(['search', 'downloadDocument']);
    const { manager: downloadManager, pluginRuntimeManager: downloadRuntime } = createManager(
      downloadPlugin,
      {
        documentId: 'doc-1',
        filename: 'guide.pdf',
        mimeType: 'application/pdf',
        contentBase64: Buffer.from('%PDF-1.4').toString('base64')
      }
    );

    const [dlRes, dlErr] = await downloadManager.downloadDocument({
      pluginId: 'dify-dataset',
      remoteDatasetId: 'remote-1',
      input: { documentId: 'doc-1' },
      secrets: { apiKey: 'sk-test' },
      systemVar
    });
    expect(dlErr).toBeNull();
    expect(dlRes?.filename).toBe('guide.pdf');
    expect(downloadRuntime.invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: 'downloadDocument',
        payload: expect.objectContaining({
          remoteDatasetId: 'remote-1',
          input: { documentId: 'doc-1' }
        })
      })
    );
  });

  it('invokes getDocument when supported and validates discriminated union output', async () => {
    const plugin = makeExternalDatasetPlugin(['search', 'getDocument']);
    const { manager, pluginRuntimeManager } = createManager(plugin, {
      kind: 'chunks',
      documentId: 'doc-1',
      title: 'Guide.md',
      chunks: [{ id: 'seg-1', content: 'Full paragraph', chunkIndex: 0 }],
      total: 1,
      page: 1,
      pageSize: 20,
      hasMore: false
    });

    const [docRes, docErr] = await manager.getDocument({
      pluginId: 'dify-dataset',
      remoteDatasetId: 'remote-1',
      input: { documentId: 'doc-1', chunkId: 'seg-1', page: 1, pageSize: 20 },
      secrets: { apiKey: 'sk-test' },
      systemVar
    });
    expect(docErr).toBeNull();
    expect(docRes?.kind).toBe('chunks');
    if (docRes?.kind === 'chunks') {
      expect(docRes.chunks).toHaveLength(1);
    }
    expect(pluginRuntimeManager.invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: 'getDocument',
        payload: expect.objectContaining({
          remoteDatasetId: 'remote-1',
          input: expect.objectContaining({ documentId: 'doc-1' })
        })
      })
    );
  });

  it('preserves 4xx not-found vs 5xx unexpected errors in lookup and detail', async () => {
    const plugin = makeExternalDatasetPlugin();
    const { manager, pluginRepo } = createManager(plugin, {});

    pluginRepo.getPluginByUserPluginId.mockResolvedValueOnce(
      failureResult(createError(ErrorCode.notFound, { message: 'missing' }))
    );
    const [, notFoundErr] = await manager.search({
      pluginId: 'missing',
      input: { query: 'test' },
      systemVar
    });
    expect(notFoundErr?.code).toBe(ErrorCode.pluginRuntimePluginNotFound);

    pluginRepo.getPluginByUserPluginId.mockResolvedValueOnce(
      failureResult(createError(ErrorCode.operationFailed, { message: 'db timeout' }))
    );
    const [, serverErr] = await manager.search({
      pluginId: 'dify-dataset',
      input: { query: 'test' },
      systemVar
    });
    expect(serverErr?.code).toBe(ErrorCode.operationFailed);

    pluginRepo.getPluginByUserPluginId.mockResolvedValueOnce(
      failureResult(createError(ErrorCode.notFound, { message: 'missing' }))
    );
    const [, detailNotFoundErr] = await manager.detail({ pluginId: 'missing' });
    expect(detailNotFoundErr?.code).toBe(ErrorCode.notFound);

    pluginRepo.getPluginByUserPluginId.mockResolvedValueOnce(
      failureResult(createError(ErrorCode.operationFailed, { message: 'db down' }))
    );
    const [, detailServerErr] = await manager.detail({ pluginId: 'dify-dataset' });
    expect(detailServerErr?.code).not.toBe(ErrorCode.notFound);
    expect(detailServerErr?.code).not.toBe(ErrorCode.pluginRuntimePluginNotFound);
  });
});
