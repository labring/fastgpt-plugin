import { Readable } from 'node:stream';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PluginType } from '@domain/entities/plugin.entity';
import type {
  ModerationDetailType,
  ModerationManagerPort
} from '@domain/ports/plugin/moderation.port';
import { createError, registerErrors } from '@domain/value-objects/error.vo';
import type { FileObject } from '@domain/value-objects/file/file-object.vo';
import type { PkgContentFileObjects } from '@domain/value-objects/file/pkg-file.vo';
import type { I18nStringType } from '@domain/value-objects/i18n-string.vo';
import type { ModerationResultType } from '@domain/value-objects/moderation.vo';
import type { PluginUniqueIdType } from '@domain/value-objects/plugin.vo';
import { failureResult, successResult } from '@domain/value-objects/result.vo';
import { logUsecaseNestedError } from '@usecase/log-error';
import type { UsecaseLogger } from '@usecase/logger.port';

import { makeModelListUC } from './model/model-list.uc';
import { makeProviderListUC } from './model/providers.uc';
import { makeModerationCheckUC } from './moderation/moderation-check.uc';
import { makeModerationDetailUC } from './moderation/moderation-detail.uc';
import { makePluginConfigGetUC } from './plugin/plugin-config-get.uc';
import { makeResetPluginConfigUC } from './plugin/plugin-config-reset.uc';
import { makeSetPluginConfigUC } from './plugin/plugin-config-set.uc';
import { makePluginConfirmUC } from './plugin/plugin-confirm.uc';
import { makePluginDeleteUC } from './plugin/plugin-delete.uc';
import { makePluginInstallUC, type PluginInstallUCDeps } from './plugin/plugin-install.uc';
import { makePluginListUC } from './plugin/plugin-list.uc';
import { makePluginPruneDisabledUC } from './plugin/plugin-prune-disabled.uc';
import { makePluginRegisterActiveUC } from './plugin/plugin-register-active.uc';
import {
  disableAndUnregisterReplacedPlugins,
  listReplacedActivePlugins
} from './plugin/plugin-replace-active';
import { makePluginTagListUC } from './plugin/plugin-tag-list.uc';
import { makePluginUploadUC, type PluginUploadUCDeps } from './plugin/plugin-upload.uc';
import { makePluginVersionsUC } from './plugin/plugin-versions.uc';
import { makeRuntimeMetricsUC } from './runtime/runtime-metrics.uc';
import { makeToolDetailUC } from './tool/tool-detail.uc';
import { makeToolListUC } from './tool/tool-list.uc';
import { makeToolRunUC } from './tool/tool-run.uc';

const TEST_NOT_FOUND_ERROR_CODE = 'test.usecase.not_found';

registerErrors([
  {
    code: TEST_NOT_FOUND_ERROR_CODE,
    message: 'Not found in test',
    reason: { en: 'Not found in test', 'zh-CN': '测试未找到' },
    httpStatus: 404,
    severity: 'expected'
  }
]);

const uniqueId: PluginUniqueIdType = {
  pluginId: 'plugin-a',
  version: '1.0.0',
  etag: 'etag-a'
};

const reason = (en: string): I18nStringType => ({
  en,
  'zh-CN': en
});

const logger = (): UsecaseLogger => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn()
});

const stream = () => Readable.from(['pkg']);

const failingStream = () =>
  new Readable({
    read() {
      this.destroy(new Error('stream read failed'));
    }
  });

const fileObject = (fileKey: string, etag = `${fileKey}-etag`) =>
  ({
    metaData: {
      fileKey,
      fileName: `${fileKey}.pkg`,
      contentType: 'application/zip',
      size: 3,
      etag,
      createTime: new Date('2026-01-01T00:00:00Z')
    }
  }) as FileObject;

const files = () =>
  ({
    index: fileObject('index', 'index-etag'),
    manifest: fileObject('manifest', 'manifest-etag')
  }) as PkgContentFileObjects;

const plugin = (overrides: Partial<PluginType> = {}) =>
  ({
    pluginId: uniqueId.pluginId,
    version: uniqueId.version,
    etag: uniqueId.etag,
    type: 'tool',
    name: { en: 'Plugin A', 'zh-CN': 'Plugin A' },
    icon: 'https://example.com/icon.svg',
    description: { en: 'Plugin A', 'zh-CN': 'Plugin A' },
    ...overrides
  }) as PluginType;

const nonRunnablePlugin = (overrides: Record<string, unknown> = {}) =>
  plugin({
    type: 'workflow',
    ...overrides
  } as unknown as Partial<PluginType>);

const pluginPkgInfo = (info: PluginType = plugin()) => ({
  files: files(),
  info
});

const basePluginRepo = (overrides: Record<string, unknown> = {}) => ({
  getPendingPluginIds: vi.fn(),
  createPlugin: vi.fn(),
  confirmPlugin: vi.fn(),
  rollbackPluginActivation: vi.fn().mockResolvedValue(successResult({})),
  deletePendingPlugin: vi.fn().mockResolvedValue(successResult({})),
  deletePluginInstallation: vi.fn(),
  getPluginById: vi.fn(),
  getPluginsByPluginId: vi.fn(),
  getPluginByUserPluginId: vi.fn(),
  listVersions: vi.fn(),
  list: vi.fn(),
  listToolSummaries: vi.fn(),
  listActive: vi.fn(),
  disablePlugins: vi.fn(),
  disableUnreferencedPlugins: vi.fn(),
  pruneDisabled: vi.fn(),
  listTags: vi.fn(),
  getPluginFileAccessURL: vi.fn(),
  ...overrides
});

const baseRuntimeManager = (overrides: Record<string, unknown> = {}) => ({
  register: vi.fn(),
  unregister: vi.fn(),
  getConfig: vi.fn(),
  updateConfig: vi.fn(),
  resetConfig: vi.fn(),
  status: vi.fn(),
  globalStatus: vi.fn(),
  shutdown: vi.fn(),
  invoke: vi.fn(),
  ...overrides
});

const baseModelManager = (overrides: Record<string, unknown> = {}) => ({
  models: vi.fn(),
  providers: vi.fn(),
  ...overrides
});

const baseToolManager = (overrides: Record<string, unknown> = {}) => ({
  list: vi.fn(),
  detail: vi.fn(),
  run: vi.fn(),
  ...overrides
});

const baseModerationManager = (overrides: Record<string, unknown> = {}): ModerationManagerPort => ({
  detail: vi.fn(),
  check: vi.fn(),
  ...overrides
});

describe('simple usecases', () => {
  it('delegates read and write operations to the injected ports', async () => {
    const result = successResult({ ok: true });
    const usecaseLogger = logger();
    const pluginRepo = basePluginRepo({
      list: vi.fn().mockResolvedValue(result),
      listVersions: vi.fn().mockResolvedValue(result),
      listTags: vi.fn().mockResolvedValue(result),
      pruneDisabled: vi.fn().mockResolvedValue(result)
    });
    const runtimeManager = baseRuntimeManager({
      globalStatus: vi.fn().mockResolvedValue(result),
      getConfig: vi.fn().mockResolvedValue(result),
      updateConfig: vi.fn().mockResolvedValue(result),
      resetConfig: vi.fn().mockResolvedValue(result)
    });
    const modelManager = {
      models: vi.fn().mockResolvedValue(result),
      providers: vi.fn().mockResolvedValue(result)
    };
    const toolManager = baseToolManager({
      list: vi.fn().mockResolvedValue(result),
      detail: vi.fn().mockResolvedValue(result),
      run: vi.fn().mockResolvedValue(result)
    });
    const moderationDetailResult = successResult({} as ModerationDetailType);
    const moderationManager = baseModerationManager({
      detail: vi.fn().mockResolvedValue(moderationDetailResult)
    });

    await expect(
      makeRuntimeMetricsUC({ pluginRuntimeManager: runtimeManager, logger: usecaseLogger })({})
    ).resolves.toEqual(result);
    await expect(
      makePluginConfigGetUC({ pluginRuntimeManager: runtimeManager, logger: usecaseLogger })({
        pluginId: 'plugin-a'
      })
    ).resolves.toEqual(result);
    await expect(
      makeSetPluginConfigUC({ pluginRuntimeManager: runtimeManager, logger: usecaseLogger })({
        pluginId: 'plugin-a',
        config: { mode: 'local' }
      })
    ).resolves.toEqual(result);
    await expect(
      makeResetPluginConfigUC({ pluginRuntimeManager: runtimeManager, logger: usecaseLogger })({
        pluginId: 'plugin-a'
      })
    ).resolves.toEqual(result);
    await expect(
      makePluginListUC({ pluginRepo, logger: usecaseLogger })({ tags: ['tools'] })
    ).resolves.toEqual(result);
    await expect(
      makePluginVersionsUC({ pluginRepo, logger: usecaseLogger })({
        pluginId: 'plugin-a',
        source: 'system'
      })
    ).resolves.toEqual(result);
    await expect(makePluginTagListUC({ pluginRepo, logger: usecaseLogger })({})).resolves.toEqual(
      result
    );
    await expect(
      makePluginPruneDisabledUC({ pluginRepo, logger: usecaseLogger })()
    ).resolves.toEqual(result);
    await expect(makeModelListUC({ modelManager, logger: usecaseLogger })({})).resolves.toEqual(
      result
    );
    await expect(makeProviderListUC({ modelManager, logger: usecaseLogger })({})).resolves.toEqual(
      result
    );
    await expect(
      makeToolListUC({ toolManager, logger: usecaseLogger })({ tags: ['tools'] })
    ).resolves.toEqual(result);
    await expect(
      makeToolDetailUC({ toolManager, logger: usecaseLogger })({
        pluginId: 'plugin-a',
        source: 'system'
      })
    ).resolves.toEqual(result);
    await expect(
      makeToolRunUC({ toolManager, logger: usecaseLogger })({
        pluginId: 'plugin-a',
        childId: 'child-1',
        input: {},
        systemVar: {
          app: { id: 'app', name: 'app' },
          chat: { chatId: 'chat' },
          invokeToken: 'invoke-token',
          time: '2026-01-01T00:00:00Z'
        }
      })
    ).resolves.toEqual(result);
    await expect(
      makeModerationDetailUC({ moderationManager, logger: usecaseLogger })({
        pluginId: 'plugin-a',
        source: 'system'
      })
    ).resolves.toEqual(moderationDetailResult);

    expect(runtimeManager.getConfig).toHaveBeenCalledWith('plugin-a');
    expect(runtimeManager.updateConfig).toHaveBeenCalledWith('plugin-a', { mode: 'local' });
    expect(runtimeManager.resetConfig).toHaveBeenCalledWith('plugin-a');
    expect(pluginRepo.listVersions).toHaveBeenCalledWith({
      pluginId: 'plugin-a',
      source: 'system'
    });
    expect(usecaseLogger.debug).toHaveBeenCalled();
  });

  it('records usecase error logs before returning port failures', async () => {
    const result = failureResult(reason('list failed'));
    const usecaseLogger = logger();
    const toolManager = baseToolManager({
      list: vi.fn().mockResolvedValue(result)
    });

    await expect(
      makeToolListUC({ toolManager, logger: usecaseLogger })({ tags: ['tools'] })
    ).resolves.toEqual(result);

    expect(usecaseLogger.error).toHaveBeenCalledWith(
      'Tool List Error',
      expect.objectContaining({
        input: { tags: ['tools'] },
        reason: result[1]?.reason,
        message: 'list failed',
        error: expect.objectContaining({
          name: 'Error',
          message: 'list failed'
        })
      })
    );
  });

  it.each([
    {
      name: 'runtime metrics',
      message: 'Runtime Metrics Error',
      expectedErrorContext: {},
      run: (result: ReturnType<typeof failureResult>, usecaseLogger: UsecaseLogger) =>
        makeRuntimeMetricsUC({
          pluginRuntimeManager: baseRuntimeManager({
            globalStatus: vi.fn().mockResolvedValue(result)
          }),
          logger: usecaseLogger
        })({})
    },
    {
      name: 'plugin config get',
      message: 'Plugin Config Get Error',
      expectedErrorContext: { pluginId: 'plugin-a' },
      run: (result: ReturnType<typeof failureResult>, usecaseLogger: UsecaseLogger) =>
        makePluginConfigGetUC({
          pluginRuntimeManager: baseRuntimeManager({
            getConfig: vi.fn().mockResolvedValue(result)
          }),
          logger: usecaseLogger
        })({ pluginId: 'plugin-a' })
    },
    {
      name: 'plugin config set',
      message: 'Plugin Config Set Error',
      expectedErrorContext: { input: { pluginId: 'plugin-a', config: { mode: 'local' } } },
      run: (result: ReturnType<typeof failureResult>, usecaseLogger: UsecaseLogger) =>
        makeSetPluginConfigUC({
          pluginRuntimeManager: baseRuntimeManager({
            updateConfig: vi.fn().mockResolvedValue(result)
          }),
          logger: usecaseLogger
        })({ pluginId: 'plugin-a', config: { mode: 'local' } })
    },
    {
      name: 'plugin config reset',
      message: 'Plugin Config Reset Error',
      expectedErrorContext: { pluginId: 'plugin-a' },
      run: (result: ReturnType<typeof failureResult>, usecaseLogger: UsecaseLogger) =>
        makeResetPluginConfigUC({
          pluginRuntimeManager: baseRuntimeManager({
            resetConfig: vi.fn().mockResolvedValue(result)
          }),
          logger: usecaseLogger
        })({ pluginId: 'plugin-a' })
    },
    {
      name: 'plugin list',
      message: 'Plugin List Error',
      expectedErrorContext: { input: { tags: ['tools'] } },
      run: (result: ReturnType<typeof failureResult>, usecaseLogger: UsecaseLogger) =>
        makePluginListUC({
          pluginRepo: basePluginRepo({
            list: vi.fn().mockResolvedValue(result)
          }),
          logger: usecaseLogger
        })({ tags: ['tools'] })
    },
    {
      name: 'plugin versions',
      message: 'Plugin Versions Error',
      expectedErrorContext: { input: { pluginId: 'plugin-a', source: 'system' } },
      run: (result: ReturnType<typeof failureResult>, usecaseLogger: UsecaseLogger) =>
        makePluginVersionsUC({
          pluginRepo: basePluginRepo({
            listVersions: vi.fn().mockResolvedValue(result)
          }),
          logger: usecaseLogger
        })({ pluginId: 'plugin-a', source: 'system' })
    },
    {
      name: 'plugin tag list',
      message: 'Plugin Tag List Error',
      expectedErrorContext: {},
      run: (result: ReturnType<typeof failureResult>, usecaseLogger: UsecaseLogger) =>
        makePluginTagListUC({
          pluginRepo: basePluginRepo({
            listTags: vi.fn().mockResolvedValue(result)
          }),
          logger: usecaseLogger
        })({})
    },
    {
      name: 'plugin prune disabled',
      message: 'Plugin Prune Disabled Error',
      expectedErrorContext: {},
      run: (result: ReturnType<typeof failureResult>, usecaseLogger: UsecaseLogger) =>
        makePluginPruneDisabledUC({
          pluginRepo: basePluginRepo({
            pruneDisabled: vi.fn().mockResolvedValue(result)
          }),
          logger: usecaseLogger
        })()
    },
    {
      name: 'model list',
      message: 'Model List Error',
      expectedErrorContext: {},
      run: (result: ReturnType<typeof failureResult>, usecaseLogger: UsecaseLogger) =>
        makeModelListUC({
          modelManager: baseModelManager({
            models: vi.fn().mockResolvedValue(result)
          }),
          logger: usecaseLogger
        })({})
    },
    {
      name: 'provider list',
      message: 'Provider List Error',
      expectedErrorContext: { input: {} },
      run: (result: ReturnType<typeof failureResult>, usecaseLogger: UsecaseLogger) =>
        makeProviderListUC({
          modelManager: baseModelManager({
            providers: vi.fn().mockResolvedValue(result)
          }),
          logger: usecaseLogger
        })({})
    },
    {
      name: 'tool detail',
      message: 'Tool Detail Error',
      expectedErrorContext: { input: { pluginId: 'plugin-a', source: 'system' } },
      run: (result: ReturnType<typeof failureResult>, usecaseLogger: UsecaseLogger) =>
        makeToolDetailUC({
          toolManager: baseToolManager({
            detail: vi.fn().mockResolvedValue(result)
          }),
          logger: usecaseLogger
        })({ pluginId: 'plugin-a', source: 'system' })
    },
    {
      name: 'tool run',
      message: 'Tool Run Error',
      expectedErrorContext: {
        input: {
          pluginId: 'plugin-a',
          source: 'system',
          input: {},
          hasSecrets: false,
          systemVar: {
            app: { id: 'app', name: 'app' },
            chat: { chatId: 'chat' },
            time: '2026-01-01T00:00:00Z'
          }
        }
      },
      run: (result: ReturnType<typeof failureResult>, usecaseLogger: UsecaseLogger) =>
        makeToolRunUC({
          toolManager: baseToolManager({
            run: vi.fn().mockResolvedValue(result)
          }),
          logger: usecaseLogger
        })({
          pluginId: 'plugin-a',
          input: {},
          systemVar: {
            app: { id: 'app', name: 'app' },
            chat: { chatId: 'chat' },
            invokeToken: 'invoke-token',
            time: '2026-01-01T00:00:00Z'
          }
        })
    },
    {
      name: 'moderation detail',
      message: 'Moderation Detail Error',
      expectedErrorContext: { input: { pluginId: 'plugin-a', source: 'system' } },
      run: (result: ReturnType<typeof failureResult>, usecaseLogger: UsecaseLogger) =>
        makeModerationDetailUC({
          moderationManager: baseModerationManager({
            detail: vi.fn().mockResolvedValue(result)
          }),
          logger: usecaseLogger
        })({ pluginId: 'plugin-a', source: 'system' })
    },
    {
      name: 'moderation check',
      message: 'Moderation Check Error',
      expectedErrorContext: {
        input: {
          pluginId: 'plugin-a',
          source: 'system',
          hasSecrets: false,
          systemVar: {
            app: { id: 'app', name: 'app' },
            chat: { chatId: 'chat' },
            time: '2026-01-01T00:00:00Z'
          }
        }
      },
      run: (result: ReturnType<typeof failureResult>, usecaseLogger: UsecaseLogger) =>
        makeModerationCheckUC({
          moderationManager: baseModerationManager({
            check: vi.fn().mockResolvedValue(result)
          }),
          logger: usecaseLogger
        })({
          pluginId: 'plugin-a',
          input: { content: 'secret content' },
          systemVar: {
            app: { id: 'app', name: 'app' },
            chat: { chatId: 'chat' },
            invokeToken: 'invoke-token',
            time: '2026-01-01T00:00:00Z'
          }
        })
    }
  ])(
    'records usecase error logs for $name failures',
    async ({ message, run, expectedErrorContext }) => {
    const result = failureResult(reason(`${message} failed`));
    const usecaseLogger = logger();

    await expect(run(result, usecaseLogger)).resolves.toEqual(result);

      expect(usecaseLogger.error).toHaveBeenCalledWith(
        message,
        expect.objectContaining({
          ...expectedErrorContext,
          reason: reason(`${message} failed`),
          message: `${message} failed`,
          error: expect.objectContaining({
            name: 'Error',
            message: `${message} failed`
          })
        })
      );
    }
  );

  it('records tool detail input and nested error cause details', async () => {
    const cause = new Error('database timeout while reading getTime');
    const result = failureResult(reason('Failed to get tool detail'), cause);
    const usecaseLogger = logger();

    await expect(
      makeToolDetailUC({
        toolManager: baseToolManager({
          detail: vi.fn().mockResolvedValue(result)
        }),
        logger: usecaseLogger
      })({
        pluginId: 'getTime',
        source: 'system',
        version: '9.9.9',
        fallbackLatestVersion: true
      })
    ).resolves.toEqual(result);

    expect(usecaseLogger.error).toHaveBeenCalledWith(
      'Tool Detail Error',
      expect.objectContaining({
        input: {
          pluginId: 'getTime',
          source: 'system',
          version: '9.9.9',
          fallbackLatestVersion: true
        },
        reason: reason('Failed to get tool detail'),
        error: expect.objectContaining({
          message: 'Failed to get tool detail',
          cause: expect.objectContaining({
            message: 'database timeout while reading getTime'
          })
        })
      })
    );
  });

  it('logs expected 404 plugin-not-found failures as warn instead of error', async () => {
    const missingErr = createError(TEST_NOT_FOUND_ERROR_CODE, {
      message: 'Failed to get tool detail',
      reason: { en: 'Failed to get tool detail', 'zh-CN': '获取工具详情失败' },
      cause: createError(TEST_NOT_FOUND_ERROR_CODE)
    });
    const result = failureResult(missingErr);
    const usecaseLogger = logger();

    await expect(
      makeToolDetailUC({
        toolManager: baseToolManager({
          detail: vi.fn().mockResolvedValue(result)
        }),
        logger: usecaseLogger
      })({
        pluginId: 'missingTool',
        source: 'system'
      })
    ).resolves.toEqual(result);

    expect(usecaseLogger.warn).toHaveBeenCalledWith(
      'Tool Detail Error',
      expect.objectContaining({
        code: TEST_NOT_FOUND_ERROR_CODE,
        input: {
          pluginId: 'missingTool',
          source: 'system'
        }
      })
    );
    expect(usecaseLogger.error).not.toHaveBeenCalled();
  });

  it('redacts sensitive input fields in Tool Run and Tool Run Aborted debug logs', async () => {
    const controller = new AbortController();
    controller.abort();
    const abortedResult = failureResult(reason('aborted'));
    const usecaseLogger = logger();

    await expect(
      makeToolRunUC({
        toolManager: baseToolManager({
          run: vi.fn().mockResolvedValue(abortedResult)
        }),
        logger: usecaseLogger
      })(
        {
          pluginId: 'databaseConnection',
          input: {
            host: 'db.example.com',
            password: 'secret-password',
            dbPassword: 'compound-secret-password'
          },
          systemVar: {
            app: { id: 'app', name: 'app' },
            chat: { chatId: 'chat', uid: 'user' },
            invokeToken: 'invoke-token',
            time: '2026-01-01T00:00:00Z'
          }
        },
        { signal: controller.signal }
      )
    ).resolves.toEqual(abortedResult);

    expect(usecaseLogger.debug).toHaveBeenCalledWith(
      'Tool Run',
      expect.objectContaining({
        input: expect.objectContaining({
          input: {
            host: 'db.example.com',
            password: '[redacted]',
            dbPassword: '[redacted]'
          }
        })
      })
    );
    expect(usecaseLogger.debug).toHaveBeenCalledWith(
      'Tool Run Aborted',
      expect.objectContaining({
        input: expect.objectContaining({
          input: {
            host: 'db.example.com',
            password: '[redacted]',
            dbPassword: '[redacted]'
          }
        })
      })
    );
  });

  it('records tool run error code and diagnostic context without secret fields', async () => {
    const result = failureResult({
      reason: reason('Plugin invocation timed out'),
      error: new Error('Plugin invocation timed out'),
      code: 'plugin.invoke.timeout',
      message: 'Plugin invocation timed out',
      data: {
        pluginId: 'plugin-a',
        version: '1.0.0',
        input: { timezone: 'Asia/Shanghai' }
      }
    });
    const usecaseLogger = logger();

    await expect(
      makeToolRunUC({
        toolManager: baseToolManager({
          run: vi.fn().mockResolvedValue(result)
        }),
        logger: usecaseLogger
      })({
        pluginId: 'plugin-a',
        version: '1.0.0',
        input: { timezone: 'Asia/Shanghai' },
        secrets: { apiKey: 'secret-key' },
        systemVar: {
          app: { id: 'app', name: 'app' },
          chat: { chatId: 'chat', uid: 'user' },
          invokeToken: 'invoke-token',
          time: '2026-01-01T00:00:00Z'
        }
      })
    ).resolves.toEqual(result);

    expect(usecaseLogger.error).toHaveBeenCalledWith(
      'Tool Run Error',
      expect.objectContaining({
        reason: result[1]?.reason,
        code: 'plugin.invoke.timeout',
        message: 'Plugin invocation timed out',
        data: {
          pluginId: 'plugin-a',
          version: '1.0.0',
          input: { timezone: 'Asia/Shanghai' }
        },
        error: expect.objectContaining({
          name: 'Error',
          message: 'Plugin invocation timed out'
        }),
        input: {
        pluginId: 'plugin-a',
        source: 'system',
        version: '1.0.0',
        input: { timezone: 'Asia/Shanghai' },
        hasSecrets: true,
        systemVar: {
          app: { id: 'app', name: 'app' },
          chat: { chatId: 'chat', uid: 'user' },
          time: '2026-01-01T00:00:00Z'
        }
      }
      })
    );
  });

  it('forwards abort signal and logs aborted tool runs at debug level', async () => {
    const controller = new AbortController();
    const abortResult = failureResult({
      reason: reason('Request aborted'),
      error: new Error('Request aborted'),
      code: 'plugin.invoke.failed',
      message: 'Request aborted'
    });
    const run = vi.fn().mockImplementation(async (_input, options?: { signal?: AbortSignal }) => {
      controller.abort();
      expect(options?.signal).toBe(controller.signal);
      return abortResult;
    });
    const usecaseLogger = logger();

    await expect(
      makeToolRunUC({
        toolManager: baseToolManager({ run }),
        logger: usecaseLogger
      })(
        {
          pluginId: 'plugin-a',
          input: {},
          systemVar: {
            app: { id: 'app', name: 'app' },
            chat: { chatId: 'chat' },
            invokeToken: 'invoke-token',
            time: '2026-01-01T00:00:00Z'
          }
        },
        { signal: controller.signal }
      )
    ).resolves.toEqual(abortResult);

    expect(run).toHaveBeenCalledTimes(1);
    expect(usecaseLogger.debug).toHaveBeenCalledWith(
      'Tool Run Aborted',
      expect.objectContaining({
        input: expect.objectContaining({ pluginId: 'plugin-a' })
      })
    );
    expect(usecaseLogger.error).not.toHaveBeenCalled();
  });

  it('logs moderation check verdicts without exposing raw content or secrets', async () => {
    const usecaseLogger = logger();
    const passResult: ModerationResultType = {
      verdict: 'pass',
      keywords: [],
      hits: [],
      provider: 'test-provider'
    };
    const blockResult: ModerationResultType = {
      verdict: 'block',
      keywords: ['bad'],
      hits: [{ label: 'abuse', providerLabel: 'abuse', keywords: ['bad'] }],
      provider: 'test-provider'
    };
    const errorVerdictResult: ModerationResultType = {
      verdict: 'error',
      keywords: [],
      hits: [],
      provider: 'test-provider',
      errorMessage: 'upstream unavailable'
    };
    const moderationManager = baseModerationManager({
      check: vi
        .fn()
        .mockResolvedValueOnce(successResult(passResult))
        .mockResolvedValueOnce(successResult(blockResult))
        .mockResolvedValueOnce(successResult(errorVerdictResult))
    });
    const run = makeModerationCheckUC({ moderationManager, logger: usecaseLogger });
    const systemVar = {
      app: { id: 'app', name: 'app' },
      chat: { chatId: 'chat' },
      invokeToken: 'invoke-token',
      time: '2026-01-01T00:00:00Z'
    };

    await expect(
      run({
        pluginId: 'mod-a',
        source: 'team-a',
        version: '1.0.0',
        input: { content: 'sensitive-pass-text', scene: 'chat', partial: true },
        secrets: { apiKey: 'secret-key' },
        systemVar
      })
    ).resolves.toEqual(successResult(passResult));
    expect(usecaseLogger.info).toHaveBeenCalledWith(
      'Moderation Check Result',
      expect.objectContaining({
        pluginId: 'mod-a',
        source: 'team-a',
        version: '1.0.0',
        partial: true,
        scene: 'chat',
        hasSecrets: true,
        verdict: 'pass'
      })
    );
    expect(JSON.stringify(vi.mocked(usecaseLogger.info).mock.calls)).not.toContain(
      'sensitive-pass-text'
    );

    await expect(
      run({
        pluginId: 'mod-a',
        input: { content: 'sensitive-block-text' },
        secrets: {},
        systemVar
      })
    ).resolves.toEqual(successResult(blockResult));
    await expect(
      run({
        pluginId: 'mod-a',
        input: { content: 'sensitive-error-text' },
        systemVar
      })
    ).resolves.toEqual(successResult(errorVerdictResult));
    expect(usecaseLogger.warn).toHaveBeenCalledTimes(2);
    expect(usecaseLogger.warn).toHaveBeenNthCalledWith(
      1,
      'Moderation Check Result',
      expect.objectContaining({ source: 'system', hasSecrets: false, verdict: 'block' })
    );
    expect(usecaseLogger.warn).toHaveBeenNthCalledWith(
      2,
      'Moderation Check Result',
      expect.objectContaining({ source: 'system', hasSecrets: false, verdict: 'error' })
    );
  });
});

describe('makePluginUploadUC', () => {
  const makeDeps = (overrides: Record<string, unknown> = {}) =>
    ({
      pluginPKGFileResolver: {
        forEachPluginZipPkg: vi.fn(),
        parsePluginPkg: vi.fn().mockResolvedValue(successResult(pluginPkgInfo()))
      },
      pluginRepo: basePluginRepo({
        getPendingPluginIds: vi.fn().mockResolvedValue(successResult([])),
        createPlugin: vi.fn().mockResolvedValue(successResult({}))
      }),
      logger: logger(),
      ...overrides
    }) as unknown as PluginUploadUCDeps;

  it('records stream read failures and continues uploading the rest of the batch', async () => {
    const deps = makeDeps();

    const [uploaded, err] = await makePluginUploadUC(deps)({
      files: [
        { file: failingStream(), fileName: 'bad.pkg' },
        { file: stream(), fileName: 'second.pkg' }
      ]
    });

    expect(err).toBeNull();
    expect(uploaded).toEqual({
      plugins: [plugin()],
      failed: [
        {
          fileName: 'bad.pkg',
          reason: {
            en: 'Failed to read file into memory',
            'zh-CN': '读取文件到内存失败'
          }
        }
      ]
    });
    expect(deps.pluginPKGFileResolver.parsePluginPkg).toHaveBeenCalledTimes(1);
    expect(deps.pluginPKGFileResolver.parsePluginPkg).toHaveBeenCalledWith(
      expect.objectContaining({
        metaData: expect.objectContaining({
          fileName: 'second.pkg',
          contentType: 'application/zip'
        })
      }),
      true
    );
  });

  it('requires at least one uploaded package', async () => {
    const deps = makeDeps();

    const [, err] = await makePluginUploadUC(deps)({ files: [] });

    expect(err?.reason.en).toBe('file is required');
    expect(deps.pluginPKGFileResolver.parsePluginPkg).not.toHaveBeenCalled();
  });

  it('records extraction failures and continues uploading the rest of the batch', async () => {
    const deps = makeDeps({
      pluginPKGFileResolver: {
        forEachPluginZipPkg: vi.fn().mockResolvedValue(failureResult(reason('extract failed'))),
        parsePluginPkg: vi.fn().mockResolvedValue(successResult(pluginPkgInfo()))
      }
    });

    const [uploaded, err] = await makePluginUploadUC(deps)({
      files: [
        { file: stream(), fileName: 'bundle.zip' },
        { file: stream(), fileName: 'second.pkg' }
      ]
    });

    expect(err).toBeNull();
    expect(uploaded).toEqual({
      plugins: [plugin()],
      failed: [
        {
          fileName: 'bundle.zip',
          reason: reason('extract failed')
        }
      ]
    });
    expect(deps.pluginPKGFileResolver.parsePluginPkg).toHaveBeenCalledWith(
      expect.objectContaining({
        metaData: expect.objectContaining({ fileName: 'second.pkg' })
      }),
      true
    );
  });

  it('records parsing failures and keeps uploading other packages', async () => {
    const deps = makeDeps({
      pluginPKGFileResolver: {
        forEachPluginZipPkg: vi.fn(),
        parsePluginPkg: vi
          .fn()
          .mockResolvedValueOnce(failureResult(reason('parse failed')))
          .mockResolvedValueOnce(successResult(pluginPkgInfo(plugin({ pluginId: 'good' }))))
      }
    });

    const [uploaded, err] = await makePluginUploadUC(deps)({
      files: [
        { file: stream(), fileName: 'bad.pkg' },
        { file: stream(), fileName: 'good.pkg' }
      ]
    });

    expect(err).toBeNull();
    expect(uploaded).toEqual({
      plugins: [plugin({ pluginId: 'good' })],
      failed: [
        {
          fileName: 'bad.pkg',
          reason: reason('parse failed')
        }
      ]
    });
  });

  it('records unsupported package failures without blocking supported packages or buffering them', async () => {
    const unsupportedRead = vi.fn(function (this: Readable) {
      this.push(null);
    });
    const unsupportedStream = new Readable({ read: unsupportedRead });
    const deps = makeDeps({
      pluginPKGFileResolver: {
        forEachPluginZipPkg: vi.fn(),
        parsePluginPkg: vi.fn().mockResolvedValue(successResult(pluginPkgInfo()))
      }
    });

    const [uploaded, err] = await makePluginUploadUC(deps)({
      files: [
        { file: unsupportedStream, fileName: 'plugin.txt' },
        { file: stream(), fileName: 'good.pkg' }
      ]
    });

    expect(err).toBeNull();
    expect(uploaded).toEqual({
      plugins: [plugin()],
      failed: [
        {
          fileName: 'plugin.txt',
          reason: {
            en: 'Only .pkg and .zip plugin packages are supported',
            'zh-CN': '仅支持 .pkg 和 .zip 插件包'
          }
        }
      ]
    });
    expect(unsupportedRead).not.toHaveBeenCalled();
    expect(unsupportedStream.destroyed).toBe(true);
    expect(deps.pluginPKGFileResolver.forEachPluginZipPkg).not.toHaveBeenCalled();
    expect(deps.pluginPKGFileResolver.parsePluginPkg).toHaveBeenCalledWith(
      expect.objectContaining({
        metaData: expect.objectContaining({ fileName: 'good.pkg' })
      }),
      true
    );
  });

  it('records create failures instead of failing the whole upload request', async () => {
    const deps = makeDeps({
      pluginRepo: basePluginRepo({
        getPendingPluginIds: vi.fn().mockResolvedValue(successResult([])),
        createPlugin: vi.fn().mockResolvedValue(failureResult(reason('create failed')))
      })
    });

    const [uploaded, err] = await makePluginUploadUC(deps)({
      files: [{ file: stream(), fileName: 'plugin.pkg' }]
    });

    expect(err).toBeNull();
    expect(uploaded).toEqual({
      plugins: [],
      failed: [
        {
          fileName: 'plugin.pkg',
          reason: reason('create failed')
        }
      ]
    });
  });

  it('returns failure and destroys input streams when existing pending plugins cannot be listed before create', async () => {
    const firstStream = stream();
    const secondStream = stream();
    const inputFiles = [
      { file: firstStream, fileName: 'first.pkg' },
      { file: secondStream, fileName: 'second.pkg' }
    ];
    const deps = makeDeps({
      pluginRepo: basePluginRepo({
        getPendingPluginIds: vi.fn().mockResolvedValue(failureResult(reason('pending failed'))),
        createPlugin: vi.fn().mockResolvedValue(successResult({}))
      })
    });

    const [, err] = await makePluginUploadUC(deps)({
      files: inputFiles
    });

    expect(err?.reason.en).toBe('Failed to get pending plugin ids');
    expect(deps.pluginRepo.createPlugin).not.toHaveBeenCalled();
    expect(firstStream.destroyed).toBe(true);
    expect(secondStream.destroyed).toBe(true);
    expect(inputFiles).toHaveLength(0);
  });

  it('stores the uploaded plugin as pending on success', async () => {
    const deps = makeDeps();

    const [uploaded, err] = await makePluginUploadUC(deps)({
      files: [{ file: stream(), fileName: 'plugin.pkg' }]
    });

    expect(err).toBeNull();
    expect(uploaded).toEqual({ plugins: [plugin()] });
    expect(deps.pluginPKGFileResolver.parsePluginPkg).toHaveBeenCalledWith(
      expect.objectContaining({
        metaData: expect.objectContaining({
          fileName: 'plugin.pkg',
          contentType: 'application/zip',
          size: 3
        })
      }),
      true
    );
    expect(deps.pluginRepo.createPlugin).toHaveBeenCalledWith({
      files: files(),
      plugin: plugin(),
      pending: true
    });
  });

  it('keeps pending plugins created before a later package parse failure', async () => {
    const deps = makeDeps({
      pluginPKGFileResolver: {
        forEachPluginZipPkg: vi.fn(),
        parsePluginPkg: vi
          .fn()
          .mockResolvedValueOnce(successResult(pluginPkgInfo(plugin({ pluginId: 'first' }))))
          .mockResolvedValueOnce(failureResult(reason('parse failed')))
      }
    });

    const [uploaded, err] = await makePluginUploadUC(deps)({
      files: [
        { file: stream(), fileName: 'first.pkg' },
        { file: stream(), fileName: 'second.pkg' }
      ]
    });

    expect(err).toBeNull();
    expect(uploaded).toEqual({
      plugins: [plugin({ pluginId: 'first' })],
      failed: [
        {
          fileName: 'second.pkg',
          reason: reason('parse failed')
        }
      ]
    });
    expect(deps.pluginRepo.createPlugin).toHaveBeenCalledTimes(1);
    expect(deps.pluginRepo.deletePendingPlugin).not.toHaveBeenCalled();
  });

  it('rolls back only the current pending plugin when its create fails after partial writes', async () => {
    const firstPlugin = plugin({ pluginId: 'first', etag: 'first-etag' });
    const secondPlugin = plugin({ pluginId: 'second', etag: 'second-etag' });
    const deps = makeDeps({
      pluginPKGFileResolver: {
        forEachPluginZipPkg: vi.fn(),
        parsePluginPkg: vi
          .fn()
          .mockResolvedValueOnce(successResult(pluginPkgInfo(firstPlugin)))
          .mockResolvedValueOnce(successResult(pluginPkgInfo(secondPlugin)))
      },
      pluginRepo: basePluginRepo({
        getPendingPluginIds: vi.fn().mockResolvedValue(successResult([])),
        createPlugin: vi
          .fn()
          .mockResolvedValueOnce(successResult({}))
          .mockResolvedValueOnce(failureResult(reason('create failed'))),
        deletePendingPlugin: vi.fn().mockResolvedValue(successResult({}))
      })
    });

    const [uploaded, err] = await makePluginUploadUC(deps)({
      files: [
        { file: stream(), fileName: 'first.pkg' },
        { file: stream(), fileName: 'second.pkg' }
      ]
    });

    expect(err).toBeNull();
    expect(uploaded).toEqual({
      plugins: [firstPlugin],
      failed: [
        {
          fileName: 'second.pkg',
          reason: reason('create failed')
        }
      ]
    });
    expect(deps.pluginRepo.deletePendingPlugin).toHaveBeenCalledTimes(1);
    expect(deps.pluginRepo.deletePendingPlugin).toHaveBeenCalledWith({
      pluginId: 'second',
      version: '1.0.0',
      etag: 'second-etag'
    });
  });

  it('logs rollback failures without masking the create failure', async () => {
    const appLogger = logger();
    const deps = makeDeps({
      pluginRepo: basePluginRepo({
        getPendingPluginIds: vi.fn().mockResolvedValue(successResult([])),
        createPlugin: vi.fn().mockResolvedValue(failureResult(reason('create failed'))),
        deletePendingPlugin: vi.fn().mockResolvedValue(failureResult(reason('rollback failed')))
      }),
      logger: appLogger
    });

    const [uploaded, err] = await makePluginUploadUC(deps)({
      files: [{ file: stream(), fileName: 'plugin.pkg' }]
    });

    expect(err).toBeNull();
    expect(uploaded?.failed?.[0]?.reason.en).toBe('create failed');
    expect(appLogger.warn).toHaveBeenCalledWith(
      'Failed to rollback pending plugin',
      expect.objectContaining({
        uniqueId,
        error: expect.objectContaining({
          reason: reason('rollback failed'),
          message: 'rollback failed',
          error: expect.objectContaining({
            message: 'rollback failed'
          })
        })
      })
    );
  });

  it('does not delete pending plugins that existed before the upload batch', async () => {
    const firstPlugin = plugin({ pluginId: 'first', etag: 'first-etag' });
    const secondPlugin = plugin({ pluginId: 'second', etag: 'second-etag' });
    const deps = makeDeps({
      pluginPKGFileResolver: {
        forEachPluginZipPkg: vi.fn(),
        parsePluginPkg: vi
          .fn()
          .mockResolvedValueOnce(successResult(pluginPkgInfo(firstPlugin)))
          .mockResolvedValueOnce(successResult(pluginPkgInfo(secondPlugin)))
      },
      pluginRepo: basePluginRepo({
        getPendingPluginIds: vi.fn().mockResolvedValue(successResult([firstPlugin])),
        createPlugin: vi.fn().mockResolvedValue(failureResult(reason('create failed'))),
        deletePendingPlugin: vi.fn().mockResolvedValue(successResult({}))
      })
    });

    const [uploaded, err] = await makePluginUploadUC(deps)({
      files: [
        { file: stream(), fileName: 'first.pkg' },
        { file: stream(), fileName: 'second.pkg' }
      ]
    });

    expect(err).toBeNull();
    expect(uploaded).toEqual({
      plugins: [],
      failed: [
        {
          fileName: 'first.pkg',
          reason: reason('create failed')
        },
        {
          fileName: 'second.pkg',
          reason: reason('create failed')
        }
      ]
    });
    expect(deps.pluginRepo.deletePendingPlugin).toHaveBeenCalledTimes(1);
    expect(deps.pluginRepo.deletePendingPlugin).toHaveBeenCalledWith({
      pluginId: 'second',
      version: '1.0.0',
      etag: 'second-etag'
    });
  });

  it('stores every uploaded package in a batch as pending', async () => {
    const deps = makeDeps({
      pluginPKGFileResolver: {
        forEachPluginZipPkg: vi.fn(),
        parsePluginPkg: vi
          .fn()
          .mockResolvedValueOnce(successResult(pluginPkgInfo(plugin({ pluginId: 'first' }))))
          .mockResolvedValueOnce(successResult(pluginPkgInfo(plugin({ pluginId: 'second' }))))
      }
    });

    const [uploaded, err] = await makePluginUploadUC(deps)({
      files: [
        { file: stream(), fileName: 'first.pkg' },
        { file: stream(), fileName: 'second.pkg' }
      ]
    });

    expect(err).toBeNull();
    expect(uploaded?.plugins.map((item) => item.pluginId)).toEqual(['first', 'second']);
    expect(deps.pluginRepo.createPlugin).toHaveBeenCalledTimes(2);
  });

  it('extracts zip uploads and stores every package as pending', async () => {
    const firstFile = fileObject('first');
    const secondFile = fileObject('second');
    const events: string[] = [];
    const inputFiles = [{ file: stream(), fileName: 'bundle.zip' }];
    const deps = makeDeps({
      pluginPKGFileResolver: {
        forEachPluginZipPkg: vi.fn(
          async (
            _zipFile: FileObject,
            onPkgEntry: (
              pkgFileResult: ReturnType<typeof successResult<FileObject>>,
              entryFileName: string
            ) => Promise<void>
          ) => {
            expect(inputFiles).toHaveLength(0);
            events.push('extract:first');
            await onPkgEntry(successResult(firstFile), firstFile.metaData.fileName);
            events.push('extract:second');
            await onPkgEntry(successResult(secondFile), secondFile.metaData.fileName);
            return successResult(undefined);
          }
        ),
        parsePluginPkg: vi.fn(async (pkgFile: FileObject) => {
          const pluginId = pkgFile.metaData.fileName.replace(/\.pkg$/, '');
          events.push(`parse:${pluginId}`);
          return successResult(pluginPkgInfo(plugin({ pluginId })));
        })
      },
      pluginRepo: basePluginRepo({
        getPendingPluginIds: vi.fn().mockResolvedValue(successResult([])),
        createPlugin: vi.fn(async ({ plugin: created }: { plugin: { pluginId: string } }) => {
          events.push(`create:${created.pluginId}`);
          return successResult({});
        })
      })
    });

    const [uploaded, err] = await makePluginUploadUC(deps)({
      files: inputFiles
    });

    expect(err).toBeNull();
    expect(uploaded?.plugins.map((item) => item.pluginId)).toEqual(['first', 'second']);
    expect(events).toEqual([
      'extract:first',
      'parse:first',
      'create:first',
      'extract:second',
      'parse:second',
      'create:second'
    ]);
    expect(deps.pluginPKGFileResolver.forEachPluginZipPkg).toHaveBeenCalledWith(
      expect.objectContaining({
        metaData: expect.objectContaining({ fileName: 'bundle.zip' })
      }),
      expect.any(Function)
    );
    expect(deps.pluginRepo.createPlugin).toHaveBeenCalledTimes(2);
  });

  it('records per-entry zip extraction failures and continues uploading remaining entries', async () => {
    const firstFile = fileObject('first');
    const thirdFile = fileObject('third');
    const deps = makeDeps({
      pluginPKGFileResolver: {
        forEachPluginZipPkg: vi.fn(
          async (
            _zipFile: FileObject,
            onPkgEntry: (
              pkgFileResult:
                | ReturnType<typeof successResult<FileObject>>
                | ReturnType<typeof failureResult>,
              entryFileName: string
            ) => Promise<void>
          ) => {
            await onPkgEntry(successResult(firstFile), firstFile.metaData.fileName);
            await onPkgEntry(failureResult(reason('bad entry')), 'broken.pkg');
            await onPkgEntry(successResult(thirdFile), thirdFile.metaData.fileName);
            return successResult(undefined);
          }
        ),
        parsePluginPkg: vi.fn(async (pkgFile: FileObject) => {
          const pluginId = pkgFile.metaData.fileName.replace(/\.pkg$/, '');
          return successResult(pluginPkgInfo(plugin({ pluginId })));
        })
      }
    });

    const [uploaded, err] = await makePluginUploadUC(deps)({
      files: [{ file: stream(), fileName: 'bundle.zip' }]
    });

    expect(err).toBeNull();
    expect(uploaded).toEqual({
      plugins: [plugin({ pluginId: 'first' }), plugin({ pluginId: 'third' })],
      failed: [
        {
          fileName: 'broken.pkg',
          reason: reason('bad entry')
        }
      ]
    });
  });

  it('passes custom source when uploading and rolling back failed pending plugins', async () => {
    const deps = makeDeps({
      pluginRepo: basePluginRepo({
        getPendingPluginIds: vi.fn().mockResolvedValue(successResult([])),
        createPlugin: vi.fn().mockResolvedValue(failureResult(reason('create failed'))),
        deletePendingPlugin: vi.fn().mockResolvedValue(successResult({}))
      })
    });

    const [uploaded, err] = await makePluginUploadUC(deps)({
      source: 'team-a',
      files: [{ file: stream(), fileName: 'plugin.pkg' }]
    });

    expect(err).toBeNull();
    expect(uploaded).toEqual({
      plugins: [],
      failed: [{ fileName: 'plugin.pkg', reason: reason('create failed') }]
    });
    expect(deps.pluginRepo.getPendingPluginIds).toHaveBeenCalledWith('team-a');
    expect(deps.pluginPKGFileResolver.parsePluginPkg).toHaveBeenCalledWith(
      expect.objectContaining({
        metaData: expect.objectContaining({ fileName: 'plugin.pkg' })
      }),
      true,
      'team-a'
    );
    expect(deps.pluginRepo.createPlugin).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'team-a', pending: true })
    );
    expect(deps.pluginRepo.deletePendingPlugin).toHaveBeenCalledWith(uniqueId, 'team-a');
  });
});

describe('makePluginInstallUC', () => {
  const makeDeps = (overrides: Record<string, unknown> = {}) =>
    ({
      urlFileFetcher: {
        getFileStream: vi.fn().mockImplementation(async () => successResult(stream()))
      },
      pluginPKGFileResolver: {
        forEachPluginZipPkg: vi.fn(),
        parsePluginPkg: vi.fn().mockResolvedValue(successResult(pluginPkgInfo()))
      },
      pluginRepo: basePluginRepo({
        listActive: vi.fn().mockResolvedValue(successResult([])),
        createPlugin: vi
          .fn()
          .mockResolvedValue(successResult({ runtimeRegistrationRequired: true })),
        disableUnreferencedPlugins: vi.fn().mockResolvedValue(successResult({ plugins: [] }))
      }),
      pluginRuntimeManager: baseRuntimeManager({
        register: vi.fn().mockResolvedValue(successResult({})),
        unregister: vi.fn().mockResolvedValue(successResult({}))
      }),
      logger: logger(),
      ...overrides
    }) as unknown as PluginInstallUCDeps;

  it('collects download failures from fetch and stream read failures', async () => {
    const deps = makeDeps({
      urlFileFetcher: {
        getFileStream: vi
          .fn()
          .mockResolvedValueOnce(failureResult(reason('fetch failed')))
          .mockResolvedValueOnce(successResult(failingStream()))
      }
    });

    const [result, err] = await makePluginInstallUC(deps)({
      urls: ['fetch-failed', 'stream-failed']
    });

    expect(err).toBeNull();
    expect(result?.failed).toHaveLength(2);
    expect(result?.failed?.map((item) => item.url)).toEqual(['fetch-failed', 'stream-failed']);
  });

  it('reports package parse failures for downloaded files', async () => {
    const deps = makeDeps({
      pluginPKGFileResolver: {
        forEachPluginZipPkg: vi.fn(),
        parsePluginPkg: vi.fn().mockResolvedValue(failureResult(reason('parse failed')))
      }
    });

    const [result] = await makePluginInstallUC(deps)({
      urls: ['parse-failed']
    });

    expect(result?.failed).toEqual([
      {
        url: 'parse-failed',
        reason: reason('parse failed')
      }
    ]);
  });

  it('expands zip package downloads before direct installation', async () => {
    const firstPkg = fileObject('first-pkg', 'first-etag');
    const secondPkg = fileObject('second-pkg', 'second-etag');
    const deps = makeDeps({
      pluginPKGFileResolver: {
        forEachPluginZipPkg: vi.fn(
          async (
            _zipFile: FileObject,
            onPkgEntry: (
              pkgFileResult: ReturnType<typeof successResult<FileObject>>,
              entryFileName: string
            ) => Promise<void>
          ) => {
            await onPkgEntry(successResult(firstPkg), firstPkg.metaData.fileName);
            await onPkgEntry(successResult(secondPkg), secondPkg.metaData.fileName);
            return successResult(undefined);
          }
        ),
        parsePluginPkg: vi
          .fn()
          .mockResolvedValueOnce(successResult(pluginPkgInfo(plugin({ pluginId: 'first' }))))
          .mockResolvedValueOnce(successResult(pluginPkgInfo(plugin({ pluginId: 'second' }))))
      }
    });

    const [result, err] = await makePluginInstallUC(deps)({
      urls: ['https://example.com/plugins.zip']
    });

    expect(err).toBeNull();
    expect(result).toEqual({
      installed: [
        { ...uniqueId, pluginId: 'first' },
        { ...uniqueId, pluginId: 'second' }
      ]
    });
    expect(deps.pluginPKGFileResolver.forEachPluginZipPkg).toHaveBeenCalledWith(
      expect.objectContaining({
        metaData: expect.objectContaining({ fileName: 'plugins.zip' })
      }),
      expect.any(Function)
    );
    expect(deps.pluginPKGFileResolver.parsePluginPkg).toHaveBeenCalledTimes(2);
    expect(deps.pluginRepo.createPlugin).toHaveBeenNthCalledWith(1, {
      files: files(),
      plugin: plugin({ pluginId: 'first' }),
      source: 'system',
      pending: false
    });
    expect(deps.pluginRepo.createPlugin).toHaveBeenNthCalledWith(2, {
      files: files(),
      plugin: plugin({ pluginId: 'second' }),
      source: 'system',
      pending: false
    });
  });

  it('passes a custom source to direct URL installation', async () => {
    const deps = makeDeps();

    const [result, err] = await makePluginInstallUC(deps)({
      urls: ['https://example.com/plugin.pkg'],
      source: 'team-a'
    });

    expect(err).toBeNull();
    expect(result).toEqual({ installed: [uniqueId] });
    expect(deps.pluginRepo.createPlugin).toHaveBeenCalledWith({
      files: files(),
      plugin: plugin(),
      source: 'team-a',
      pending: false
    });
  });

  it('does not register an already active runtime when another source installs the same plugin', async () => {
    const deps = makeDeps({
      pluginRepo: basePluginRepo({
        listActive: vi
          .fn()
          .mockResolvedValue(successResult([plugin(), plugin({ etag: 'old-etag' })])),
        createPlugin: vi
          .fn()
          .mockResolvedValue(successResult({ runtimeRegistrationRequired: false })),
        disableUnreferencedPlugins: vi
          .fn()
          .mockResolvedValue(
            successResult({ plugins: [{ ...uniqueId, etag: 'old-etag' }] })
          )
      })
    });

    const [result, err] = await makePluginInstallUC(deps)({
      urls: ['https://example.com/plugin.pkg'],
      source: 'team-b'
    });

    expect(err).toBeNull();
    expect(result).toEqual({ installed: [uniqueId] });
    expect(deps.pluginRuntimeManager.register).not.toHaveBeenCalled();
    expect(deps.pluginRuntimeManager.unregister).toHaveBeenCalledWith(
      {
        ...uniqueId,
        etag: 'old-etag'
      },
      { replacementUniqueId: uniqueId }
    );
  });

  it('reports extract failures for downloaded files', async () => {
    const deps = makeDeps({
      pluginPKGFileResolver: {
        forEachPluginZipPkg: vi.fn().mockResolvedValue(failureResult(reason('extract failed'))),
        parsePluginPkg: vi.fn()
      }
    });

    const [result] = await makePluginInstallUC(deps)({
      urls: ['https://example.com/bad.zip']
    });

    expect(result?.failed).toEqual([
      {
        url: 'https://example.com/bad.zip',
        reason: reason('extract failed')
      }
    ]);
    expect(deps.pluginPKGFileResolver.parsePluginPkg).not.toHaveBeenCalled();
  });

  it('maps parse and per-entry zip extraction failures back to the downloaded url without aborting remaining entries', async () => {
    const entryPkg = fileObject('entry-pkg', 'entry-etag');
    const validPkg = fileObject('valid-pkg', 'valid-etag');
    const deps = makeDeps({
      pluginPKGFileResolver: {
        forEachPluginZipPkg: vi.fn(
          async (
            _zipFile: FileObject,
            onPkgEntry: (
              pkgFileResult:
                | ReturnType<typeof successResult<FileObject>>
                | ReturnType<typeof failureResult>,
              entryFileName: string
            ) => Promise<void>
          ) => {
            await onPkgEntry(successResult(entryPkg), entryPkg.metaData.fileName);
            await onPkgEntry(failureResult(reason('bad entry')), 'broken.pkg');
            await onPkgEntry(successResult(validPkg), validPkg.metaData.fileName);
            return successResult(undefined);
          }
        ),
        parsePluginPkg: vi
          .fn()
          .mockResolvedValueOnce(failureResult(reason('parse failed')))
          .mockResolvedValueOnce(successResult(pluginPkgInfo(plugin({ pluginId: 'valid' }))))
      }
    });

    const [result] = await makePluginInstallUC(deps)({
      urls: ['https://example.com/plugins.zip']
    });

    expect(result).toEqual({
      installed: [{ ...uniqueId, pluginId: 'valid' }],
      failed: [
        {
          url: 'https://example.com/plugins.zip',
          reason: reason('parse failed')
        },
        {
          url: 'https://example.com/plugins.zip',
          reason: reason('bad entry')
        }
      ]
    });
  });

  it('downloads install URLs in bounded parallel batches and finishes each batch before starting the next', async () => {
    const events: string[] = [];
    const deps = makeDeps({
      urlFileFetcher: {
        getFileStream: vi.fn(async (url: string) => {
          events.push(`download:${url}`);
          return successResult(stream());
        })
      },
      pluginPKGFileResolver: {
        forEachPluginZipPkg: vi.fn(),
        parsePluginPkg: vi.fn(async (file: FileObject) => {
          events.push(`parse:${file.metaData.fileName}`);
          return successResult(pluginPkgInfo(plugin({ pluginId: file.metaData.fileName })));
        })
      }
    });

    const [result, err] = await makePluginInstallUC(deps)({
      urls: [
        'https://example.com/first.pkg',
        'https://example.com/second.pkg',
        'https://example.com/third.pkg'
      ],
      batchDownloadSize: 2
    });

    expect(err).toBeNull();
    expect(result?.installed).toHaveLength(3);
    expect(events).toEqual([
      'download:https://example.com/first.pkg',
      'download:https://example.com/second.pkg',
      'parse:first.pkg',
      'parse:second.pkg',
      'download:https://example.com/third.pkg',
      'parse:third.pkg'
    ]);
  });

  it('reports active plugin lookup failures', async () => {
    const deps = makeDeps({
      pluginRepo: basePluginRepo({
        listActive: vi.fn().mockResolvedValue(failureResult(reason('active failed')))
      })
    });

    const [result] = await makePluginInstallUC(deps)({
      urls: ['active-failed']
    });

    expect(result?.failed?.[0]?.reason.en).toBe('Failed to get active plugins');
  });

  it('reports create and register failures and rolls back installation when register fails', async () => {
    const replacedInstallationIds = [{ ...uniqueId, etag: 'replaced-etag' }];
    const deps = makeDeps({
      pluginPKGFileResolver: {
        forEachPluginZipPkg: vi.fn(),
        parsePluginPkg: vi
          .fn()
          .mockResolvedValueOnce(successResult(pluginPkgInfo(plugin({ pluginId: 'create' }))))
          .mockResolvedValueOnce(successResult(pluginPkgInfo(plugin({ pluginId: 'register' }))))
      },
      pluginRepo: basePluginRepo({
        listActive: vi.fn().mockResolvedValue(successResult([plugin({ etag: 'old' })])),
        createPlugin: vi
          .fn()
          .mockResolvedValueOnce(failureResult(reason('create failed')))
          .mockResolvedValueOnce(
            successResult({
              runtimeRegistrationRequired: true,
              replacedInstallationIds
            })
          ),
        disableUnreferencedPlugins: vi
          .fn()
          .mockResolvedValue(failureResult(reason('disable failed')))
      }),
      pluginRuntimeManager: baseRuntimeManager({
        register: vi.fn().mockResolvedValueOnce(failureResult(reason('register failed')))
      })
    });

    const [result] = await makePluginInstallUC(deps)({
      urls: ['create-url', 'register-url'],
      source: 'team-a'
    });

    expect(result?.failed?.map((item) => item.reason.en)).toEqual([
      'create failed',
      'register failed'
    ]);
    expect(deps.pluginRepo.rollbackPluginActivation).toHaveBeenCalledWith({
      uniqueId: { ...uniqueId, pluginId: 'register' },
      source: 'team-a',
      replacedInstallationIds,
      rollbackStatus: 'disabled'
    });
    expect(deps.pluginRepo.disableUnreferencedPlugins).not.toHaveBeenCalled();
    expect(deps.pluginRepo.disablePlugins).not.toHaveBeenCalled();
  });

  it('logs rollback errors without masking register failure during installation', async () => {
    const appLogger = logger();
    const deps = makeDeps({
      pluginRepo: basePluginRepo({
        listActive: vi.fn().mockResolvedValue(successResult([])),
        createPlugin: vi.fn().mockResolvedValue(
          successResult({
            runtimeRegistrationRequired: true,
            replacedInstallationIds: [{ ...uniqueId, etag: 'old-etag' }]
          })
        ),
        rollbackPluginActivation: vi
          .fn()
          .mockResolvedValue(failureResult(reason('rollback failed')))
      }),
      pluginRuntimeManager: baseRuntimeManager({
        register: vi.fn().mockResolvedValueOnce(failureResult(reason('register failed')))
      }),
      logger: appLogger
    });

    const [result] = await makePluginInstallUC(deps)({
      urls: ['register-url']
    });

    expect(result?.installed).toEqual([]);
    expect(result?.failed).toEqual([{ url: 'register-url', reason: reason('register failed') }]);
    expect(appLogger.error).toHaveBeenCalledWith(
      'Plugin Install Rollback Error',
      expect.objectContaining({
        uniqueId,
        error: expect.objectContaining({
          reason: reason('rollback failed')
        })
      })
    );
  });

  it('returns full success after installing runnable and non-runnable plugin packages', async () => {
    const deps = makeDeps({
      pluginPKGFileResolver: {
        forEachPluginZipPkg: vi.fn(),
        parsePluginPkg: vi
          .fn()
          .mockResolvedValueOnce(successResult(pluginPkgInfo(plugin())))
          .mockResolvedValueOnce(
            successResult(pluginPkgInfo(nonRunnablePlugin({ pluginId: 'flow' })))
          )
      },
      pluginRepo: basePluginRepo({
        listActive: vi
          .fn()
          .mockResolvedValue(
            successResult([
              plugin({ etag: 'old-etag' }),
              plugin({ etag: uniqueId.etag }),
              plugin({ pluginId: 'other', etag: 'old-etag' }),
              plugin({ version: '2.0.0', etag: 'old-etag' }),
              nonRunnablePlugin({ etag: 'old-flow-etag' })
            ])
          ),
        createPlugin: vi
          .fn()
          .mockResolvedValue(successResult({ runtimeRegistrationRequired: true })),
        disableUnreferencedPlugins: vi
          .fn()
          .mockResolvedValue(successResult({ plugins: [{ ...uniqueId, etag: 'old-etag' }] }))
      })
    });

    const [result, err] = await makePluginInstallUC(deps)({
      urls: ['tool-url', 'workflow-url']
    });

    expect(err).toBeNull();
    expect(result).toEqual({ installed: [uniqueId, { ...uniqueId, pluginId: 'flow' }] });
    expect(deps.pluginRuntimeManager.register).toHaveBeenCalledTimes(1);
    expect(deps.pluginRepo.disablePlugins).not.toHaveBeenCalled();
    expect(deps.pluginRepo.disableUnreferencedPlugins).toHaveBeenCalledTimes(1);
    expect(deps.pluginRuntimeManager.unregister).toHaveBeenCalledWith(
      {
        pluginId: uniqueId.pluginId,
        version: uniqueId.version,
        etag: 'old-etag'
      },
      { replacementUniqueId: uniqueId }
    );
  });

  it('records failure when disabling replaced plugins fails after install', async () => {
    const deps = makeDeps({
      pluginRepo: basePluginRepo({
        listActive: vi.fn().mockResolvedValue(successResult([plugin({ etag: 'old-etag' })])),
        createPlugin: vi
          .fn()
          .mockResolvedValue(successResult({ runtimeRegistrationRequired: true })),
        disableUnreferencedPlugins: vi
          .fn()
          .mockResolvedValue(failureResult(reason('disable failed')))
      })
    });

    const [result, err] = await makePluginInstallUC(deps)({
      urls: ['tool-url']
    });

    expect(err).toBeNull();
    expect(result).toEqual({
      installed: [],
      failed: [
        {
          url: 'tool-url',
          reason: { en: 'Failed to disable replaced plugins', 'zh-CN': '禁用被替换插件失败' }
        }
      ]
    });
  });
});

describe('makePluginConfirmUC', () => {
  const makeDeps = (overrides: Record<string, unknown> = {}) => ({
    pluginRepo: basePluginRepo({
      listActive: vi.fn().mockResolvedValue(successResult([])),
      getPendingPluginIds: vi.fn().mockResolvedValue(successResult([uniqueId])),
      confirmPlugin: vi.fn().mockResolvedValue(successResult(plugin())),
      disableUnreferencedPlugins: vi.fn().mockResolvedValue(successResult({ plugins: [] }))
    }),
    pluginRuntimeManager: baseRuntimeManager({
      register: vi.fn().mockResolvedValue(successResult({})),
      unregister: vi.fn().mockResolvedValue(successResult({}))
    }),
    logger: logger(),
    ...overrides
  });

  it('returns failure when replaced active plugins cannot be listed', async () => {
    const deps = makeDeps({
      pluginRepo: basePluginRepo({
        listActive: vi.fn().mockResolvedValue(failureResult(reason('active failed')))
      })
    });

    const [result, err] = await makePluginConfirmUC(deps)({ uniqueIds: [uniqueId] });

    expect(err).toBeNull();
    expect(result).toEqual({
      confirmed: [],
      failed: [{
        uniqueId,
        reason: { en: 'Failed to get active plugins', 'zh-CN': '获取 active 插件失败' }
      }]
    });
  });

  it('delegates pending existence checks to the source-scoped repository confirmation', async () => {
    const deps = makeDeps({
      pluginRepo: basePluginRepo({
        listActive: vi.fn().mockResolvedValue(successResult([])),
        confirmPlugin: vi.fn().mockResolvedValue(failureResult(reason('Pending Plugin not found')))
      })
    });

    const [result, err] = await makePluginConfirmUC(deps)({ uniqueIds: [uniqueId] });

    expect(err).toBeNull();
    expect(result).toEqual({
      confirmed: [],
      failed: [{
        uniqueId,
        reason: { en: 'Failed to confirm plugin', 'zh-CN': '确认插件失败' }
      }]
    });
    expect(deps.pluginRepo.confirmPlugin).toHaveBeenCalledWith(uniqueId, 'system');
  });

  it('returns failure when confirming the pending plugin fails', async () => {
    const deps = makeDeps({
      pluginRepo: basePluginRepo({
        listActive: vi.fn().mockResolvedValue(successResult([])),
        getPendingPluginIds: vi.fn().mockResolvedValue(
          successResult([
            {
              pluginId: 'other',
              version: uniqueId.version,
              etag: uniqueId.etag
            },
            uniqueId
          ])
        ),
        confirmPlugin: vi.fn().mockResolvedValue(failureResult(reason('confirm failed')))
      })
    });

    const [result, err] = await makePluginConfirmUC(deps)({ uniqueIds: [uniqueId] });

    expect(err).toBeNull();
    expect(result).toEqual({
      confirmed: [],
      failed: [{
        uniqueId,
        reason: { en: 'Failed to confirm plugin', 'zh-CN': '确认插件失败' }
      }]
    });
  });

  it('returns failure when runtime registration fails', async () => {
    const deps = makeDeps({
      pluginRuntimeManager: baseRuntimeManager({
        register: vi.fn().mockResolvedValue(failureResult(reason('register failed')))
      })
    });

    const [result, err] = await makePluginConfirmUC(deps)({ uniqueIds: [uniqueId] });

    expect(err).toBeNull();
    expect(result).toEqual({
      confirmed: [],
      failed: [{
        uniqueId,
        reason: { en: 'Failed to register confirmed plugin', 'zh-CN': '注册确认后的插件失败' }
      }]
    });
  });

  it('returns failure when replaced plugins cannot be disabled', async () => {
    const deps = makeDeps({
      pluginRepo: basePluginRepo({
        listActive: vi.fn().mockResolvedValue(successResult([plugin({ etag: 'old' })])),
        getPendingPluginIds: vi.fn().mockResolvedValue(successResult([uniqueId])),
        confirmPlugin: vi.fn().mockResolvedValue(successResult(plugin())),
        disableUnreferencedPlugins: vi
          .fn()
          .mockResolvedValue(failureResult(reason('disable failed')))
      })
    });

    const [result, err] = await makePluginConfirmUC(deps)({ uniqueIds: [uniqueId] });

    expect(err).toBeNull();
    expect(result).toEqual({
      confirmed: [],
      failed: [{
        uniqueId,
        reason: { en: 'Failed to disable replaced plugins', 'zh-CN': '禁用被替换插件失败' }
      }]
    });
  });

  it('confirms every runnable pending plugin successfully', async () => {
    const secondId = {
      pluginId: 'plugin-b',
      version: '1.0.0',
      etag: 'etag-b'
    };
    const deps = makeDeps({
      pluginRepo: basePluginRepo({
        listActive: vi.fn().mockResolvedValue(successResult([plugin({ etag: 'old' })])),
        getPendingPluginIds: vi.fn().mockResolvedValue(successResult([uniqueId, secondId])),
        confirmPlugin: vi
          .fn()
          .mockResolvedValueOnce(successResult(plugin()))
          .mockResolvedValueOnce(successResult(plugin(secondId))),
        disableUnreferencedPlugins: vi
          .fn()
          .mockResolvedValue(successResult({ plugins: [{ ...uniqueId, etag: 'old' }] }))
      })
    });

    const [result, err] = await makePluginConfirmUC(deps)({ uniqueIds: [uniqueId, secondId] });

    expect(err).toBeNull();
    expect(result).toEqual({ confirmed: [uniqueId, secondId], failed: [] });
    expect(deps.pluginRepo.confirmPlugin).toHaveBeenCalledTimes(2);
    expect(deps.pluginRepo.confirmPlugin).toHaveBeenNthCalledWith(1, uniqueId, 'system');
    expect(deps.pluginRepo.confirmPlugin).toHaveBeenNthCalledWith(2, secondId, 'system');
  });

  it('returns per-item results when a later plugin fails', async () => {
    const secondId = {
      pluginId: 'plugin-b',
      version: '1.0.0',
      etag: 'etag-b'
    };
    const deps = makeDeps({
      pluginRepo: basePluginRepo({
        listActive: vi.fn().mockResolvedValue(successResult([])),
        disableUnreferencedPlugins: vi.fn().mockResolvedValue(successResult({ plugins: [] })),
        confirmPlugin: vi
          .fn()
          .mockResolvedValueOnce(successResult(plugin()))
          .mockResolvedValueOnce(failureResult(reason('confirm failed')))
      })
    });

    const [result, err] = await makePluginConfirmUC(deps)({ uniqueIds: [uniqueId, secondId] });

    expect(err).toBeNull();
    expect(result).toEqual({
      confirmed: [uniqueId],
      failed: [{
        uniqueId: secondId,
        reason: { en: 'Failed to confirm plugin', 'zh-CN': '确认插件失败' }
      }]
    });
  });

  it('passes a custom source to plugin confirmation', async () => {
    const deps = makeDeps();

    const [result, err] = await makePluginConfirmUC(deps)({
      uniqueIds: [uniqueId],
      source: 'team-a'
    });

    expect(err).toBeNull();
    expect(result).toEqual({ confirmed: [uniqueId], failed: [] });
    expect(deps.pluginRepo.confirmPlugin).toHaveBeenCalledWith(uniqueId, 'team-a');
  });

  it('restores retained files before confirming and registering the runtime', async () => {
    const deps = makeDeps();
    deps.pluginRepo.getPluginById = vi.fn().mockResolvedValue(successResult({ info: plugin() }));
    const [result, err] = await makePluginConfirmUC(deps)({ uniqueIds: [uniqueId], restore: true });
    expect(err).toBeNull();
    expect(result?.failed).toEqual([]);
    expect(deps.pluginRepo.getPluginById).toHaveBeenCalledWith(uniqueId);
    expect(deps.pluginRepo.confirmPlugin).toHaveBeenCalledWith(uniqueId, 'system', true);
    expect(deps.pluginRuntimeManager.register).toHaveBeenCalledWith(uniqueId);
  });

  it('does not activate a pruned package when retained files cannot be read', async () => {
    const deps = makeDeps();
    deps.pluginRepo.getPluginById = vi.fn().mockResolvedValue(failureResult({ en: 'Missing files', 'zh-CN': '文件已清理' }));
    const [result] = await makePluginConfirmUC(deps)({ uniqueIds: [uniqueId], restore: true });
    expect(result?.failed).toHaveLength(1);
    expect(deps.pluginRepo.confirmPlugin).not.toHaveBeenCalled();
    expect(deps.pluginRuntimeManager.register).not.toHaveBeenCalled();
  });

  it('does not register or replace an already active plugin on retry', async () => {
    const deps = makeDeps({
      pluginRepo: basePluginRepo({
        listActive: vi.fn().mockResolvedValue(successResult([])),
        confirmPlugin: vi.fn().mockResolvedValue(
          successResult({ ...plugin(), runtimeRegistrationRequired: false, idempotent: true })
        )
      })
    });

    const [result, err] = await makePluginConfirmUC(deps)({ uniqueIds: [uniqueId] });

    expect(err).toBeNull();
    expect(result).toEqual({ confirmed: [uniqueId], failed: [] });
    expect(deps.pluginRuntimeManager.register).not.toHaveBeenCalled();
    expect(deps.pluginRuntimeManager.unregister).not.toHaveBeenCalled();
    expect(deps.pluginRepo.disableUnreferencedPlugins).not.toHaveBeenCalled();
  });

  it('drains replaced runtimes to the confirmed plugin runtime', async () => {
    const oldPlugin = plugin({ etag: 'old' });
    const deps = makeDeps({
      pluginRepo: basePluginRepo({
        listActive: vi.fn().mockResolvedValue(successResult([oldPlugin])),
        getPendingPluginIds: vi.fn().mockResolvedValue(successResult([uniqueId])),
        confirmPlugin: vi.fn().mockResolvedValue(successResult(plugin())),
        disableUnreferencedPlugins: vi
          .fn()
          .mockResolvedValue(successResult({ plugins: [{ ...uniqueId, etag: 'old' }] }))
      })
    });

    const [result, err] = await makePluginConfirmUC(deps)({ uniqueIds: [uniqueId] });

    expect(err).toBeNull();
    expect(result).toEqual({ confirmed: [uniqueId], failed: [] });
    expect(deps.pluginRuntimeManager.unregister).toHaveBeenCalledWith(
      {
        pluginId: oldPlugin.pluginId,
        version: oldPlugin.version,
        etag: oldPlugin.etag
      },
      { replacementUniqueId: uniqueId }
    );
  });

  it('returns unsupported failure for non-runnable plugins', async () => {
    const deps = makeDeps({
      pluginRepo: basePluginRepo({
        listActive: vi.fn().mockResolvedValue(successResult([])),
        getPendingPluginIds: vi.fn().mockResolvedValue(successResult([uniqueId])),
        confirmPlugin: vi.fn().mockResolvedValue(successResult(nonRunnablePlugin()))
      })
    });

    const [result, err] = await makePluginConfirmUC(deps)({ uniqueIds: [uniqueId] });

    expect(err).toBeNull();
    expect(result).toEqual({
      confirmed: [],
      failed: [{
        uniqueId,
        reason: { en: 'Plugin type is not supported', 'zh-CN': '插件类型不支持' }
      }]
    });
  });

  it('skips runtime registration during confirm when runtimeRegistrationRequired is false', async () => {
    const deps = makeDeps({
      pluginRepo: basePluginRepo({
        listActive: vi.fn().mockResolvedValue(successResult([])),
        confirmPlugin: vi
          .fn()
          .mockResolvedValue(successResult({ ...plugin(), runtimeRegistrationRequired: false })),
        disableUnreferencedPlugins: vi.fn().mockResolvedValue(successResult({ plugins: [] }))
      })
    });

    const [result, err] = await makePluginConfirmUC(deps)({ uniqueIds: [uniqueId] });

    expect(err).toBeNull();
    expect(result).toEqual({ confirmed: [uniqueId], failed: [] });
    expect(deps.pluginRuntimeManager.register).not.toHaveBeenCalled();
  });

  it('logs rollback errors when restoring confirmation fails after runtime registration failure', async () => {
    const appLogger = logger();
    const deps = makeDeps({
      pluginRepo: basePluginRepo({
        listActive: vi.fn().mockResolvedValue(successResult([])),
        getPluginById: vi.fn().mockResolvedValue(successResult({ info: plugin() })),
        confirmPlugin: vi
          .fn()
          .mockResolvedValue(successResult({ ...plugin(), replacedInstallationIds: ['old-inst'] })),
        rollbackPluginActivation: vi
          .fn()
          .mockResolvedValue(failureResult(reason('rollback failed')))
      }),
      pluginRuntimeManager: baseRuntimeManager({
        register: vi.fn().mockResolvedValue(failureResult(reason('register failed')))
      }),
      logger: appLogger
    });

    const [result, err] = await makePluginConfirmUC(deps)({
      uniqueIds: [uniqueId],
      restore: true
    });

    expect(err).toBeNull();
    expect(result?.failed).toHaveLength(1);
    expect(deps.pluginRepo.rollbackPluginActivation).toHaveBeenCalledWith({
      uniqueId,
      source: 'system',
      replacedInstallationIds: ['old-inst'],
      rollbackStatus: 'disabled'
    });
    expect(appLogger.error).toHaveBeenCalledWith(
      'Plugin Confirm Rollback Error',
      expect.objectContaining({ uniqueId })
    );
  });

  it('still records registration failure when rollbackPluginActivation is unavailable', async () => {
    const deps = makeDeps({
      pluginRepo: basePluginRepo({
        listActive: vi.fn().mockResolvedValue(successResult([])),
        confirmPlugin: vi.fn().mockResolvedValue(successResult(plugin())),
        rollbackPluginActivation: undefined
      }),
      pluginRuntimeManager: baseRuntimeManager({
        register: vi.fn().mockResolvedValue(failureResult(reason('register failed')))
      })
    });

    const [result, err] = await makePluginConfirmUC(deps)({ uniqueIds: [uniqueId] });

    expect(err).toBeNull();
    expect(result).toEqual({
      confirmed: [],
      failed: [
        {
          uniqueId,
          reason: { en: 'Failed to register confirmed plugin', 'zh-CN': '注册确认后的插件失败' }
        }
      ]
    });
  });

  it('logs expected 4xx runtime registration failures at warn level instead of error', async () => {
    const appLogger = logger();
    const deps = makeDeps({
      logger: appLogger,
      pluginRuntimeManager: baseRuntimeManager({
        register: vi
          .fn()
          .mockResolvedValue(failureResult(createError(TEST_NOT_FOUND_ERROR_CODE)))
      })
    });

    const [result, err] = await makePluginConfirmUC(deps)({ uniqueIds: [uniqueId] });

    expect(err).toBeNull();
    expect(result?.failed).toHaveLength(1);
    expect(appLogger.warn).toHaveBeenCalledWith(
      'Plugin Confirm Register Runtime Error',
      expect.objectContaining({
        uniqueId,
        error: expect.objectContaining({ code: TEST_NOT_FOUND_ERROR_CODE })
      })
    );
    expect(appLogger.warn).toHaveBeenCalledWith(
      'Plugin Confirm Error',
      expect.objectContaining({ uniqueId })
    );
    expect(appLogger.error).not.toHaveBeenCalled();
  });
});

describe('makePluginRegisterActiveUC', () => {
  it('returns failure when active plugins cannot be listed', async () => {
    const deps = {
      pluginRepo: basePluginRepo({
        listActive: vi.fn().mockResolvedValue(failureResult(reason('active failed')))
      }),
      pluginRuntimeManager: baseRuntimeManager(),
      logger: logger()
    };

    const [, err] = await makePluginRegisterActiveUC(deps)();

    expect(err?.reason.en).toBe('Failed to get active plugins');
  });

  it('registers only runnable active plugins', async () => {
    const deps = {
      pluginRepo: basePluginRepo({
        listActive: vi.fn().mockResolvedValue(successResult([nonRunnablePlugin(), plugin()]))
      }),
      pluginRuntimeManager: baseRuntimeManager({
        register: vi.fn().mockResolvedValue(successResult({}))
      }),
      logger: logger()
    };

    const [result, err] = await makePluginRegisterActiveUC(deps)();

    expect(err).toBeNull();
    expect(result).toBe('ok');
    expect(deps.pluginRuntimeManager.register).toHaveBeenCalledTimes(1);
    expect(deps.pluginRuntimeManager.register).toHaveBeenCalledWith(uniqueId);
  });

  it('registers active plugins with the configured concurrency', async () => {
    const activePlugins = ['plugin-a', 'plugin-b', 'plugin-c', 'plugin-d'].map((pluginId) =>
      plugin({ pluginId })
    );
    let activeRegistrations = 0;
    let maxActiveRegistrations = 0;
    const register = vi.fn(async () => {
      activeRegistrations += 1;
      maxActiveRegistrations = Math.max(maxActiveRegistrations, activeRegistrations);
      await new Promise((resolve) => setTimeout(resolve, 5));
      activeRegistrations -= 1;
      return successResult({});
    });
    const deps = {
      pluginRepo: basePluginRepo({
        listActive: vi.fn().mockResolvedValue(successResult(activePlugins))
      }),
      pluginRuntimeManager: baseRuntimeManager({ register }),
      logger: logger(),
      registerConcurrency: 2
    };

    const [result, err] = await makePluginRegisterActiveUC(deps)();

    expect(err).toBeNull();
    expect(result).toBe('ok');
    expect(register).toHaveBeenCalledTimes(activePlugins.length);
    expect(maxActiveRegistrations).toBe(2);
  });

  it('returns failure when registering an active plugin fails', async () => {
    const deps = {
      pluginRepo: basePluginRepo({
        listActive: vi.fn().mockResolvedValue(successResult([plugin()]))
      }),
      pluginRuntimeManager: baseRuntimeManager({
        register: vi.fn().mockResolvedValue(failureResult(reason('register failed')))
      }),
      logger: logger()
    };

    const [, err] = await makePluginRegisterActiveUC(deps)();

    expect(err?.reason.en).toBe('Failed to register active plugin');
  });

  it('waits for all registrations and summarizes multiple failures', async () => {
    const activePlugins = [plugin({ pluginId: 'failed-result' }), plugin({ pluginId: 'failed-throw' })];
    const register = vi.fn(async ({ pluginId }: PluginUniqueIdType) => {
      if (pluginId === 'failed-result') {
        return failureResult(reason('register failed'));
      }
      throw new Error('register threw');
    });
    const appLogger = logger();
    const deps = {
      pluginRepo: basePluginRepo({
        listActive: vi.fn().mockResolvedValue(successResult(activePlugins))
      }),
      pluginRuntimeManager: baseRuntimeManager({ register }),
      logger: appLogger,
      registerConcurrency: 2
    };

    const [result, err] = await makePluginRegisterActiveUC(deps)();

    expect(result).toBeNull();
    expect(err?.reason.en).toBe('Failed to register active plugin');
    expect(err?.data).toMatchObject({
      failures: expect.arrayContaining([
        expect.objectContaining({ uniqueId: expect.objectContaining({ pluginId: 'failed-result' }) }),
        expect.objectContaining({ uniqueId: expect.objectContaining({ pluginId: 'failed-throw' }) })
      ])
    });
    expect(appLogger.error).toHaveBeenCalledWith(
      'Plugin Register Active One Error',
      expect.objectContaining({
        uniqueId: expect.objectContaining({ pluginId: 'failed-throw' }),
        error: expect.objectContaining({
          name: 'Error',
          message: 'register threw',
          stack: expect.any(String)
        })
      })
    );
    expect(register).toHaveBeenCalledTimes(activePlugins.length);
  });

  it('falls back to sequential concurrency when registerConcurrency is not finite', async () => {
    const activePlugins = [plugin({ pluginId: 'plugin-a' }), plugin({ pluginId: 'plugin-b' })];
    let activeRegistrations = 0;
    let maxActiveRegistrations = 0;
    const register = vi.fn(async () => {
      activeRegistrations += 1;
      maxActiveRegistrations = Math.max(maxActiveRegistrations, activeRegistrations);
      await new Promise((resolve) => setTimeout(resolve, 5));
      activeRegistrations -= 1;
      return successResult({});
    });
    const deps = {
      pluginRepo: basePluginRepo({
        listActive: vi.fn().mockResolvedValue(successResult(activePlugins))
      }),
      pluginRuntimeManager: baseRuntimeManager({ register }),
      logger: logger(),
      registerConcurrency: Number.NaN
    };

    const [result, err] = await makePluginRegisterActiveUC(deps)();

    expect(err).toBeNull();
    expect(result).toBe('ok');
    expect(register).toHaveBeenCalledTimes(2);
    expect(maxActiveRegistrations).toBe(1);
  });

  it('logs expected 4xx registration failures at warn level instead of error', async () => {
    const appLogger = logger();
    const deps = {
      pluginRepo: basePluginRepo({
        listActive: vi.fn().mockResolvedValue(successResult([plugin()]))
      }),
      pluginRuntimeManager: baseRuntimeManager({
        register: vi
          .fn()
          .mockResolvedValue(failureResult(createError(TEST_NOT_FOUND_ERROR_CODE)))
      }),
      logger: appLogger
    };

    const [result, err] = await makePluginRegisterActiveUC(deps)();

    expect(result).toBeNull();
    expect(err?.reason.en).toBe('Failed to register active plugin');
    expect(appLogger.warn).toHaveBeenCalledWith(
      'Plugin Register Active One Error',
      expect.objectContaining({
        uniqueId,
        error: expect.objectContaining({ code: TEST_NOT_FOUND_ERROR_CODE })
      })
    );
    expect(appLogger.error).not.toHaveBeenCalled();
  });
});

describe('makePluginDeleteUC', () => {
  const input = {
    pluginId: uniqueId.pluginId,
    source: 'system',
    version: uniqueId.version
  };

  const makeDeps = (overrides: Record<string, unknown> = {}) => ({
    pluginRepo: basePluginRepo({
      deletePluginInstallation: vi
        .fn()
        .mockResolvedValue(successResult({ plugins: [{ plugin: plugin(), disabled: true }] }))
    }),
    pluginRuntimeManager: baseRuntimeManager({
      unregister: vi.fn().mockResolvedValue(successResult({}))
    }),
    logger: logger(),
    ...overrides
  });

  it('deletes the installed plugin from the requested source', async () => {
    const deps = makeDeps();

    const [result, err] = await makePluginDeleteUC(deps)(input);

    expect(err).toBeNull();
    expect(result).toEqual({});
    expect(deps.pluginRepo.deletePluginInstallation).toHaveBeenCalledWith(input);
    expect(deps.pluginRuntimeManager.unregister).toHaveBeenCalledWith(uniqueId, {
      source: input.source,
      fullyDisabled: true
    });
  });

  it('returns failure when plugin cannot be resolved', async () => {
    const deps = makeDeps({
      pluginRepo: basePluginRepo({
        deletePluginInstallation: vi.fn().mockResolvedValue(failureResult(reason('not found')))
      })
    });

    const [, err] = await makePluginDeleteUC(deps)(input);

    expect(err?.reason.en).toBe('Failed to delete plugin');
  });

  it('returns failure when deleting the installation fails', async () => {
    const deps = makeDeps({
      pluginRepo: basePluginRepo({
        deletePluginInstallation: vi.fn().mockResolvedValue(failureResult(reason('delete failed')))
      })
    });

    const [, err] = await makePluginDeleteUC(deps)(input);

    expect(err?.reason.en).toBe('Failed to delete plugin');
    expect(deps.pluginRuntimeManager.unregister).not.toHaveBeenCalled();
  });

  it('unregisters the deleted source runtime with fullyDisabled false when another source still references the plugin', async () => {
    const deps = makeDeps({
      pluginRepo: basePluginRepo({
        deletePluginInstallation: vi
          .fn()
          .mockResolvedValue(successResult({ plugins: [{ plugin: plugin(), disabled: false }] }))
      })
    });

    const [result, err] = await makePluginDeleteUC(deps)(input);

    expect(err).toBeNull();
    expect(result).toEqual({});
    expect(deps.pluginRuntimeManager.unregister).toHaveBeenCalledWith(uniqueId, {
      source: input.source,
      fullyDisabled: false
    });
  });

  it('logs unregister failures after disabling runnable plugins', async () => {
    const appLogger = logger();
    const deps = makeDeps({
      pluginRuntimeManager: baseRuntimeManager({
        unregister: vi.fn().mockResolvedValue(failureResult(reason('unregister failed')))
      }),
      logger: appLogger
    });

    const [result, err] = await makePluginDeleteUC(deps)(input);

    expect(err).toBeNull();
    expect(result).toEqual({});
    expect(appLogger.error).toHaveBeenCalledWith('Failed to unregister deleted plugin runtime', {
      pluginId: uniqueId.pluginId,
      source: input.source,
      disabled: true,
      version: uniqueId.version,
      etag: uniqueId.etag,
      error: expect.objectContaining({
        reason: reason('unregister failed')
      })
    });
  });

  it('logs unregister exceptions after disabling runnable plugins', async () => {
    const unregisterError = new Error('runtime cache missed');
    const appLogger = logger();
    const deps = makeDeps({
      pluginRuntimeManager: baseRuntimeManager({
        unregister: vi.fn().mockRejectedValue(unregisterError)
      }),
      logger: appLogger
    });

    const [result, err] = await makePluginDeleteUC(deps)(input);

    expect(err).toBeNull();
    expect(result).toEqual({});
    expect(appLogger.error).toHaveBeenCalledWith('Failed to unregister deleted plugin runtime', {
      pluginId: uniqueId.pluginId,
      source: input.source,
      disabled: true,
      version: uniqueId.version,
      etag: uniqueId.etag,
      error: expect.objectContaining({
        name: 'Error',
        message: 'runtime cache missed',
        stack: expect.any(String)
      })
    });
  });

  it('logs expected 404 unregister failures as warn instead of error', async () => {
    const appLogger = logger();
    const deps = makeDeps({
      pluginRuntimeManager: baseRuntimeManager({
        unregister: vi
          .fn()
          .mockResolvedValue(failureResult(createError(TEST_NOT_FOUND_ERROR_CODE)))
      }),
      logger: appLogger
    });

    const [result, err] = await makePluginDeleteUC(deps)(input);

    expect(err).toBeNull();
    expect(result).toEqual({});
    expect(appLogger.warn).toHaveBeenCalledWith(
      'Failed to unregister deleted plugin runtime',
      expect.objectContaining({
        pluginId: uniqueId.pluginId,
        source: input.source,
        version: uniqueId.version,
        etag: uniqueId.etag,
        error: expect.objectContaining({
          code: TEST_NOT_FOUND_ERROR_CODE
        })
      })
    );
    expect(appLogger.error).not.toHaveBeenCalled();
  });

  it('does not unregister non-runnable plugins', async () => {
    const deps = makeDeps({
      pluginRepo: basePluginRepo({
        deletePluginInstallation: vi
          .fn()
          .mockResolvedValue(
            successResult({ plugins: [{ plugin: nonRunnablePlugin(), disabled: true }] })
          )
      })
    });

    const [result, err] = await makePluginDeleteUC(deps)(input);

    expect(err).toBeNull();
    expect(result).toEqual({});
    expect(deps.pluginRuntimeManager.unregister).not.toHaveBeenCalled();
  });

  it('unregisters every unreferenced runtime when deleting all versions', async () => {
    const secondPlugin = plugin({ version: '2.0.0', etag: 'etag-b' });
    const deps = makeDeps({
      pluginRepo: basePluginRepo({
        deletePluginInstallation: vi.fn().mockResolvedValue(
          successResult({
            plugins: [
              { plugin: plugin(), disabled: true },
              { plugin: secondPlugin, disabled: true }
            ]
          })
        )
      })
    });

    const [result, err] = await makePluginDeleteUC(deps)({
      pluginId: uniqueId.pluginId,
      source: 'team-a',
      scope: 'allVersions'
    });

    expect(err).toBeNull();
    expect(result).toEqual({});
    expect(deps.pluginRuntimeManager.unregister).toHaveBeenCalledTimes(2);
    expect(deps.pluginRuntimeManager.unregister).toHaveBeenNthCalledWith(1, uniqueId, {
      source: 'team-a',
      fullyDisabled: true
    });
    expect(deps.pluginRuntimeManager.unregister).toHaveBeenNthCalledWith(
      2,
      {
        pluginId: secondPlugin.pluginId,
        version: secondPlugin.version,
        etag: secondPlugin.etag
      },
      {
        source: 'team-a',
        fullyDisabled: true
      }
    );
  });
});

describe('plugin replacement helpers', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('filters active plugins that match plugin id and version but use another etag', async () => {
    const repo = basePluginRepo({
      listActive: vi
        .fn()
        .mockResolvedValue(
          successResult([
            plugin({ etag: 'old' }),
            plugin(),
            plugin({ pluginId: 'other', etag: 'old' }),
            plugin({ version: '2.0.0', etag: 'old' })
          ])
        )
    });

    const [replaced, err] = await listReplacedActivePlugins(repo, uniqueId);

    expect(err).toBeNull();
    expect(replaced).toEqual([plugin({ etag: 'old' })]);
  });

  it('returns failure when active plugin listing fails', async () => {
    const repo = basePluginRepo({
      listActive: vi.fn().mockResolvedValue(failureResult(reason('active failed')))
    });

    const [, err] = await listReplacedActivePlugins(repo, uniqueId);

    expect(err?.reason.en).toBe('Failed to get active plugins');
  });

  it('returns failure when replaced plugins cannot be disabled', async () => {
    const appLogger = logger();
    const deps = {
      pluginRepo: basePluginRepo({
        disableUnreferencedPlugins: vi
          .fn()
          .mockResolvedValue(failureResult(reason('disable failed')))
      }),
      pluginRuntimeManager: baseRuntimeManager(),
      logger: appLogger,
      replacedPlugins: [plugin({ etag: 'old' })]
    };

    const [, err] = await disableAndUnregisterReplacedPlugins(deps);

    expect(err?.reason.en).toBe('Failed to disable replaced plugins');
    expect(appLogger.error).toHaveBeenCalledWith(
      'Plugin Replace Active Disable Error',
      expect.objectContaining({
        replacedPluginIds: [{ ...uniqueId, etag: 'old' }],
        error: expect.objectContaining({
          reason: {
            en: 'Failed to disable replaced plugins',
            'zh-CN': '禁用被替换插件失败'
          },
          message: 'Failed to disable replaced plugins',
          error: expect.objectContaining({
            message: 'Failed to disable replaced plugins',
            cause: expect.objectContaining({
              message: 'disable failed'
            })
          })
        })
      })
    );
  });

  it('logs unregister failures and still completes replacement cleanup', async () => {
    const appLogger = logger();
    const deps = {
      pluginRepo: basePluginRepo({
        disableUnreferencedPlugins: vi.fn().mockResolvedValue(
          successResult({
            plugins: [
              { ...uniqueId, etag: 'old-a' },
              { ...uniqueId, etag: 'old-b' },
              { ...uniqueId, etag: 'old-c' },
              { ...uniqueId, etag: 'old-flow' }
            ]
          })
        )
      }),
      pluginRuntimeManager: baseRuntimeManager({
        unregister: vi
          .fn()
          .mockResolvedValueOnce(failureResult(reason('unregister failed')))
          .mockRejectedValueOnce(new Error('boom'))
          .mockResolvedValueOnce(successResult({}))
      }),
      logger: appLogger,
      replacedPlugins: [
        plugin({ etag: 'old-a' }),
        plugin({ etag: 'old-b' }),
        plugin({ etag: 'old-c' }),
        nonRunnablePlugin({ etag: 'old-flow' })
      ]
    };

    const [result, err] = await disableAndUnregisterReplacedPlugins(deps);

    expect(err).toBeNull();
    expect(result).toEqual({});
    expect(deps.pluginRuntimeManager.unregister).toHaveBeenCalledTimes(3);
    expect(appLogger.error).toHaveBeenCalledTimes(2);
  });

  it('does not unregister replaced runtimes that are still referenced by another source', async () => {
    const deps = {
      pluginRepo: basePluginRepo({
        disableUnreferencedPlugins: vi.fn().mockResolvedValue(
          successResult({
            plugins: [{ ...uniqueId, etag: 'old-a' }]
          })
        )
      }),
      pluginRuntimeManager: baseRuntimeManager({
        unregister: vi.fn().mockResolvedValue(successResult({}))
      }),
      logger: logger(),
      replacedPlugins: [plugin({ etag: 'old-a' }), plugin({ etag: 'old-b' })]
    };

    const [result, err] = await disableAndUnregisterReplacedPlugins(deps);

    expect(err).toBeNull();
    expect(result).toEqual({});
    expect(deps.pluginRuntimeManager.unregister).toHaveBeenCalledTimes(1);
    expect(deps.pluginRuntimeManager.unregister).toHaveBeenCalledWith(
      { ...uniqueId, etag: 'old-a' },
      { replacementUniqueId: undefined }
    );
  });

  it('handles missing disabled plugin list when unregistering replaced plugins', async () => {
    const deps = {
      pluginRepo: basePluginRepo({
        disableUnreferencedPlugins: vi.fn().mockResolvedValue(successResult(null))
      }),
      pluginRuntimeManager: baseRuntimeManager({
        unregister: vi.fn().mockResolvedValue(successResult({}))
      }),
      logger: logger(),
      replacedPlugins: [plugin({ etag: 'old-a' })]
    };

    const [result, err] = await disableAndUnregisterReplacedPlugins(deps);

    expect(err).toBeNull();
    expect(result).toEqual({});
    expect(deps.pluginRuntimeManager.unregister).not.toHaveBeenCalled();
  });
});

describe('logUsecaseNestedError', () => {
  it('serializes thrown errors and redacts sensitive fields in context and error data', () => {
    const appLogger = logger();
    const thrown = createError(TEST_NOT_FOUND_ERROR_CODE, {
      data: {
        apiKey: 'secret-api-key',
        pluginId: 'plugin-a'
      }
    });

    logUsecaseNestedError(appLogger, 'Nested Expected Error', thrown, {
      dbPassword: 'secret-db-password',
      pluginId: 'plugin-a'
    });

    expect(appLogger.warn).toHaveBeenCalledWith('Nested Expected Error', {
      dbPassword: '[redacted]',
      pluginId: 'plugin-a',
      error: expect.objectContaining({
        name: 'RegisteredError',
        code: TEST_NOT_FOUND_ERROR_CODE,
        stack: expect.any(String),
        data: {
          apiKey: '[redacted]',
          pluginId: 'plugin-a'
        }
      })
    });
    expect(appLogger.error).not.toHaveBeenCalled();

    const unexpected = new Error('boom');
    logUsecaseNestedError(appLogger, 'Nested Unexpected Error', unexpected, {
      connectionString: 'postgres://user:pass@localhost/db',
      pluginId: 'plugin-a'
    });

    expect(appLogger.error).toHaveBeenCalledWith('Nested Unexpected Error', {
      connectionString: '[redacted]',
      pluginId: 'plugin-a',
      error: expect.objectContaining({
        name: 'Error',
        message: 'boom',
        stack: expect.any(String)
      })
    });
  });
});
