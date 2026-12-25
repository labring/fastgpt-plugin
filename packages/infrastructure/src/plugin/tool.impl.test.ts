import { beforeEach, describe, expect, it, vi } from 'vitest';

import { PluginTypeEnum } from '@domain/entities/plugin-base.entity';
import type { ToolType } from '@domain/entities/tool.entity';
import type { PluginRepoPort } from '@domain/ports/plugin/plugin-repo.port';
import type { PluginRuntimeManagerPort } from '@domain/ports/plugin/plugin-runtime-manager.port';
import { createError } from '@domain/value-objects/error.vo';
import { failureResult, successResult } from '@domain/value-objects/result.vo';
import { ErrorCode } from '@infrastructure/errors/error.registry';

import { ToolManager, type ToolManagerDeps } from './tool.impl';

const listVersions = vi.fn();
const getPluginByUserPluginId = vi.fn();
const invoke = vi.fn();

const makeTool = (version: string): ToolType => ({
  pluginId: 'getTime',
  version,
  etag: `etag-${version}`,
  type: PluginTypeEnum.tool,
  name: {
    en: 'Get Time',
    'zh-CN': '获取时间'
  },
  icon: 'https://example.com/icon.svg',
  description: {
    en: 'Get current time',
    'zh-CN': '获取当前时间'
  },
});

function createToolManager(deps?: Partial<ToolManagerDeps>): ToolManager {
  (ToolManager as unknown as { instance?: ToolManager }).instance = undefined;
  return ToolManager.getInstance({
    pluginRepo: {
      listVersions,
      getPluginByUserPluginId
    } as unknown as PluginRepoPort,
    pluginRuntimeManager: {
      invoke
    } as unknown as PluginRuntimeManagerPort,
    fastgptBaseUrl: 'https://fastgpt.example.com',
    ...deps
  } satisfies ToolManagerDeps);
}

describe('ToolManager.detail', () => {
  beforeEach(() => {
    listVersions.mockReset();
    getPluginByUserPluginId.mockReset();
    invoke.mockReset();
  });

  it('returns the original missing-version error when fallbackLatestVersion is disabled', async () => {
    const toolManager = createToolManager();
    listVersions.mockResolvedValue(successResult([{ version: '1.0.0' }, { version: '2.0.0' }]));
    getPluginByUserPluginId.mockResolvedValue(
      failureResult({
        en: 'Plugin not found',
        'zh-CN': '插件未找到'
      })
    );

    const [result, err] = await toolManager.detail({
      pluginId: 'getTime',
      source: 'system',
      version: '9.9.9'
    });

    expect(result).toBeNull();
    expect(err?.reason.en).toBe('Failed to get tool detail');
    expect(getPluginByUserPluginId).toHaveBeenCalledTimes(1);
    expect(getPluginByUserPluginId).toHaveBeenCalledWith({
      pluginId: 'getTime',
      source: 'system',
      version: '9.9.9'
    });
  });

  it('propagates pluginRuntimePluginNotFound while preserving outer tool detail reason', async () => {
    const toolManager = createToolManager();
    const missingErr = createError(ErrorCode.pluginRuntimePluginNotFound);
    listVersions.mockResolvedValue(successResult([]));
    getPluginByUserPluginId.mockResolvedValue(failureResult(missingErr));

    const [result, err] = await toolManager.detail({
      pluginId: 'missingTool',
      source: 'system'
    });

    expect(result).toBeNull();
    expect(err?.code).toBe(ErrorCode.pluginRuntimePluginNotFound);
    expect(err?.reason).toEqual({
      en: 'Failed to get tool detail',
      'zh-CN': '获取工具详情失败'
    });
    expect(err?.error.cause).toBe(missingErr);
  });

  it('keeps unexpected tool detail lookup errors non-4xx', async () => {
    const toolManager = createToolManager();
    listVersions.mockResolvedValue(successResult([]));
    getPluginByUserPluginId.mockResolvedValue(failureResult(new Error('mongo timeout')));

    const [result, err] = await toolManager.detail({
      pluginId: 'getTime',
      source: 'system'
    });

    expect(result).toBeNull();
    expect(err?.code).toBeUndefined();
    expect(err?.reason.en).toBe('Failed to get tool detail');
  });

  it('falls back to latest version when requested version is missing and fallbackLatestVersion is enabled', async () => {
    const toolManager = createToolManager();
    listVersions.mockResolvedValue(
      successResult([{ version: '1.0.0' }, { version: '1.10.0' }, { version: '1.2.0' }])
    );
    getPluginByUserPluginId
      .mockResolvedValueOnce(
        failureResult({
          en: 'Plugin not found',
          'zh-CN': '插件未找到'
        })
      )
      .mockResolvedValueOnce(successResult(makeTool('1.10.0')));

    const [result, err] = await toolManager.detail({
      pluginId: 'getTime',
      source: 'system',
      version: '9.9.9',
      fallbackLatestVersion: true
    });

    expect(err).toBeNull();
    expect(result?.version).toBe('1.10.0');
    expect(result?.source).toBe('system');
    expect(result?.isLatestVersion).toBe(true);
    expect(getPluginByUserPluginId).toHaveBeenNthCalledWith(1, {
      pluginId: 'getTime',
      source: 'system',
      version: '9.9.9'
    });
    expect(getPluginByUserPluginId).toHaveBeenNthCalledWith(2, {
      pluginId: 'getTime',
      source: 'system',
      version: '1.10.0'
    });
  });

  it('retains legacy toolDescription and uses it to infer parameter selection', async () => {
    const toolManager = createToolManager();
    listVersions.mockResolvedValue(successResult([{ version: '1.0.0' }]));
    const localizedToolDescription = {
      en: 'Search public documentation',
      'zh-CN': '搜索公开文档'
    };
    getPluginByUserPluginId.mockResolvedValue(
      successResult({
        ...makeTool('1.0.0'),
        toolDescription: localizedToolDescription,
        description: { en: 'canonical', 'zh-CN': '唯一描述' },
        inputSchema: {
          type: 'object',
          properties: {
            withToolDescription: {
              type: 'string',
              toolDescription: 'Existing model-facing description'
            },
            localizedToolDescription: {
              type: 'string',
              toolDescription: localizedToolDescription,
              description: 'Canonical field description'
            },
            manualByDefault: {
              type: 'string',
              description: {
                en: 'Fallback manual description',
                'zh-CN': '手动参数说明'
              }
            },
            explicitFalse: {
              type: 'string',
              toolDescription: 'Legacy metadata must not override this flag',
              isToolParam: false
            },
            explicitTrue: {
              type: 'string',
              description: { en: 'Explicit true' },
              isToolParam: true
            }
          },
          allOf: [
            {
              properties: {
                nested: { type: 'string', toolDescription: 'Nested legacy metadata' }
              }
            }
          ],
          items: [{ type: 'string', toolDescription: 'Array legacy metadata' }]
        },
        outputSchema: {
          type: 'object',
          properties: {
            result: { type: 'string', toolDescription: 'Output legacy metadata' }
          }
        },
        secretSchema: {
          type: 'object',
          properties: {
            token: { type: 'string', toolDescription: 'Secret legacy metadata' }
          }
        },
        children: [
          {
            id: 'child',
            name: { en: 'Child', 'zh-CN': '子工具' },
            description: { en: 'Child tool', 'zh-CN': '子工具' },
            icon: 'https://example.com/child.svg',
            toolDescription: localizedToolDescription,
            inputSchema: {
              type: 'object',
              properties: {
                childParam: {
                  type: 'string',
                  toolDescription: localizedToolDescription,
                  description: { en: 'Child canonical description' }
                }
              }
            },
            outputSchema: {
              type: 'object',
              properties: {
                childResult: { type: 'string', toolDescription: 'Child output legacy metadata' }
              }
            }
          }
        ]
      } as unknown as ToolType)
    );

    const [result, err] = await toolManager.detail({
      pluginId: 'getTime',
      source: 'system',
      version: '1.0.0'
    });

    const inputSchema = result?.inputSchema as {
      properties: Record<string, Record<string, unknown>>;
      allOf: Array<{ properties: Record<string, Record<string, unknown>> }>;
      items: Array<Record<string, unknown>>;
    };
    const childInputSchema = result?.children?.[0]?.inputSchema as {
      properties: Record<string, Record<string, unknown>>;
    };

    expect(err).toBeNull();
    expect(result?.description).toEqual({ en: 'canonical', 'zh-CN': '唯一描述' });
    expect(result).toMatchObject({ toolDescription: localizedToolDescription });
    expect(result?.children?.[0]).toMatchObject({ toolDescription: localizedToolDescription });
    expect(inputSchema.properties.withToolDescription.toolDescription).toBe(
      'Existing model-facing description'
    );
    expect(inputSchema.properties.withToolDescription.isToolParam).toBe(true);
    expect(inputSchema.properties.localizedToolDescription).toMatchObject({
      description: 'Canonical field description',
      isToolParam: true,
      toolDescription: localizedToolDescription
    });
    expect(inputSchema.properties.manualByDefault).toMatchObject({ isToolParam: false });
    expect(inputSchema.properties.explicitFalse.isToolParam).toBe(false);
    expect(inputSchema.properties.explicitTrue.isToolParam).toBe(true);
    expect(inputSchema.allOf[0].properties.nested.toolDescription).toBe('Nested legacy metadata');
    expect(inputSchema.items[0].toolDescription).toBe('Array legacy metadata');
    expect(result?.outputSchema).toEqual({
      type: 'object',
      properties: { result: { type: 'string', toolDescription: 'Output legacy metadata' } }
    });
    expect(result?.secretSchema).toEqual({
      type: 'object',
      properties: { token: { type: 'string', toolDescription: 'Secret legacy metadata' } }
    });
    expect(childInputSchema.properties.childParam).toMatchObject({
      description: { en: 'Child canonical description' },
      isToolParam: true,
      toolDescription: localizedToolDescription
    });
    expect(result?.children?.[0]?.outputSchema).toEqual({
      type: 'object',
      properties: { childResult: { type: 'string', toolDescription: 'Child output legacy metadata' } }
    });
  });
});

describe('ToolManager.run', () => {
  beforeEach(() => {
    listVersions.mockReset();
    getPluginByUserPluginId.mockReset();
    invoke.mockReset();
  });

  it('provides a lazy host-only issuer bound to each invocation, not to plugin source', async () => {
    const issue = vi.fn(() => 'scoped-token');
    const manager = createToolManager({ internalInvokeTokenService: { issue }, internalInvokeGatewayUrl: 'https://plugin.internal/internal/plugin-invoke/v1' });
    getPluginByUserPluginId.mockResolvedValue(successResult(makeTool('1.0.0')));
    invoke.mockResolvedValue(successResult(null));
    const input = {
      pluginId: 'getTime', input: {},
      systemVar: { app: { id: 'app', name: 'App' }, chat: { chatId: 'chat' }, time: '', invokeToken: 'upstream' }
    };
    await manager.run(input);
    await manager.run(input);
    expect(issue).not.toHaveBeenCalled();
    const first = invoke.mock.calls[0][0].options;
    const second = invoke.mock.calls[1][0].options;
    expect(first.invocationId).not.toBe(second.invocationId);
    expect(first.internalInvoke.issueToken('project-tenant')).toBe('scoped-token');
    expect(issue).toHaveBeenCalledWith({ tenantId: 'project-tenant', pluginId: 'getTime', invocationId: first.invocationId, invokeToken: 'upstream' });
    expect(first.invoke).toBeDefined();
    expect(first).not.toHaveProperty('invokeToken');
    expect(JSON.stringify(invoke.mock.calls[0][0].payload)).not.toContain('scoped-token');
  });

  it('does not add reverse-invoke context when the gateway is disabled', async () => {
    const manager = createToolManager();
    getPluginByUserPluginId.mockResolvedValue(successResult(makeTool('1.0.0')));
    invoke.mockResolvedValue(successResult(null));
    await manager.run({ pluginId: 'getTime', input: {}, systemVar: { app: { id: '', name: '' }, chat: { chatId: '' }, time: '', invokeToken: '' } });
    expect(invoke.mock.calls[0][0].options.internalInvoke).toBeUndefined();
    expect(invoke.mock.calls[0][0].options.invoke).toBeDefined();
  });

  it('returns plugin invoke errors with code and diagnostic context', async () => {
    const toolManager = createToolManager();
    const timeoutError = createError(ErrorCode.pluginInvokeTimeout, {
      reason: {
        en: 'Plugin invocation timed out after 30000ms while handling event "run"',
        'zh-CN': '插件调用超时（30000ms），事件：run'
      },
      data: {
        method: 'run',
        timeoutMs: 30000
      },
      cause: Object.assign(new Error('Request timeout'), {
        code: 'REQUEST_TIMEOUT',
        method: 'run',
        timeoutMs: 30000
      })
    });
    getPluginByUserPluginId.mockResolvedValue(successResult(makeTool('1.10.0')));
    invoke.mockResolvedValue(failureResult(timeoutError));

    const [, err] = await toolManager.run({
      pluginId: 'getTime',
      source: 'system',
      version: '1.10.0',
      childId: 'now',
      input: {
        timezone: 'Asia/Shanghai'
      },
      secrets: {
        apiKey: 'should-not-be-copied'
      },
      systemVar: {
        app: {
          id: 'app-1',
          name: 'Demo'
        },
        chat: {
          chatId: 'chat-1',
          uid: 'user-1'
        },
        invokeToken: 'secret-token',
        time: '2026-06-05T00:00:00.000Z'
      }
    });

    expect(err).toMatchObject({
      code: ErrorCode.pluginInvokeTimeout,
      data: {
        method: 'run',
        timeoutMs: 30000,
        pluginId: 'getTime',
        source: 'system',
        version: '1.10.0',
        childId: 'now',
        input: {
          timezone: 'Asia/Shanghai'
        }
      }
    });
    expect(err?.data).not.toHaveProperty('secrets');
    expect(err?.data).not.toHaveProperty('systemVar');
    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        uniqueId: {
          etag: 'etag-1.10.0',
          pluginId: 'getTime',
          version: '1.10.0'
        },
        eventName: 'run',
        payload: expect.objectContaining({
          input: {
            timezone: 'Asia/Shanghai'
          },
          childId: 'now'
        })
      })
    );
  });

  it('returns plugin lookup errors with code and diagnostic context', async () => {
    const toolManager = createToolManager();
    getPluginByUserPluginId.mockResolvedValue(
      failureResult(createError(ErrorCode.pluginRuntimePluginNotFound))
    );

    const [, err] = await toolManager.run({
      pluginId: '',
      source: '',
      childId: 'now',
      input: {},
      systemVar: {
        app: {
          id: '',
          name: ''
        },
        chat: {
          chatId: '',
          uid: ''
        },
        invokeToken: '',
        time: ''
      }
    });

    expect(err).toMatchObject({
      code: ErrorCode.pluginRuntimePluginNotFound,
      message: 'Failed to get plugin by plugin id',
      data: {
        pluginId: '',
        source: '',
        childId: 'now',
        input: {}
      }
    });
    expect(err?.data).not.toHaveProperty('secrets');
    expect(err?.data).not.toHaveProperty('systemVar');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('preserves non-4xx error severity when plugin lookup fails unexpectedly', async () => {
    const toolManager = createToolManager();
    getPluginByUserPluginId.mockResolvedValue(
      failureResult(
        { en: 'Failed to get debug plugin metadata', 'zh-CN': '获取调试插件元数据失败' },
        new Error('ECONNREFUSED')
      )
    );

    const [, err] = await toolManager.run({
      pluginId: 'getTime',
      source: 'debug:user:u1',
      input: {},
      systemVar: {
        app: { id: 'app', name: 'App' },
        chat: { chatId: 'chat', uid: 'user' },
        invokeToken: 'token',
        time: '2026-01-01T00:00:00Z'
      }
    });

    expect(err?.code).toBe(ErrorCode.operationFailed);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('forwards source and teamId in invoke options with team:{id} fallback', async () => {
    const toolManager = createToolManager();
    getPluginByUserPluginId.mockResolvedValue(successResult(makeTool('1.10.0')));
    invoke.mockResolvedValue(successResult({}));

    await toolManager.run({
      pluginId: 'getTime',
      source: 'team:team-fallback',
      version: '1.10.0',
      input: {},
      systemVar: {
        app: { id: 'app-1', name: 'Demo' },
        chat: { chatId: 'chat-1' },
        invokeToken: 'secret-token',
        time: '2026-06-05T00:00:00.000Z'
      }
    });

    expect(invoke).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        options: expect.objectContaining({
          source: 'team:team-fallback',
          teamId: 'team-fallback'
        }),
        payload: expect.objectContaining({
          systemVar: expect.objectContaining({
            invokeToken: 'secret-token'
          })
        })
      })
    );

    await toolManager.run({
      pluginId: 'getTime',
      source: 'custom-org',
      version: '1.10.0',
      input: {},
      systemVar: {
        app: { id: 'app-1', name: 'Demo' },
        chat: { chatId: 'chat-1' },
        invokeToken: 'secret-token',
        teamId: 'team-explicit',
        time: '2026-06-05T00:00:00.000Z'
      }
    });

    expect(invoke).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        options: expect.objectContaining({
          source: 'custom-org',
          teamId: 'team-explicit'
        })
      })
    );
  });
});
