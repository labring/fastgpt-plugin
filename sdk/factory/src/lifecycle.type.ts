import { PLUGIN_BUILD_GUARD_GLOBAL_KEY } from './runtime-channel.type';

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
