import z from 'zod';

import { PluginTypeEnum, type PluginTypeType } from '@domain/entities/plugin-base.entity';
import type { PluginStreamAnswerType } from '@domain/value-objects/plugin-stream.vo';
import type { PluginRuntimeSystemVarType } from '@domain/value-objects/system-var.vo';

import type { ToolInvokeClient } from './invoke.client';
import type { PluginAppStateField, PluginLifecycleHooks } from './lifecycle.type';
import type { UserToolManifestType } from './manifest.type';

export type ToolContextType<TSecret = Record<string, unknown>> = {
  systemVar: PluginRuntimeSystemVarType;
  secrets: TSecret;
};

export type ToolChildManifestDefinition = {
  id: string;
  description: UserToolManifestType['description'];
  name: UserToolManifestType['name'];
  icon?: string;
  toolDescription?: unknown;
};

export type ToolInputSchema = z.ZodObject<any>;
export type ToolOutputSchema = z.ZodObject<any>;
export type ToolSecretSchema = z.ZodTypeAny | undefined;

type ToolSecretValue<TSecret extends ToolSecretSchema> = TSecret extends z.ZodTypeAny
  ? z.output<NoInfer<TSecret>>
  : undefined;

export type ToolHandlerContext<
  TSecret extends ToolSecretSchema = undefined,
  TStartup = undefined
> = {
  systemVar: PluginRuntimeSystemVarType;
  secrets?: ToolSecretValue<TSecret>;
  invoke: ToolInvokeClient;
  streamResponse: (msg: PluginStreamAnswerType) => void;
  signal?: AbortSignal;
} & PluginAppStateField<TStartup>;

type ToolHandlerFn<
  TInput extends ToolInputSchema,
  TOutput extends ToolOutputSchema,
  TSecret extends ToolSecretSchema,
  TStartup = undefined
> = (
  input: z.output<NoInfer<TInput>>,
  ctx: ToolHandlerContext<TSecret, TStartup>
) => Promise<z.output<NoInfer<TOutput>>>;

export type ToolHandlerDefinition<
  TInput extends ToolInputSchema = ToolInputSchema,
  TOutput extends ToolOutputSchema = ToolOutputSchema,
  TSecret extends ToolSecretSchema = undefined,
  TStartup = undefined
> = {
  inputSchema: TInput;
  outputSchema: TOutput;
  secretSchema?: TSecret;
  handler: ToolHandlerFn<TInput, TOutput, TSecret, TStartup>;
  toolDescription?: unknown;
};

export function createToolHandler<
  TInput extends ToolInputSchema,
  TOutput extends ToolOutputSchema,
  TSecret extends ToolSecretSchema = undefined,
  TStartup = undefined
>(
  def: ToolHandlerDefinition<TInput, TOutput, TSecret, TStartup>
): ToolHandlerDefinition<TInput, TOutput, TSecret, TStartup> {
  return def;
}

export class ToolFactory<TStartup = undefined> {
  private toolHandlers: Map<string, ToolHandlerDefinition<any, any, any, any>> = new Map();
  private childManifests: Map<string, ToolChildManifestDefinition> = new Map();
  private secretSchema: z.ZodType<any> = z.record(z.string(), z.unknown());
  private userToolManifest: UserToolManifestType;
  private readonly lifecycle: PluginLifecycleHooks<TStartup>;

  private constructor(
    userToolManifest: UserToolManifestType,
    lifecycle: PluginLifecycleHooks<TStartup> = {}
  ) {
    this.userToolManifest = userToolManifest;
    this.lifecycle = lifecycle;
  }

  public getLifecycle(): PluginLifecycleHooks<TStartup> {
    return this.lifecycle;
  }

  public setSecretSchema<TSecret extends Record<string, unknown>>(
    schema: z.ZodType<TSecret>
  ): void {
    this.secretSchema = schema;
  }

  public registerTool(
    definition: ToolHandlerDefinition<any, any, any, any>,
    id: string = 'tool',
    childManifest?: ToolChildManifestDefinition
  ): void {
    this.toolHandlers.set(id, definition);
    if (childManifest) {
      this.childManifests.set(id, childManifest);
    }
  }

  static getInstance<TStartup = undefined>(
    userToolManifest: UserToolManifestType,
    lifecycle?: PluginLifecycleHooks<TStartup>
  ): ToolFactory<TStartup> {
    return new ToolFactory<TStartup>(userToolManifest, lifecycle);
  }

  public getPluginType(): PluginTypeType {
    return PluginTypeEnum.tool;
  }

  public getSecretSchema() {
    return this.secretSchema;
  }
  /** 获取单独的工具 */
  public getToolHandler(): ToolHandlerDefinition<any, any, any, any>;
  /** 获取子工具信息 */
  public getToolHandler(
    childId: string = 'tool'
  ): ToolHandlerDefinition<any, any, any, any> | undefined {
    return this.toolHandlers.get(childId);
  }
  public getUserToolManifest(): UserToolManifestType {
    return this.userToolManifest;
  }

  public getChildManifests(): ToolChildManifestDefinition[] {
    return [...this.childManifests.values()];
  }
}
