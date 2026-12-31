import { describe, expect, it, vi } from 'vitest';

import { FastGPTPluginClient } from './client';
import { PluginPermissionEnum, PluginPermissionEnumSchema, type WorkflowListType } from './index';

describe('FastGPTPluginClient workflows', () => {
  it('returns workflow templates unchanged without a locale parameter', async () => {
    const workflowText = 'Workflow text';
    const workflowData: WorkflowListType = [
      {
        templateId: 'sample-template',
        name: workflowText,
        intro: 'Workflow introduction',
        avatar: 'workflow-avatar',
        tags: ['advanced'],
        type: 'advanced',
        workflow: {
          nodes: [
            {
              nodeId: 'node-1',
              name: 'Prompt',
              intro: 'Collect a prompt',
              flowNodeType: 'chatNode',
              customNodeSetting: { mode: 'preserve' },
              inputs: [
                {
                  key: 'prompt',
                  label: 'Prompt',
                  description: 'Prompt description',
                  placeholder: 'Enter text',
                  toolDescription: 'Prompt for the model',
                  debugLabel: 'Prompt debug label',
                  valueDesc: 'Prompt value',
                  value: 'Keep this machine value',
                  dynamicInputSetting: { enabled: true }
                }
              ],
              outputs: [
                {
                  id: 'result',
                  key: 'result',
                  label: 'Result',
                  description: 'Generated result',
                  valueDesc: 'Result value',
                  valueType: 'string'
                }
              ]
            }
          ],
          edges: [],
          chatConfig: { model: 'machine-model' }
        }
      }
    ];
    const { client, fetchMock } = createClient(workflowData);

    const result = await client.listWorkflows();

    expect(result).toEqual(workflowData);
    expect(result[0]?.name).toBe(workflowText);
    expect(result[0]?.workflow.nodes[0]?.inputs?.[0]?.toolDescription).toBe('Prompt for the model');
    expect(result[0]?.workflow.nodes[0]?.inputs?.[0]?.value).toBe('Keep this machine value');
    expect(result[0]?.workflow.nodes[0]?.inputs?.[0]?.dynamicInputSetting).toEqual({ enabled: true });
    expect(getRequest(fetchMock)).toMatchObject({
      url: 'https://plugin.local/api/workflow/list',
      method: 'GET'
    });
    expect(new URL(getRequest(fetchMock).url).search).toBe('');
  });
});

describe('FastGPTPluginClient debug sessions', () => {
  it('gets enabled Plugin service features', async () => {
    const { client, fetchMock } = createClient({
      remoteDebug: true
    });

    const result = await client.getPluginServiceFeatures();

    expect(result.remoteDebug).toBe(true);
    expect(getRequest(fetchMock)).toMatchObject({
      url: 'https://plugin.local/api/plugin/features',
      method: 'GET',
      authorization: 'Bearer token'
    });
  });

  it('enables a debug channel', async () => {
    const { client, fetchMock } = createClient({
      tmbId: 'tmb-1',
      source: 'debug:tmbId:tmb-1',
      status: 'enabled',
      enabled: true,
      keyId: 'key-1',
      connectionKey: 'connection-key',
      createdAt: 1000,
      updatedAt: 1000
    });

    const result = await client.createDebugSession({ tmbId: 'tmb-1' });

    expect(result.connectionKey).toBe('connection-key');
    expect(getRequest(fetchMock)).toMatchObject({
      url: 'https://plugin.local/api/plugin/debug-sessions',
      method: 'POST',
      authorization: 'Bearer token',
      body: { tmbId: 'tmb-1' }
    });
  });

  it('refreshes a debug channel connection key', async () => {
    const { client, fetchMock } = createClient({
      tmbId: 'tmb-1',
      source: 'debug:tmbId:tmb-1',
      status: 'enabled',
      enabled: true,
      keyId: 'key-2',
      connectionKey: 'new-connection-key',
      createdAt: 1000,
      updatedAt: 2000
    });

    const result = await client.refreshDebugSessionKey({ tmbId: 'tmb-1' });

    expect(result.keyId).toBe('key-2');
    expect(getRequest(fetchMock)).toMatchObject({
      url: 'https://plugin.local/api/plugin/debug-sessions/key:refresh',
      method: 'POST',
      body: { tmbId: 'tmb-1' }
    });
  });

  it('exchanges a debug channel connection key', async () => {
    const { client, fetchMock } = createClient({
      gatewayUrl: 'wss://gateway.local/connection-gateway/v1',
      transport: 'websocket',
      source: 'debug:tmbId:tmb-1',
      connectToken: 'connect-token',
      expiresAt: 2000
    });

    const result = await client.exchangeDebugSessionConnectionKey({
      connectionKey: 'connection-key'
    });

    expect(result.connectToken).toBe('connect-token');
    expect(getRequest(fetchMock)).toMatchObject({
      url: 'https://plugin.local/api/plugin/debug-sessions/connection-key:exchange',
      method: 'POST',
      body: { connectionKey: 'connection-key' }
    });
  });

  it('gets debug channel status', async () => {
    const { client, fetchMock } = createClient({
      tmbId: 'tmb-1',
      source: 'debug:tmbId:tmb-1',
      status: 'connected',
      enabled: true,
      keyId: 'key-1',
      plugins: [],
      gateway: {
        sessionId: 'gateway-session-1',
        ownerAlive: true,
        mailboxLag: 0
      }
    });

    const result = await client.getDebugSessionStatus({
      tmbId: 'tmb-1'
    });

    expect(result.status).toBe('connected');
    expect(getRequest(fetchMock)).toMatchObject({
      url: 'https://plugin.local/api/plugin/debug-sessions/tmb-1',
      method: 'GET'
    });
  });

  it('revokes a debug channel', async () => {
    const { client, fetchMock } = createClient({
      revoked: true
    });

    const result = await client.revokeDebugSession({
      tmbId: 'tmb-1',
      reason: 'done'
    });

    expect(result.revoked).toBe(true);
    expect(getRequest(fetchMock)).toMatchObject({
      url: 'https://plugin.local/api/plugin/debug-sessions/tmb-1/revoke',
      method: 'POST',
      body: { tmbId: 'tmb-1', reason: 'done' }
    });
  });
});

function createClient(data: unknown): {
  client: FastGPTPluginClient;
  fetchMock: ReturnType<typeof vi.fn>;
} {
  const fetchMock = vi.fn(async () =>
    new Response(JSON.stringify({ data }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json'
      }
    })
  );

  return {
    client: new FastGPTPluginClient({
      baseUrl: 'https://plugin.local',
      token: 'token',
      fetch: fetchMock as typeof fetch
    }),
    fetchMock
  };
}

function getRequest(fetchMock: ReturnType<typeof vi.fn>): {
  url: string;
  method: string;
  authorization: string | null;
  body: unknown;
} {
  const [url, init] = fetchMock.mock.calls.at(-1) as [string, RequestInit];
  const headers = new Headers(init.headers);

  return {
    url,
    method: init.method ?? 'GET',
    authorization: headers.get('Authorization'),
    body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined
  };
}

const makeJsonResponse = (payload: unknown) =>
  new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      'Content-Type': 'application/json'
    }
  });

const readJsonBody = (request: RequestInit) =>
  JSON.parse(String(request.body)) as Record<string, unknown>;

describe('FastGPTPluginClient plugin README localization', () => {
  it('returns localized README URLs alongside the legacy URL from plugin lists', async () => {
    const fetch = vi.fn().mockResolvedValue(
      makeJsonResponse({
        data: [
          {
            pluginId: 'readme-demo',
            version: '1.0.0',
            etag: 'etag-1',
            type: 'tool',
            name: { en: 'README demo', 'zh-CN': 'README 示例' },
            icon: 'https://cdn.example.com/logo.svg',
            readmeUrl: 'https://cdn.example.com/README.md',
            readmeUrls: {
              en: 'https://cdn.example.com/README.en.md',
              'zh-CN': 'https://cdn.example.com/README.zh-CN.md'
            },
            description: { en: 'README demo', 'zh-CN': 'README 示例' },
            source: 'system'
          }
        ]
      })
    );
    const client = new FastGPTPluginClient({
      baseUrl: 'https://plugin.example.com',
      fetch: fetch as unknown as typeof globalThis.fetch
    });

    const plugins = await client.listPlugins();

    expect(plugins[0]?.readmeUrl).toBe('https://cdn.example.com/README.md');
    expect(plugins[0]?.readmeUrls?.en).toBe('https://cdn.example.com/README.en.md');
    expect(plugins[0]?.readmeUrls?.['zh-CN']).toBe('https://cdn.example.com/README.zh-CN.md');
    expect(fetch.mock.calls[0]?.[0]).toBe('https://plugin.example.com/api/plugins');
  });
});

describe('FastGPTPluginClient plugin source payloads', () => {
  it('passes source when uploading plugin packages', async () => {
    const fetch = vi.fn().mockResolvedValue(makeJsonResponse({ data: { plugins: [] } }));
    const client = new FastGPTPluginClient({
      baseUrl: 'https://plugin.example.com',
      fetch: fetch as unknown as typeof globalThis.fetch
    });

    await client.uploadPlugin([new Blob(['pkg'])], { source: 'team-a' });

    const [, request] = fetch.mock.calls[0] as [string, RequestInit];
    expect(request.body).toBeInstanceOf(FormData);
    expect((request.body as FormData).get('source')).toBe('team-a');
  });

  it('passes source when confirming plugins', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const client = new FastGPTPluginClient({
      baseUrl: 'https://plugin.example.com',
      fetch: fetch as unknown as typeof globalThis.fetch
    });

    await client.confirmPlugin(
      [
        {
          pluginId: 'plugin-a',
          version: '1.0.0',
          etag: 'etag-a'
        }
      ],
      { source: 'team-a' }
    );

    expect(fetch).toHaveBeenCalledWith(
      'https://plugin.example.com/api/plugin/confirm',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          uniqueIds: [
            {
              pluginId: 'plugin-a',
              version: '1.0.0',
              etag: 'etag-a'
            }
          ],
          source: 'team-a'
        })
      })
    );
  });

  it('passes source when installing plugins from URLs', async () => {
    const fetch = vi.fn().mockResolvedValue(makeJsonResponse({ data: {} }));
    const client = new FastGPTPluginClient({
      baseUrl: 'https://plugin.example.com',
      fetch: fetch as unknown as typeof globalThis.fetch
    });

    await client.installPlugins(['https://cdn.example.com/plugin.pkg'], { source: 'team-a' });

    const [, request] = fetch.mock.calls[0] as [string, RequestInit];
    expect(fetch.mock.calls[0]?.[0]).toBe('https://plugin.example.com/api/plugin/install');
    expect(request.method).toBe('POST');
    expect(readJsonBody(request)).toEqual({
      urls: ['https://cdn.example.com/plugin.pkg'],
      source: 'team-a'
    });
  });

  it('deletes a plugin installation from the requested source', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const client = new FastGPTPluginClient({
      baseUrl: 'https://plugin.example.com',
      fetch: fetch as unknown as typeof globalThis.fetch
    });

    await client.deletePlugin({
      pluginId: 'plugin-a',
      version: '1.0.0',
      source: 'team-a'
    });

    const [, request] = fetch.mock.calls[0] as [string, RequestInit];
    expect(fetch.mock.calls[0]?.[0]).toBe('https://plugin.example.com/api/plugin/delete');
    expect(request.method).toBe('POST');
    expect(readJsonBody(request)).toEqual({
      pluginId: 'plugin-a',
      version: '1.0.0',
      source: 'team-a'
    });
  });

  it('deletes all plugin versions from the requested source explicitly', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    const client = new FastGPTPluginClient({
      baseUrl: 'https://plugin.example.com',
      fetch: fetch as unknown as typeof globalThis.fetch
    });

    await client.deletePlugin({
      pluginId: 'plugin-a',
      source: 'team-a',
      scope: 'allVersions'
    });

    const [, request] = fetch.mock.calls[0] as [string, RequestInit];
    expect(readJsonBody(request)).toEqual({
      pluginId: 'plugin-a',
      source: 'team-a',
      scope: 'allVersions'
    });
  });
});

describe('FastGPTPluginClient restoration', () => {
  it('sends an exact source-scoped identity without uploading package files', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    const client = new FastGPTPluginClient({ baseUrl: 'http://plugin.local', fetch });
    await client.restorePlugin({ pluginId: 'keyword', version: '1.0.0', etag: 'abc', source: 'system' });
    expect(fetch).toHaveBeenCalledWith('http://plugin.local/api/plugin/restore', expect.objectContaining({ method: 'POST', body: JSON.stringify({ pluginId: 'keyword', version: '1.0.0', etag: 'abc', source: 'system' }) }));
  });
});

describe('sdk-client permission re-exports', () => {
  it('re-exports model:invoke from PluginPermissionEnum and PluginPermissionEnumSchema', () => {
    expect(PluginPermissionEnum['model:invoke']).toBe('model:invoke');
    expect(PluginPermissionEnumSchema.safeParse('model:invoke')).toEqual({
      success: true,
      data: 'model:invoke'
    });
  });
});

describe('FastGPTPluginClient external dataset chunks', () => {
  it('posts one batch with independent results and rejects invalid sizes before transport', async () => {
    const items = [{ documentId: 'doc', chunkId: 'one' }, { chunkId: 'two' }];
    const result = {
      items: [
        { ...items[0], status: 'ok', content: 'text' },
        { ...items[1], status: 'not_found' }
      ]
    };
    const { client, fetchMock } = createClient(result);
    const params = {
      pluginId: 'example-dataset',
      remoteDatasetId: 'remote',
      systemVar: {
        app: { id: 'app', name: 'test' },
        chat: { chatId: 'chat' },
        invokeToken: '',
        time: 'now'
      },
      input: { items }
    };
    await expect(client.getExternalDatasetChunks(params)).resolves.toEqual(result);
    expect(getRequest(fetchMock)).toMatchObject({
      url: 'https://plugin.local/api/external-dataset/get-chunks',
      method: 'POST',
      body: { input: { items } }
    });
    for (const size of [1, 100]) {
      const batch = Array.from({ length: size }, (_, i) => ({ chunkId: String(i) }));
      await client.getExternalDatasetChunks({ ...params, input: { items: batch } });
      expect(getRequest(fetchMock).body).toMatchObject({ input: { items: batch } });
    }
    for (const invalid of [[], Array(101).fill(items[0])]) {
      await expect(
        client.getExternalDatasetChunks({ ...params, input: { items: invalid } })
      ).rejects.toThrow();
    }
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe('FastGPTPluginClient model presets', () => {
  it('fetches model preset meta', async () => {
    const fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            updatedAt: '2026-12-29T12:00:00.000Z',
            modelCount: 12,
            providerCount: 3,
            providers: [
              {
                pluginId: 'model-provider-openai',
                provider: 'OpenAI',
                version: '1.0.0',
                etag: 'abcd1234',
                source: 'marketplace',
                modelCount: 12,
                updatedAt: '2026-12-29T12:00:00.000Z'
              }
            ]
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    const client = new FastGPTPluginClient({
      baseUrl: 'https://plugin.example.com',
      token: 'secret',
      fetch: fetch as unknown as typeof globalThis.fetch
    });

    const meta = await client.getModelPresetMeta();

    expect(meta.modelCount).toBe(12);
    expect(meta.providers).toHaveLength(1);
    expect(fetch).toHaveBeenCalledWith(
      'https://plugin.example.com/api/models/presets/meta',
      expect.objectContaining({ method: 'GET' })
    );
  });

  it('installs model preset files via multipart form data', async () => {
    const fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          data: {
            updatedProviders: ['OpenAI'],
            meta: {
              updatedAt: '2026-12-29T12:00:00.000Z',
              modelCount: 12,
              providerCount: 1,
              providers: []
            }
          }
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );
    const client = new FastGPTPluginClient({
      baseUrl: 'https://plugin.example.com',
      token: 'secret',
      fetch: fetch as unknown as typeof globalThis.fetch
    });

    const res = await client.installModelPresets(
      [{ file: new Blob(['zip-bytes']), filename: 'model-provider-openai.pkg' }],
      { source: 'marketplace' }
    );

    expect(res.updatedProviders).toEqual(['OpenAI']);
    const [url, init] = fetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://plugin.example.com/api/models/presets/install');
    expect(init.method).toBe('POST');
    expect(init.body).toBeInstanceOf(FormData);
    const form = init.body as FormData;
    expect(form.get('source')).toBe('marketplace');
    expect(form.getAll('files')).toHaveLength(1);
  });
});
