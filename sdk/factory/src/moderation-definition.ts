import z from 'zod';

import { PluginTypeEnum, type PluginTypeType } from '@domain/entities/plugin-base.entity';
import type { InvokePort } from '@domain/ports/invoke.port';
import {
  ModerationCheckInputSchema,
  type ModerationCheckInputType,
  ModerationResultSchema,
  type ModerationResultType
} from '@domain/value-objects/moderation.vo';
import type { PluginRuntimeSystemVarType } from '@domain/value-objects/system-var.vo';

import type {
  PluginAppStateField,
  PluginLifecycleHooks,
  PluginShutdownFn,
  PluginStartupFn
} from './lifecycle.type';
import type { UserModerationManifestType } from './manifest.type';

export {
  defineModerationManifest,
  type UserModerationManifestType,
  type UserModerationMetaType
} from './manifest.type';
export type {
  ModerationCheckInputType,
  ModerationHitType,
  ModerationLabelType,
  ModerationResultType,
  ModerationVerdictType
} from '@domain/value-objects/moderation.vo';
export { ModerationCheckInputSchema, ModerationResultSchema };

/**
 * 适配器返回的结果：`provider` 与 `keywords` 由 factory 权威填充，适配器不提供，
 * 因此这里把它们排除在契约之外（避免适配器被迫填一个会被覆盖的占位值）。
 */
export type ModerationProviderResultType = Omit<ModerationResultType, 'keywords' | 'provider'>;

/** Author-declared flat secrets schema. Undefined means secrets pass through unchanged. */
export type ModerationSecretSchema = z.ZodObject<any> | undefined;

/**
 * Derive `ctx.secrets` from the schema output type when declared; otherwise use a raw record.
 * This matches runtime behavior: validate only when declared, and never parse or strip otherwise.
 */
export type ModerationSecretValue<TSecret extends ModerationSecretSchema> =
  TSecret extends z.ZodTypeAny ? z.output<NoInfer<TSecret>> : Record<string, unknown>;

export type ModerationProviderContext<
  TSecret extends ModerationSecretSchema = undefined,
  TStartup = undefined
> = {
  secrets: ModerationSecretValue<TSecret>;
  systemVar: PluginRuntimeSystemVarType;
  invoke: InvokePort;
  /** 构造标准 error 档结果（provider 无法判定时由适配器主动调用） */
  moderationError: (message: string) => ModerationProviderResultType;
} & PluginAppStateField<TStartup>;

export type ModerationProvider<
  TSecret extends ModerationSecretSchema = undefined,
  TStartup = undefined
> = {
  /** provider 标识，写入 manifest.meta.provider */
  name: string;
  /** provider 文档地址 */
  docUrl?: string;
  /**
   * 同步审查。provider 无法判定时**必须**返回 `verdict: 'error'` 的结果，
   * 而不是抛异常——抛出的异常会被当作框架级失败（编码 bug 与「provider 不可用」要能区分）。
   */
  check: (
    input: ModerationCheckInputType,
    ctx: ModerationProviderContext<TSecret, TStartup>
  ) => Promise<ModerationProviderResultType>;
};

export interface DefinedModerationFactory<TStartup = any> {
  getPluginType(): PluginTypeType;
  getLifecycle(): PluginLifecycleHooks<TStartup>;
  hasSecretSchema(): boolean;
  getSecretSchema(): z.ZodType<any>;
  getCheckInputSchema(): z.ZodType<ModerationCheckInputType>;
  getResultSchema(): z.ZodType<ModerationResultType>;
  getUserModerationManifest(): UserModerationManifestType;
  getProvider(): ModerationProvider<any, any>;
}

/**
 * Portable moderation definition without IPC or Node stream bindings.
 * Used by the Worker runtime entry (`@fastgpt-plugin/sdk-factory/worker`).
 */
export const defineModeration = <
  TSecretSchema extends ModerationSecretSchema = undefined,
  TStartup = undefined
>({
  manifest,
  secretSchema,
  startup,
  shutdown,
  provider
}: {
  manifest: UserModerationManifestType;
  secretSchema?: TSecretSchema;
  startup?: PluginStartupFn<TStartup>;
  shutdown?: PluginShutdownFn<NoInfer<TStartup>>;
  provider: ModerationProvider<TSecretSchema, NoInfer<TStartup>>;
}): DefinedModerationFactory<TStartup> => {
  const lifecycle: PluginLifecycleHooks<TStartup> = { startup, shutdown };
  const fallbackSecretSchema = z.object({});

  return {
    getPluginType(): PluginTypeType {
      return PluginTypeEnum.moderation;
    },
    getLifecycle(): PluginLifecycleHooks<TStartup> {
      return lifecycle;
    },
    hasSecretSchema(): boolean {
      return secretSchema !== undefined;
    },
    getSecretSchema(): z.ZodType<any> {
      return secretSchema ?? fallbackSecretSchema;
    },
    getCheckInputSchema(): z.ZodType<ModerationCheckInputType> {
      return ModerationCheckInputSchema;
    },
    getResultSchema(): z.ZodType<ModerationResultType> {
      return ModerationResultSchema;
    },
    getUserModerationManifest(): UserModerationManifestType {
      return manifest;
    },
    getProvider(): ModerationProvider<any, any> {
      return provider;
    }
  };
};
