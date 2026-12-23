import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PluginRepoPort } from '@domain/ports/plugin/plugin-repo.port';
import { successResult } from '@domain/value-objects/result.vo';
import { ErrorCode } from '@infrastructure/errors/error.registry';

import { DebugPluginRepoOverlay } from './debug-plugin.repo';

describe('DebugPluginRepoOverlay', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('selects plugin metadata by pluginId under one debug source', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(makeGatewayStatus()));
    const repo = createRepo();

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
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(makeGatewayStatus()));
    const repo = createRepo();

    const [plugins, err] = await repo.list({
      sources: ['debug:user:u1']
    });

    expect(err).toBeNull();
    expect(plugins?.map((plugin) => plugin.pluginId)).toEqual(['getTime', 'dbops']);
    expect(new Set(plugins?.map((plugin) => plugin.etag)).size).toBe(2);
  });

  it('ignores legacy description changes in debug metadata etags', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(makeGatewayStatus()))
      .mockResolvedValueOnce(
        jsonResponse(
          makeGatewayStatus({
            metadataOverrides: {
              getTime: {
                toolDescription: 'changed tool description'
              }
            }
          })
        )
      );
    const repo = createRepo();

    const [before, beforeErr] = await repo.list({
      sources: ['debug:user:u1']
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
    const localizedStatus = makeGatewayStatus({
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
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => jsonResponse(localizedStatus));
    const repo = createRepo();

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
    expect(plugin?.children?.[0]?.inputSchema).toMatchObject({
      properties: {
        query: {
          'x-i18n': { title: localizedParameterText }
        }
      }
    });
    expect(listedTool?.description).toEqual(localizedPluginText);
    expect(listedTool?.toolDescription).toEqual(localizedToolText);
    expect(listedTool?.children?.[0]?.toolDescription).toEqual(localizedToolText);
  });


  it('keeps debug etag stable when metadata key order changes', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(makeGatewayStatus()))
      .mockResolvedValueOnce(jsonResponse(makeGatewayStatus({ reverseMetadataKeyOrder: true })));
    const repo = createRepo();

    const [before] = await repo.list({
      sources: ['debug:user:u1']
    });
    const [after] = await repo.list({
      sources: ['debug:user:u1']
    });

    expect(before?.map((plugin) => plugin.etag)).toEqual(after?.map((plugin) => plugin.etag));
  });

  it('keeps fallback plugins when listing mixed normal and debug sources', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(makeGatewayStatus()));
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
    const repo = createRepo({ fallback });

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

  it('keeps fallback tool summaries when listing mixed normal and debug sources', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(makeGatewayStatus()));
    const fallback = makeFallbackRepo({
      tools: [
        {
          pluginId: 'systemTool',
          version: '1.0.0',
          etag: 'system-tool-etag',
          type: 'tool',
          name: { en: 'System Tool', 'zh-CN': 'System Tool' },
          icon: '',
          toolDescription: 'system tool',
          source: 'system',
          isToolset: false,
          hasSecret: false
        }
      ]
    });
    const repo = createRepo({ fallback });

    const [tools, err] = await repo.listToolSummaries({
      sources: ['system', 'debug:user:u1']
    });

    expect(err).toBeNull();
    expect(fallback.listToolSummaries).toHaveBeenCalledWith({ sources: ['system'] });
    expect(tools?.map((tool) => `${tool.source}:${tool.pluginId}`)).toEqual([
      'system:systemTool',
      'debug:user:u1:getTime',
      'debug:user:u1:dbops'
    ]);
  });

  it('filters out non-tool debug plugins in listToolSummaries without throwing', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(
        makeGatewayStatus({
          metadataOverrides: {
            dbops: { type: 'moderation' }
          }
        })
      )
    );
    const repo = createRepo();

    const [tools, err] = await repo.listToolSummaries({
      sources: ['debug:user:u1']
    });

    expect(err).toBeNull();
    expect(tools?.map((tool) => tool.pluginId)).toEqual(['getTime']);
  });

  it('returns pluginRuntimePluginNotFound when requested debug pluginId is absent', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(makeGatewayStatus()));
    const repo = createRepo();

    const [, err] = await repo.getPluginByUserPluginId({
      pluginId: 'missingPlugin',
      source: 'debug:user:u1'
    });

    expect(err).toMatchObject({
      code: ErrorCode.pluginRuntimePluginNotFound
    });
  });

  it('returns pluginRuntimePluginNotFound when connected session has no debug metadata', async () => {
    const statusWithoutDebugMetadata = makeGatewayStatus();
    delete (statusWithoutDebugMetadata.data.session.metadata as Partial<{ pluginDebug: unknown }>)
      .pluginDebug;
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(statusWithoutDebugMetadata));
    const repo = createRepo();

    const [, err] = await repo.getPluginByUserPluginId({
      pluginId: 'getTime',
      source: 'debug:user:u1'
    });

    expect(err).toMatchObject({
      code: ErrorCode.pluginRuntimePluginNotFound
    });
  });

  it('keeps gateway lookup diagnostics when session lookup fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{"error":"missing"}', { status: 404 })
    );
    const repo = createRepo();

    const [, err] = await repo.getPluginByUserPluginId({
      pluginId: 'getTime',
      source: 'debug:user:u1'
    });

    expect(err).toMatchObject({
      code: 'connection_gateway.session_not_found',
      data: {
        source: 'debug:user:u1',
        gatewayBaseUrl: 'http://gateway.local',
        gatewayStatus: 404
      }
    });
  });

  it('classifies gateway 401 auth errors as operationFailed rather than 404 session_not_found', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('{"error":"unauthorized"}', { status: 401 })
    );
    const repo = createRepo();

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

  it('does not expose debug metadata from a disconnected session', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(makeGatewayStatus({ status: 'closed', ownerAlive: false }))
    );
    const repo = createRepo();

    const [, err] = await repo.getPluginByUserPluginId({
      pluginId: 'getTime',
      source: 'debug:user:u1'
    });

    expect(err).toMatchObject({
      code: 'connection_gateway.session_not_found',
      data: {
        source: 'debug:user:u1',
        status: 'closed',
        ownerAlive: false
      }
    });
  });

  it('does not expose debug metadata when gateway owner liveness is missing', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse(makeGatewayStatusWithoutOwnerAlive())
    );
    const repo = createRepo();

    const [, err] = await repo.getPluginByUserPluginId({
      pluginId: 'getTime',
      source: 'debug:user:u1'
    });

    expect(err).toMatchObject({
      code: 'connection_gateway.session_not_found',
      data: {
        source: 'debug:user:u1',
        status: 'connected'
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

  it('fails debug source list when remote debug is disabled', async () => {
    const fallback = makeFallbackRepo();
    const repo = createRepo({ fallback, remoteDebugEnabled: false });

    const [, err] = await repo.list({
      sources: ['system', 'debug:user:u1']
    });

    expect(err).toMatchObject({
      code: 'plugin.remote_debug_disabled'
    });
    expect(fallback.list).not.toHaveBeenCalled();
  });
});

function createRepo(
  input: { fallback?: PluginRepoPort; remoteDebugEnabled?: boolean } = {}
): DebugPluginRepoOverlay {
  return new DebugPluginRepoOverlay({
    fallback: input.fallback ?? makeFallbackRepo(),
    gatewayBaseUrl: 'http://gateway.local',
    authToken: 'token',
    remoteDebugEnabled: input.remoteDebugEnabled ?? true
  });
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

type DebugTestText = string | { en: string; 'zh-CN': string };
type DebugTestToolMetadata = {
  id: string;
  name: DebugTestText;
  description: DebugTestText;
  toolDescription: DebugTestText;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
};
type DebugTestMetadata = {
  source: string;
  pluginId: string;
  version: string;
  description: DebugTestText;
  name: DebugTestText;
  type: 'tool' | 'moderation';
  toolDescription: DebugTestText;
  tags: string[];
  permissions: string[];
  secretSchema: Record<string, unknown>;
  isToolSet: boolean;
  tools: DebugTestToolMetadata[];
};

function makeGatewayStatus({
  status = 'connected',
  ownerAlive = true,
  metadataOverrides = {},
  reverseMetadataKeyOrder = false
}: {
  status?: string;
  ownerAlive?: boolean;
  metadataOverrides?: Record<string, Partial<DebugTestMetadata>>;
  reverseMetadataKeyOrder?: boolean;
} = {}) {
  return {
    data: {
      session: {
        id: 'session-a',
        status,
        sessionScope: {
          source: 'debug:user:u1'
        },
        metadata: {
          pluginDebug: {
            targets: [
              makeMetadata('getTime', '0.1.1', {
                override: metadataOverrides.getTime,
                reverseKeyOrder: reverseMetadataKeyOrder
              }),
              makeMetadata('dbops', '0.2.0', {
                override: metadataOverrides.dbops,
                reverseKeyOrder: reverseMetadataKeyOrder
              })
            ]
          }
        }
      },
      ownerAlive
    }
  };
}

function makeGatewayStatusWithoutOwnerAlive() {
  const status = makeGatewayStatus();
  delete (status.data as Partial<{ ownerAlive: boolean }>).ownerAlive;
  return status;
}

function makeMetadata(
  pluginId: string,
  version: string,
  {
    override = {},
    reverseKeyOrder = false
  }: { override?: Partial<DebugTestMetadata>; reverseKeyOrder?: boolean } = {}) {
  const metadata: DebugTestMetadata = {
    ...makeMetadataBase(pluginId, version),
    ...override
  };

  if (!reverseKeyOrder) {
    return metadata;
  }

  return Object.fromEntries(Object.entries(metadata).reverse()) as DebugTestMetadata;
}

function makeMetadataBase(pluginId: string, version: string): DebugTestMetadata {
  return {
    source: 'debug:user:u1',
    pluginId,
    version,
    type: 'tool' as const,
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
    ]
  };
}
