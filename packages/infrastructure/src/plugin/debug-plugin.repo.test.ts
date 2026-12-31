import { ConnectionGatewayClient } from '@fastgpt-plugin/connection-gateway-protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PluginTypeEnum } from '@domain/entities/plugin.entity';
import type { PluginRepoPort } from '@domain/ports/plugin/plugin-repo.port';
import {
  type DebugPluginMetadata,
  PluginDebugMetadataFrameSchema
} from '@domain/value-objects/connection-gateway-debug.vo';
import { successResult } from '@domain/value-objects/result.vo';
import { ErrorCode } from '@infrastructure/errors/error.registry';

import { InMemoryPluginDebugConnectionStore } from './debug-connection.store';
import { DebugPluginRepoOverlay } from './debug-plugin.repo';

describe('DebugPluginRepoOverlay', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('selects plugin metadata by pluginId under one debug source', async () => {
    const store = await makeSeededStore();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(makeConnectionStatus()));
    const repo = createRepo({ store });

    const [plugin, err] = await repo.getPluginByUserPluginId({
      pluginId: 'dbops',
      source: 'debug:user:u1'
    });

    expect(err).toBeNull();
    expect(plugin).toMatchObject({
      pluginId: 'dbops',
      version: '0.2.0'
    });
  });

  it('forwards source-aware installation lifecycle methods to the fallback repo', async () => {
    const fallback = makeFallbackRepo();
    const repo = createRepo({ fallback });
    const uniqueId = {
      pluginId: 'plugin-a',
      version: '1.0.0',
      etag: 'etag-a'
    };
    const source = 'team-a';
    const createInput = {
      plugin: {} as never,
      pending: false,
      source,
      files: {} as never
    };

    await repo.createPlugin(createInput);
    await repo.disableUnreferencedPlugins([uniqueId]);
    await repo.deletePluginInstallation({
      ...uniqueId,
      source
    });
    await repo.confirmPlugin(uniqueId, source);

    expect(fallback.disableUnreferencedPlugins).toHaveBeenCalledWith([uniqueId]);
    expect(fallback.deletePluginInstallation).toHaveBeenCalledWith({
      ...uniqueId,
      source
    });
    expect(fallback.confirmPlugin).toHaveBeenCalledWith(uniqueId, source);
    expect(fallback.createPlugin).toHaveBeenCalledWith(createInput);
  });

  it('lists all debug plugins mounted under one source', async () => {
    const store = await makeSeededStore();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(makeConnectionStatus()));
    const repo = createRepo({ store });

    const [plugins, err] = await repo.list({
      sources: ['debug:user:u1']
    });

    expect(err).toBeNull();
    expect(plugins?.map((plugin) => plugin.pluginId)).toEqual(['getTime', 'dbops']);
    expect(new Set(plugins?.map((plugin) => plugin.etag)).size).toBe(2);
  });

  it('ignores legacy description changes in debug metadata etags', async () => {
    const store = await makeSeededStore();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      jsonResponse(makeConnectionStatus())
    );
    const repo = createRepo({ store });

    const [before, beforeErr] = await repo.list({
      sources: ['debug:user:u1']
    });
    await store.updateMetadata({
      connId: 'conn-a',
      metadata: {
        targets: [
          makeMetadata('getTime', '0.1.1', {
            override: { toolDescription: 'changed tool description' }
          }),
          makeMetadata('dbops', '0.2.0')
        ]
      }
    });
    const [after, afterErr] = await repo.list({
      sources: ['debug:user:u1']
    });

    expect(beforeErr).toBeNull();
    expect(afterErr).toBeNull();
    expect(before?.find((plugin) => plugin.pluginId === 'getTime')?.version).toBe('0.1.1');
    expect(after?.find((plugin) => plugin.pluginId === 'getTime')?.version).toBe('0.1.1');
    expect(before?.find((plugin) => plugin.pluginId === 'getTime')?.etag).toBe(
      after?.find((plugin) => plugin.pluginId === 'getTime')?.etag
    );
  });

  it('ignores legacy descriptions and preserves canonical localized metadata', async () => {
    const localizedPluginText = { en: 'Search plugin', 'zh-CN': '搜索插件' };
    const localizedToolText = { en: 'Search documents', 'zh-CN': '搜索文档' };
    const localizedParameterText = { en: 'Search query', 'zh-CN': '搜索内容' };
    const store = await makeSeededStore({
      metadataOverrides: {
        dbops: {
          name: localizedPluginText,
          description: localizedPluginText,
          toolDescription: localizedToolText,
          isToolSet: true,
          tools: [
            {
              id: 'search',
              name: localizedToolText,
              description: localizedToolText,
              toolDescription: localizedToolText,
              inputSchema: {
                type: 'object',
                properties: {
                  query: {
                    title: 'Search query',
                    toolDescription: localizedParameterText,
                    'x-i18n': { title: localizedParameterText }
                  }
                }
              },
              outputSchema: { type: 'object' }
            }
          ]
        }
      }
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      jsonResponse(makeConnectionStatus())
    );
    const repo = createRepo({ store });

    const [plugin, pluginErr] = await repo.getPluginByUserPluginId({
      pluginId: 'dbops',
      source: 'debug:user:u1'
    });
    const [tools, listErr] = await repo.listToolSummaries({ sources: ['debug:user:u1'] });
    const listedTool = tools?.find((tool) => tool.pluginId === 'dbops');

    expect(pluginErr).toBeNull();
    expect(listErr).toBeNull();
    if (plugin?.type !== 'tool') {
      throw new Error('Expected debug tool plugin');
    }
    expect(plugin?.name).toEqual(localizedPluginText);
    expect(plugin?.description).toEqual(localizedPluginText);
    expect(plugin?.toolDescription).toEqual(localizedToolText);
    expect(plugin?.children?.[0]?.toolDescription).toEqual(localizedToolText);
    expect(listedTool?.description).toEqual(localizedPluginText);
    expect(listedTool?.toolDescription).toEqual(localizedToolText);
    expect(listedTool?.children?.[0]?.toolDescription).toEqual(localizedToolText);
  });

  it('keeps debug etag stable when metadata key order changes', async () => {
    const store = await makeSeededStore();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      jsonResponse(makeConnectionStatus())
    );
    const repo = createRepo({ store });

    const [before] = await repo.list({ sources: ['debug:user:u1'] });
    await store.updateMetadata({
      connId: 'conn-a',
      metadata: {
        targets: [
          makeMetadata('getTime', '0.1.1', { reverseKeyOrder: true }),
          makeMetadata('dbops', '0.2.0', { reverseKeyOrder: true })
        ]
      }
    });
    const [after] = await repo.list({ sources: ['debug:user:u1'] });

    expect(before?.map((plugin) => plugin.etag)).toEqual(after?.map((plugin) => plugin.etag));
  });

  it('keeps fallback plugins when listing mixed normal and debug sources', async () => {
    const store = await makeSeededStore();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(makeConnectionStatus()));
    const fallback = makeFallbackRepo({
      plugins: [
        {
          pluginId: 'systemSearch',
          version: '1.0.0',
          etag: 'system-etag',
          type: 'tool',
          name: { en: 'System Search', 'zh-CN': 'System Search' },
          icon: '',
          source: 'system'
        }
      ]
    });
    const repo = createRepo({ fallback, store });

    const [plugins, err] = await repo.list({
      sources: ['system', 'debug:user:u1']
    });

    expect(err).toBeNull();
    expect(fallback.list).toHaveBeenCalledWith({ sources: ['system'] });
    expect(plugins?.map((plugin) => `${plugin.source}:${plugin.pluginId}`)).toEqual([
      'system:systemSearch',
      'debug:user:u1:getTime',
      'debug:user:u1:dbops'
    ]);
  });

  it('filters out non-tool debug plugins in listToolSummaries without throwing', async () => {
    const store = await makeSeededStore({
      metadataOverrides: {
        dbops: { type: PluginTypeEnum.moderation }
      }
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(makeConnectionStatus()));
    const repo = createRepo({ store });

    const [tools, err] = await repo.listToolSummaries({
      sources: ['debug:user:u1']
    });

    expect(err).toBeNull();
    expect(tools?.map((tool) => tool.pluginId)).toEqual(['getTime']);
  });

  it('preserves externalDataset inputSchema, supportedEvents, and meta through frame parsing', async () => {
    const inputSchema = {
      type: 'object',
      properties: {
        query: { type: 'string' },
        topK: { type: 'number' }
      }
    };
    const supportedEvents = ['search', 'validate', 'getChunks'];
    const meta = {
      provider: 'dify',
      docUrl: 'https://docs.example.com/external-dataset'
    };
    const frame = PluginDebugMetadataFrameSchema.parse({
      kind: 'plugin-debug.metadata',
      targets: [
        {
          source: 'debug:user:u1',
          pluginId: 'ext-kb',
          version: '1.0.0',
          type: PluginTypeEnum.externalDataset,
          name: 'External KB',
          description: 'External KB description',
          tags: ['dataset'],
          permissions: [],
          secretSchema: {},
          inputSchema,
          supportedEvents,
          meta,
          isToolSet: false,
          tools: []
        }
      ]
    });

    expect(frame.targets[0]?.inputSchema).toEqual(inputSchema);
    expect(frame.targets[0]?.supportedEvents).toEqual(supportedEvents);
    expect(frame.targets[0]?.meta).toEqual(meta);

    const store = new InMemoryPluginDebugConnectionStore();
    await store.registerPending({
      connId: 'conn-a',
      tmbId: 'u1',
      source: 'debug:user:u1',
      ttlMs: 60_000
    });
    await store.activate({ connId: 'conn-a' });
    await store.updateMetadata({
      connId: 'conn-a',
      metadata: {
        targets: frame.targets
      }
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(makeConnectionStatus()));
    const repo = createRepo({ store });

    const [plugin, err] = await repo.getPluginByUserPluginId({
      pluginId: 'ext-kb',
      source: 'debug:user:u1'
    });

    expect(err).toBeNull();
    expect(plugin).toMatchObject({
      pluginId: 'ext-kb',
      version: '1.0.0',
      type: PluginTypeEnum.externalDataset,
      inputSchema,
      supportedEvents,
      meta
    });
  });

  it('returns pluginRuntimePluginNotFound when requested debug pluginId is absent', async () => {
    const store = await makeSeededStore();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(makeConnectionStatus()));
    const repo = createRepo({ store });

    const [, err] = await repo.getPluginByUserPluginId({
      pluginId: 'missingPlugin',
      source: 'debug:user:u1'
    });

    expect(err).toMatchObject({
      code: ErrorCode.pluginRuntimePluginNotFound
    });
  });

  it('returns pluginRuntimePluginNotFound when connected session has no debug metadata', async () => {
    const store = new InMemoryPluginDebugConnectionStore();
    await store.registerPending({
      connId: 'conn-a',
      tmbId: 'u1',
      source: 'debug:user:u1',
      ttlMs: 60_000
    });
    await store.activate({ connId: 'conn-a' });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(makeConnectionStatus()));
    const repo = createRepo({ store });

    const [, err] = await repo.getPluginByUserPluginId({
      pluginId: 'getTime',
      source: 'debug:user:u1'
    });

    expect(err).toMatchObject({
      code: ErrorCode.pluginRuntimePluginNotFound
    });
  });

  it('returns connectionGatewaySessionNotFound when gateway reports 404 for active connId', async () => {
    const store = await makeSeededStore();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{"error":"missing"}', { status: 404 })
    );
    const repo = createRepo({ store });

    const [, err] = await repo.getPluginByUserPluginId({
      pluginId: 'getTime',
      source: 'debug:user:u1'
    });

    expect(err).toMatchObject({
      code: 'connection_gateway.session_not_found'
    });
  });

  it('classifies gateway 401 auth errors as operationFailed rather than 404 session_not_found', async () => {
    const store = await makeSeededStore();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{"error":"unauthorized"}', { status: 401 })
    );
    const repo = createRepo({ store });

    const [, err] = await repo.getPluginByUserPluginId({
      pluginId: 'getTime',
      source: 'debug:user:u1'
    });

    expect(err).toMatchObject({
      code: 'common.operation_failed',
      data: {
        source: 'debug:user:u1',
        gatewayBaseUrl: 'http://gateway.local',
        gatewayStatus: 401
      }
    });
  });

  it('fails closed without gateway lookup when remote debug is disabled', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const repo = createRepo({ remoteDebugEnabled: false });

    const [, err] = await repo.getPluginByUserPluginId({
      pluginId: 'getTime',
      source: 'debug:user:u1'
    });

    expect(err).toMatchObject({
      code: 'plugin.remote_debug_disabled'
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

function createRepo(
  input: {
    fallback?: PluginRepoPort;
    store?: InMemoryPluginDebugConnectionStore;
    remoteDebugEnabled?: boolean;
  } = {}
): DebugPluginRepoOverlay {
  return new DebugPluginRepoOverlay({
    fallback: input.fallback ?? makeFallbackRepo(),
    debugConnectionStore: input.store ?? new InMemoryPluginDebugConnectionStore(),
    gatewayClient: new ConnectionGatewayClient({
      baseUrl: 'http://gateway.local',
      authToken: 'token'
    }),
    remoteDebugEnabled: input.remoteDebugEnabled ?? true
  });
}

async function makeSeededStore(
  options: {
    metadataOverrides?: Record<string, Partial<DebugPluginMetadata>>;
  } = {}
): Promise<InMemoryPluginDebugConnectionStore> {
  const store = new InMemoryPluginDebugConnectionStore();
  await store.registerPending({
    connId: 'conn-a',
    tmbId: 'u1',
    source: 'debug:user:u1',
    ttlMs: 60_000
  });
  await store.activate({ connId: 'conn-a' });
  await store.updateMetadata({
    connId: 'conn-a',
    metadata: {
      targets: [
        makeMetadata('getTime', '0.1.1', { override: options.metadataOverrides?.getTime }),
        makeMetadata('dbops', '0.2.0', { override: options.metadataOverrides?.dbops })
      ]
    }
  });
  return store;
}

function makeConnectionStatus(connected = true) {
  return {
    data: {
      connId: 'conn-a',
      namespace: 'plugin-debug',
      nodeId: 'node-a',
      podAddr: 'http://100.64.0.1:3010',
      connected,
      connectedAt: 1000,
      lastSeenAt: 2000,
      expiresAt: 17000
    }
  };
}

function makeFallbackRepo({
  plugins = [],
  tools = []
}: {
  plugins?: unknown[];
  tools?: unknown[];
} = {}): PluginRepoPort {
  return {
    getPendingPluginIds: vi.fn().mockResolvedValue(successResult([])),
    createPlugin: vi.fn().mockResolvedValue(successResult({})),
    confirmPlugin: vi.fn(),
    rollbackPluginActivation: vi.fn(),
    deletePendingPlugin: vi.fn().mockResolvedValue(successResult({})),
    getPluginMetaById: vi.fn(),
    getPluginById: vi.fn(),
    getPluginsByPluginId: vi.fn().mockResolvedValue(successResult([])),
    getPluginByUserPluginId: vi.fn(),
    listVersions: vi.fn().mockResolvedValue(successResult([])),
    list: vi.fn().mockResolvedValue(successResult(plugins)),
    listToolSummaries: vi.fn().mockResolvedValue(successResult(tools)),
    listActive: vi.fn().mockResolvedValue(successResult([])),
    disablePlugins: vi.fn().mockResolvedValue(successResult({})),
    disableUnreferencedPlugins: vi.fn().mockResolvedValue(successResult({ plugins: [] })),
    deletePluginInstallation: vi.fn().mockResolvedValue(successResult({ plugins: [] })),
    pruneDisabled: vi.fn().mockResolvedValue(successResult({ count: 0, plugins: [] })),
    listTags: vi.fn().mockResolvedValue(successResult([])),
    getPluginFileAccessURL: vi.fn()
  } as unknown as PluginRepoPort;
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      'Content-Type': 'application/json'
    }
  });
}

function makeMetadata(
  pluginId: string,
  version: string,
  {
    override = {},
    reverseKeyOrder = false
  }: { override?: Partial<DebugPluginMetadata>; reverseKeyOrder?: boolean } = {}
): DebugPluginMetadata {
  const metadata: DebugPluginMetadata = {
    source: 'debug:user:u1',
    pluginId,
    version,
    type: PluginTypeEnum.tool,
    name: pluginId,
    description: `${pluginId} description`,
    toolDescription: `${pluginId} tool`,
    tags: ['tools'],
    permissions: [],
    secretSchema: {},
    isToolSet: false,
    tools: [
      {
        id: pluginId,
        name: pluginId,
        description: `${pluginId} description`,
        toolDescription: `${pluginId} tool`,
        inputSchema: {},
        outputSchema: {}
      }
    ],
    ...override
  };

  if (!reverseKeyOrder) {
    return metadata;
  }

  return Object.fromEntries(Object.entries(metadata).reverse()) as DebugPluginMetadata;
}
