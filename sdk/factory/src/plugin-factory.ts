import type { PluginTypeType } from '@domain/entities/plugin-base.entity';
import {
  PluginRuntimeModeEnum,
  type PluginRuntimeModeType
} from '@domain/value-objects/plugin.vo';
import { createCurrentProcessPluginChannel } from '@infrastructure/plugin/plugin-runtime/drivers/channel/ipc';
import {
  PluginChannelClientMethod,
  type PluginChannelHandlerResult,
  PluginChannelHostMethod,
  type PluginChannelRequestContext
} from '@infrastructure/plugin/plugin-runtime/ports/channel';
import { getErrText } from '@shared/utils/err';

import { configurePluginProxy } from './proxy';
import {
  LOCAL_DEBUG_RUNTIME_GLOBAL_KEY,
  type LocalDebugRuntimeLike,
  PLUGIN_BUILD_GUARD_GLOBAL_KEY,
  type PluginRuntimeChannel
} from './runtime-channel.type';

export { PLUGIN_BUILD_GUARD_GLOBAL_KEY };

export type PluginAppState<TStartup = undefined> = Readonly<TStartup>;

export type PluginAppStateField<TStartup = undefined> = 0 extends 1 & TStartup
  ? { appState: any }
  : [TStartup] extends [undefined]
    ? { appState?: undefined }
    : { appState: PluginAppState<TStartup> };

export type PluginStartupFn<TStartup = undefined> = () => TStartup | Promise<TStartup>;

export type PluginShutdownFn<TStartup = undefined> = (
  appState: PluginAppState<TStartup>
) => void | Promise<void>;

export type PluginLifecycleHooks<TStartup = undefined> = {
  startup?: PluginStartupFn<TStartup>;
  shutdown?: PluginShutdownFn<TStartup>;
};

export function isPluginBuildMode(): boolean {
  const store = globalThis as typeof globalThis & {
    [PLUGIN_BUILD_GUARD_GLOBAL_KEY]?: boolean;
  };
  return store[PLUGIN_BUILD_GUARD_GLOBAL_KEY] === true;
}

/**
 * Plugin 侧基类，管理生命周期（startup、ready 信号、shutdown 与信号处理）。
 * 不要直接实例化这个类，而是继承它来创建具体的 PluginFactory
 */
export abstract class PluginFactory<TStartup = undefined> {
  private channel: PluginRuntimeChannel | undefined;
  private readonly lifecycle: PluginLifecycleHooks<TStartup>;
  private appState: PluginAppState<TStartup> = undefined as unknown as PluginAppState<TStartup>;
  private startupCompleted = false;
  private shuttingDown = false;
  private shutdownPromise: Promise<void> | undefined;
  private sigtermHandler: (() => void) | undefined;
  private unregisterCloseHandler: (() => void) | undefined;

  /** 该 factory 声明的插件类型，用于构建产物的 manifest.json 与调试会话 */
  public abstract getPluginType(): PluginTypeType;

  protected getChannel() {
    if (!this.channel) {
      throw new Error('Channel is not initialized yet.');
    }
    return this.channel;
  }

  protected getAppState(): PluginAppState<TStartup> {
    return this.appState;
  }

  protected mode: PluginRuntimeModeType | 'dev' | undefined;

  private checkRuntimeMode() {
    if (isPluginBuildMode()) {
      this.mode = undefined;
      return;
    }
    if (process.env.RUNTIME_MODE === PluginRuntimeModeEnum.localPool) {
      this.mode = PluginRuntimeModeEnum.localPool;
      return;
    }
    if (process.env.RUNTIME_MODE === 'dev') {
      this.mode = 'dev';
      return;
    }
    this.mode = undefined;
  }

  protected handleHostRequest(
    _msg: PluginChannelRequestContext<'client', typeof PluginChannelHostMethod.request>
  ): Promise<PluginChannelHandlerResult> | PluginChannelHandlerResult {
    return undefined;
  }

  protected runShutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.shutdownPromise) {
      return this.shutdownPromise;
    }

    this.shutdownPromise = (async () => {
      try {
        if (!this.startupCompleted || !this.lifecycle.shutdown) {
          return;
        }
        await this.lifecycle.shutdown(this.appState);
      } finally {
        this.unregisterSigtermHandler();
        this.unregisterCloseHandler?.();
        this.unregisterCloseHandler = undefined;
      }
    })();

    return this.shutdownPromise;
  }

  private registerSigtermHandler() {
    if (this.sigtermHandler) {
      return;
    }
    this.sigtermHandler = () => {
      void this.runShutdown().then(
        () => {
          process.exit(0);
        },
        () => {
          process.exit(1);
        }
      );
    };
    process.on('SIGTERM', this.sigtermHandler);
  }

  private unregisterSigtermHandler() {
    if (!this.sigtermHandler) {
      return;
    }
    process.off('SIGTERM', this.sigtermHandler);
    this.sigtermHandler = undefined;
  }

  private attachChannelRequestHandler() {
    const channel = this.getChannel();
    channel.setRequestHandler?.(async (msg) => {
      if (msg.method === PluginChannelHostMethod.ping) {
        return {
          timestamp: msg.params.timestamp,
          receivedAt: Date.now()
        };
      }
      if (msg.method === PluginChannelHostMethod.shutdown) {
        try {
          await this.runShutdown();
          return {
            accepted: true
          };
        } catch (error) {
          return {
            accepted: false,
            message: getErrText(error, 'Plugin shutdown failed')
          };
        }
      }
      if (msg.method === PluginChannelHostMethod.request) {
        return this.handleHostRequest(msg);
      }
      return;
    });
  }

  private async runStartupAndNotifyReady(): Promise<void> {
    const mode = this.mode;
    if (!mode) {
      return;
    }

    try {
      if (this.lifecycle.startup) {
        const state = await this.lifecycle.startup();
        this.appState = state as PluginAppState<TStartup>;
      }
      this.startupCompleted = true;

      if (this.shuttingDown) {
        return;
      }

      await this.getChannel().notify(PluginChannelClientMethod.ready, {
        pid: process.pid,
        runtimeMode: mode,
        startedAt: Date.now()
      });
    } catch (error) {
      this.unregisterSigtermHandler();
      this.unregisterCloseHandler?.();
      this.unregisterCloseHandler = undefined;

      const message = getErrText(error, 'Plugin startup failed');
      try {
        await this.getChannel().notify(PluginChannelClientMethod.fail, {
          reason: 'startup',
          error: {
            code: 'PLUGIN_STARTUP_FAILED',
            message
          },
          timestamp: Date.now()
        });
      } catch {
        // Ignore secondary notify failure while reporting startup failure.
      }

      if (mode === PluginRuntimeModeEnum.localPool) {
        process.exit(1);
      }
    }
  }

  protected init() {
    if (isPluginBuildMode()) {
      this.mode = undefined;
      return;
    }

    this.checkRuntimeMode();
    configurePluginProxy();

    if (!this.mode) {
      return;
    }

    if (this.mode === PluginRuntimeModeEnum.localPool) {
      const defaultTimeoutMs = resolvePluginIpcTimeoutMs();
      this.channel = createCurrentProcessPluginChannel(
        defaultTimeoutMs !== undefined ? { defaultTimeoutMs } : undefined
      );
      this.registerSigtermHandler();
    } else if (this.mode === 'dev') {
      this.channel = getCurrentLocalDebugRuntime().pluginChannel;
    }

    this.unregisterCloseHandler = this.channel?.onClose?.(() => {
      this.unregisterSigtermHandler();
    });

    this.attachChannelRequestHandler();

    setImmediate(() => {
      void this.runStartupAndNotifyReady();
    });
  }

  protected constructor(lifecycle: PluginLifecycleHooks<TStartup> = {}) {
    this.lifecycle = lifecycle;
    this.init();
  }
}

export function resolvePluginIpcTimeoutMs(
  raw: string | undefined = process.env.PLUGIN_IPC_TIMEOUT_MS
): number | undefined {
  if (!raw) {
    return undefined;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function getCurrentLocalDebugRuntime(): LocalDebugRuntimeLike {
  const store = globalThis as typeof globalThis & {
    [LOCAL_DEBUG_RUNTIME_GLOBAL_KEY]?: LocalDebugRuntimeLike;
  };
  const runtime = store[LOCAL_DEBUG_RUNTIME_GLOBAL_KEY];

  if (!runtime) {
    throw new Error('Local debug runtime is not initialized. Set it before importing the plugin.');
  }

  return runtime;
}
