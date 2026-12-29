import { Readable } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import type { ToolType } from '@domain/entities/tool.entity';
import type { PluginPKGFilePort } from '@domain/ports/plugin/plugin-pkg-file.port';
import type { PluginRepoPort } from '@domain/ports/plugin/plugin-repo.port';
import type { PluginRuntimeManagerPort } from '@domain/ports/plugin/plugin-runtime-manager.port';
import type { URLFileFetcherPort } from '@domain/ports/url-file-fetcher.port';
import type { PkgContentFileObjects } from '@domain/value-objects/file/pkg-file.vo';
import { failureResult, successResult } from '@domain/value-objects/result.vo';
import type { UsecaseLogger } from '@usecase/logger.port';

import { makePluginConfirmUC } from './plugin-confirm.uc';
import { makePluginInstallUC } from './plugin-install.uc';
import { makePluginRegisterActiveUC } from './plugin-register-active.uc';
import { removeIncompatibleActivePluginVersions } from './plugin-replace-active';
import { makePluginUploadUC } from './plugin-upload.uc';

const createLogger = (): UsecaseLogger => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn()
});

const createToolPlugin = (overrides: Partial<ToolType> = {}): ToolType => ({
  pluginId: 'demo-tool',
  version: '2.0.0',
  etag: 'abc12345',
  type: 'tool',
  name: { en: 'Demo', 'zh-CN': '示例' },
  icon: 'https://example.com/logo.svg',
  description: { en: 'Demo tool', 'zh-CN': '示例工具' },
  secretSchema: {},
  inputSchema: {},
  outputSchema: {},
  ...overrides
});

describe('plugin engine compatibility enforcement in usecases', () => {
  it('blocks incompatible plugin in makePluginInstallUC before persistence', async () => {
    const plugin = createToolPlugin({ engines: { pluginServer: '>=1.4.0' } });
    const urlFileFetcher = {
      getFileStream: vi.fn().mockResolvedValue(successResult(Readable.from([Buffer.from('pkg')])))
    } as unknown as URLFileFetcherPort;
    const pluginPKGFileResolver = {
      parsePluginPkg: vi.fn().mockResolvedValue(
        successResult({
          info: plugin,
          files: {} as PkgContentFileObjects
        })
      )
    } as unknown as PluginPKGFilePort;
    const pluginRepo = {
      listActive: vi.fn().mockResolvedValue(successResult([])),
      createPlugin: vi.fn()
    } as unknown as PluginRepoPort;
    const pluginRuntimeManager = {
      register: vi.fn()
    } as unknown as PluginRuntimeManagerPort;

    const [result, err] = await makePluginInstallUC({
      urlFileFetcher,
      pluginPKGFileResolver,
      pluginRepo,
      pluginRuntimeManager,
      logger: createLogger(),
      serverVersion: '1.3.2'
    })({
      urls: ['https://example.com/demo-tool.pkg']
    });

    expect(err).toBeNull();
    expect(result?.installed).toEqual([]);
    expect(result?.failed).toHaveLength(1);
    expect(result?.failed?.[0]?.reason.en).toContain('>=1.4.0');
    expect(result?.failed?.[0]?.reason.en).toContain('1.3.2');
    expect(pluginRepo.createPlugin).not.toHaveBeenCalled();
    expect(pluginRuntimeManager.register).not.toHaveBeenCalled();
  });

  it('blocks incompatible plugin in makePluginUploadUC before creating pending record', async () => {
    const plugin = createToolPlugin({ engines: { pluginServer: '>=1.4.0' } });
    const pluginPKGFileResolver = {
      parsePluginPkg: vi.fn().mockResolvedValue(
        successResult({
          info: plugin,
          files: {} as PkgContentFileObjects
        })
      )
    } as unknown as PluginPKGFilePort;
    const pluginRepo = {
      getPendingPluginIds: vi.fn().mockResolvedValue(successResult([])),
      createPlugin: vi.fn()
    } as unknown as PluginRepoPort;

    const [result, err] = await makePluginUploadUC({
      pluginPKGFileResolver,
      pluginRepo,
      logger: createLogger(),
      serverVersion: '1.3.2'
    })({
      files: [{ file: Readable.from([Buffer.from('pkg')]), fileName: 'demo-tool.pkg' }]
    });

    expect(err).toBeNull();
    expect(result?.plugins).toEqual([]);
    expect(result?.failed).toHaveLength(1);
    expect(result?.failed?.[0]?.reason['zh-CN']).toContain('>=1.4.0');
    expect(pluginRepo.createPlugin).not.toHaveBeenCalled();
  });

  it('blocks incompatible plugin on restore in makePluginConfirmUC before mutating state or fetching index.js', async () => {
    const plugin = createToolPlugin({ engines: { pluginServer: '>=1.4.0' } });
    const uniqueId = { pluginId: plugin.pluginId, version: plugin.version, etag: plugin.etag };
    const pluginRepo = {
      listActive: vi.fn().mockResolvedValue(successResult([])),
      getPluginMetaById: vi.fn().mockResolvedValue(successResult(plugin)),
      getPluginById: vi.fn(),
      confirmPlugin: vi.fn()
    } as unknown as PluginRepoPort;
    const pluginRuntimeManager = {
      register: vi.fn()
    } as unknown as PluginRuntimeManagerPort;

    const [result, err] = await makePluginConfirmUC({
      pluginRepo,
      pluginRuntimeManager,
      logger: createLogger(),
      serverVersion: '1.3.2'
    })({
      uniqueIds: [uniqueId],
      restore: true
    });

    expect(err).toBeNull();
    expect(result?.confirmed).toEqual([]);
    expect(result?.failed).toHaveLength(1);
    expect(result?.failed[0]?.reason.en).toContain('>=1.4.0');
    expect(pluginRepo.getPluginMetaById).toHaveBeenCalledWith(uniqueId);
    expect(pluginRepo.getPluginById).not.toHaveBeenCalled();
    expect(pluginRepo.confirmPlugin).not.toHaveBeenCalled();
    expect(pluginRuntimeManager.register).not.toHaveBeenCalled();
  });

  it('blocks incompatible pending confirm before mutating DB or fetching index.js after server downgrade', async () => {
    const plugin = createToolPlugin({ engines: { pluginServer: '>=1.4.0' } });
    const uniqueId = { pluginId: plugin.pluginId, version: plugin.version, etag: plugin.etag };
    const pluginRepo = {
      listActive: vi.fn().mockResolvedValue(successResult([])),
      getPluginMetaById: vi.fn().mockResolvedValue(successResult(plugin)),
      getPluginById: vi.fn(),
      confirmPlugin: vi.fn(),
      rollbackPluginActivation: vi.fn()
    } as unknown as PluginRepoPort;
    const pluginRuntimeManager = {
      register: vi.fn()
    } as unknown as PluginRuntimeManagerPort;

    const [result, err] = await makePluginConfirmUC({
      pluginRepo,
      pluginRuntimeManager,
      logger: createLogger(),
      serverVersion: '1.3.2'
    })({
      uniqueIds: [uniqueId]
    });

    expect(err).toBeNull();
    expect(result?.confirmed).toEqual([]);
    expect(result?.failed).toHaveLength(1);
    expect(result?.failed[0]?.reason.en).toContain('>=1.4.0');
    expect(pluginRepo.getPluginMetaById).toHaveBeenCalledWith(uniqueId);
    expect(pluginRepo.getPluginById).not.toHaveBeenCalled();
    expect(pluginRepo.confirmPlugin).not.toHaveBeenCalled();
    expect(pluginRepo.rollbackPluginActivation).not.toHaveBeenCalled();
    expect(pluginRuntimeManager.register).not.toHaveBeenCalled();
  });

  it('fails closed without calling confirmPlugin when getPluginMetaById errors during pending confirm', async () => {
    const plugin = createToolPlugin({ engines: { pluginServer: '>=1.4.0' } });
    const uniqueId = { pluginId: plugin.pluginId, version: plugin.version, etag: plugin.etag };
    const pluginRepo = {
      listActive: vi.fn().mockResolvedValue(successResult([])),
      getPluginMetaById: vi.fn().mockResolvedValue(
        failureResult({ en: 'Failed to read plugin', 'zh-CN': '读取插件失败' })
      ),
      getPluginById: vi.fn(),
      confirmPlugin: vi.fn()
    } as unknown as PluginRepoPort;
    const pluginRuntimeManager = {
      register: vi.fn()
    } as unknown as PluginRuntimeManagerPort;

    const [result, err] = await makePluginConfirmUC({
      pluginRepo,
      pluginRuntimeManager,
      logger: createLogger(),
      serverVersion: '1.3.2'
    })({
      uniqueIds: [uniqueId]
    });

    expect(err).toBeNull();
    expect(result?.confirmed).toEqual([]);
    expect(result?.failed).toHaveLength(1);
    expect(result?.failed[0]?.reason.en).toBe('Failed to read plugin');
    expect(pluginRepo.getPluginById).not.toHaveBeenCalled();
    expect(pluginRepo.confirmPlugin).not.toHaveBeenCalled();
    expect(pluginRuntimeManager.register).not.toHaveBeenCalled();
  });

  it('skips incompatible active plugins with error log on startup without blocking compatible ones', async () => {
    const incompatible = createToolPlugin({
      pluginId: 'new-tool',
      version: '2.0.0',
      etag: 'new11111',
      engines: { pluginServer: '>=1.5.0' }
    });
    const compatible = createToolPlugin({
      pluginId: 'old-tool',
      version: '1.0.0',
      etag: 'old11111',
      engines: { pluginServer: '>=1.3.0' }
    });
    const logger = createLogger();
    const pluginRepo = {
      listActive: vi.fn().mockResolvedValue(successResult([incompatible, compatible]))
    } as unknown as PluginRepoPort;
    const pluginRuntimeManager = {
      register: vi.fn().mockResolvedValue(successResult({}))
    } as unknown as PluginRuntimeManagerPort;

    const [result, err] = await makePluginRegisterActiveUC({
      pluginRepo,
      pluginRuntimeManager,
      logger,
      serverVersion: '1.4.0'
    })();

    expect(err).toBeNull();
    expect(result).toBe('ok');
    expect(pluginRuntimeManager.register).toHaveBeenCalledTimes(1);
    expect(pluginRuntimeManager.register).toHaveBeenCalledWith({
      pluginId: 'old-tool',
      version: '1.0.0',
      etag: 'old11111'
    });
    expect(logger.error).toHaveBeenCalledWith(
      'Skip registering incompatible active plugin',
      expect.objectContaining({
        required: '>=1.5.0',
        currentServerVersion: '1.4.0'
      })
    );
  });

  it('automatically removes incompatible active versions for the same source on install while preserving compatible multi-version coexistence', async () => {
    const incomingCompat = createToolPlugin({
      pluginId: 'demo-tool',
      version: '1.0.0',
      etag: 'compat01',
      engines: { pluginServer: '>=1.3.0' }
    });
    const existingCompat = createToolPlugin({
      pluginId: 'demo-tool',
      version: '1.1.0',
      etag: 'compat02',
      engines: { pluginServer: '>=1.3.0' }
    });
    const existingIncompatSameSource = createToolPlugin({
      pluginId: 'demo-tool',
      version: '2.0.0',
      etag: 'high0001',
      engines: { pluginServer: '>=1.5.0' }
    });
    const existingIncompatOtherSource = createToolPlugin({
      pluginId: 'demo-tool',
      version: '3.0.0',
      etag: 'high0002',
      engines: { pluginServer: '>=2.0.0' }
    });

    const urlFileFetcher = {
      getFileStream: vi.fn().mockResolvedValue(successResult(Readable.from([Buffer.from('pkg')])))
    } as unknown as URLFileFetcherPort;
    const pluginPKGFileResolver = {
      parsePluginPkg: vi.fn().mockResolvedValue(
        successResult({
          info: incomingCompat,
          files: {} as PkgContentFileObjects
        })
      )
    } as unknown as PluginPKGFilePort;
    const pluginRepo = {
      listActive: vi
        .fn()
        .mockResolvedValue(
          successResult([existingCompat, existingIncompatSameSource, existingIncompatOtherSource])
        ),
      createPlugin: vi.fn().mockResolvedValue(
        successResult({
          runtimeRegistrationRequired: true
        })
      ),
      disableUnreferencedPlugins: vi.fn().mockResolvedValue(successResult({ plugins: [] })),
      listVersions: vi.fn().mockResolvedValue(
        successResult([
          { version: '2.0.0' },
          { version: '1.1.0' },
          { version: '1.0.0' }
        ])
      ),
      deletePluginInstallation: vi.fn().mockResolvedValue(
        successResult({
          plugins: [{ plugin: existingIncompatSameSource, disabled: true }]
        })
      )
    } as unknown as PluginRepoPort;
    const pluginRuntimeManager = {
      register: vi.fn().mockResolvedValue(successResult({})),
      unregister: vi.fn().mockResolvedValue(successResult({}))
    } as unknown as PluginRuntimeManagerPort;

    const [result, err] = await makePluginInstallUC({
      urlFileFetcher,
      pluginPKGFileResolver,
      pluginRepo,
      pluginRuntimeManager,
      logger: createLogger(),
      serverVersion: '1.3.2'
    })({
      urls: ['https://example.com/demo-tool-1.0.0.pkg'],
      source: 'system'
    });

    expect(err).toBeNull();
    expect(result?.installed).toEqual([
      { pluginId: 'demo-tool', version: '1.0.0', etag: 'compat01' }
    ]);
    expect(result?.failed).toBeUndefined();
    expect(pluginRepo.listVersions).toHaveBeenCalledWith({
      pluginId: 'demo-tool',
      source: 'system'
    });
    // 仅删除当前 source 下不兼容的 2.0.0；保留兼容的 1.1.0（多版本共存）且不碰仅存在于其他 source 的 3.0.0
    expect(pluginRepo.deletePluginInstallation).toHaveBeenCalledTimes(1);
    expect(pluginRepo.deletePluginInstallation).toHaveBeenCalledWith({
      pluginId: 'demo-tool',
      source: 'system',
      version: '2.0.0',
      scope: 'version'
    });
    expect(pluginRuntimeManager.unregister).toHaveBeenCalledWith({
      pluginId: 'demo-tool',
      version: '2.0.0',
      etag: 'high0001'
    });
  });

  it('removes incompatible active versions even on idempotent confirm when target compatible version is already active', async () => {
    const targetCompat = createToolPlugin({
      pluginId: 'demo-tool',
      version: '1.0.0',
      etag: 'compat01',
      engines: { pluginServer: '>=1.3.0' }
    });
    const existingIncompat = createToolPlugin({
      pluginId: 'demo-tool',
      version: '2.0.0',
      etag: 'high0001',
      engines: { pluginServer: '>=1.5.0' }
    });
    const uniqueId = {
      pluginId: targetCompat.pluginId,
      version: targetCompat.version,
      etag: targetCompat.etag
    };

    const pluginRepo = {
      listActive: vi.fn().mockResolvedValue(successResult([targetCompat, existingIncompat])),
      getPluginMetaById: vi.fn().mockResolvedValue(successResult(targetCompat)),
      confirmPlugin: vi.fn().mockResolvedValue(
        successResult({
          ...targetCompat,
          idempotent: true,
          runtimeRegistrationRequired: false
        })
      ),
      listVersions: vi.fn().mockResolvedValue(
        successResult([{ version: '2.0.0' }, { version: '1.0.0' }])
      ),
      deletePluginInstallation: vi.fn().mockResolvedValue(
        successResult({
          plugins: [{ plugin: existingIncompat, disabled: false }]
        })
      )
    } as unknown as PluginRepoPort;
    const pluginRuntimeManager = {
      register: vi.fn(),
      unregister: vi.fn()
    } as unknown as PluginRuntimeManagerPort;

    const [result, err] = await makePluginConfirmUC({
      pluginRepo,
      pluginRuntimeManager,
      logger: createLogger(),
      serverVersion: '1.3.2'
    })({
      uniqueIds: [uniqueId],
      source: 'teamId:team-1'
    });

    expect(err).toBeNull();
    expect(result?.confirmed).toEqual([uniqueId]);
    expect(result?.failed).toEqual([]);
    expect(pluginRepo.deletePluginInstallation).toHaveBeenCalledWith({
      pluginId: 'demo-tool',
      source: 'teamId:team-1',
      version: '2.0.0',
      scope: 'version'
    });
    // disabled 为 false（尚有其他 source 引用）时不应注销全局 runtime
    expect(pluginRuntimeManager.unregister).not.toHaveBeenCalled();
  });

  it('skips wrapped Plugin not found cause errors on concurrent incompatible version removal while failing on other delete errors', async () => {
    const remainingIncompat = createToolPlugin({
      pluginId: 'demo-tool',
      version: '2.1.0',
      etag: 'high0002',
      engines: { pluginServer: '>=1.6.0' }
    });
    const wrappedNotFoundResult = failureResult(
      {
        en: 'Failed to delete plugin installation',
        'zh-CN': '删除插件安装关系失败'
      },
      new Error('Plugin not found')
    );

    const pluginRepo = {
      listVersions: vi
        .fn()
        .mockResolvedValue(successResult([{ version: '2.0.0' }, { version: '2.1.0' }])),
      deletePluginInstallation: vi
        .fn()
        .mockResolvedValueOnce(wrappedNotFoundResult)
        .mockResolvedValueOnce(
          successResult({
            plugins: [{ plugin: remainingIncompat, disabled: true }]
          })
        )
    } as unknown as PluginRepoPort;
    const pluginRuntimeManager = {
      unregister: vi.fn().mockResolvedValue(successResult({}))
    } as unknown as PluginRuntimeManagerPort;

    const [okResult, okErr] = await removeIncompatibleActivePluginVersions({
      pluginRepo,
      pluginRuntimeManager,
      logger: createLogger(),
      pluginId: 'demo-tool',
      source: 'system',
      incompatibleVersions: ['2.0.0', '2.1.0'],
      serverVersion: '1.3.2'
    });

    expect(okErr).toBeNull();
    expect(okResult).toEqual({ removedVersions: ['2.1.0'] });
    expect(pluginRepo.deletePluginInstallation).toHaveBeenCalledTimes(2);
    expect(pluginRuntimeManager.unregister).toHaveBeenCalledTimes(1);
    expect(pluginRuntimeManager.unregister).toHaveBeenCalledWith({
      pluginId: 'demo-tool',
      version: '2.1.0',
      etag: 'high0002'
    });

    // 非 Plugin not found 的包装错误不得被静默吞掉
    const wrappedDbErrorResult = failureResult(
      {
        en: 'Failed to delete plugin installation',
        'zh-CN': '删除插件安装关系失败'
      },
      new Error('Mongo write timeout')
    );
    const failingRepo = {
      listVersions: vi.fn().mockResolvedValue(successResult([{ version: '2.0.0' }])),
      deletePluginInstallation: vi.fn().mockResolvedValueOnce(wrappedDbErrorResult)
    } as unknown as PluginRepoPort;

    const [failResult, failErr] = await removeIncompatibleActivePluginVersions({
      pluginRepo: failingRepo,
      pluginRuntimeManager,
      logger: createLogger(),
      pluginId: 'demo-tool',
      source: 'system',
      incompatibleVersions: ['2.0.0'],
      serverVersion: '1.3.2'
    });

    expect(failResult).toBeNull();
    expect(failErr?.reason.en).toContain('Failed to remove incompatible plugin version');
  });
});
