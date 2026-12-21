import z from 'zod';

import type { PluginTypeType } from '@domain/entities/plugin-base.entity';
import type { I18nStringType } from '@domain/value-objects/i18n-string.vo';

import type {
  PluginLifecycleHooks,
  PluginShutdownFn,
  PluginStartupFn
} from './lifecycle.type';
import type { UserToolManifestType } from './manifest.type';
import {
  createToolHandler,
  type ToolChildManifestDefinition,
  ToolFactory,
  type ToolHandlerDefinition,
  type ToolInputSchema,
  type ToolOutputSchema,
  type ToolSecretSchema
} from './tool-factory';

export { createToolHandler };
export {
  isPluginBuildMode,
  PLUGIN_BUILD_GUARD_GLOBAL_KEY,
  type PluginAppState,
  type PluginLifecycleHooks,
  type PluginShutdownFn,
  type PluginStartupFn
} from './lifecycle.type';
export type {
  InputFieldDefinition,
  OutputFieldDefinition,
  SecretFieldDefinition
} from './schema-helpers';
export {
  Datasets,
  defineInputSchema,
  defineOutputSchema,
  defineSecretSchema,
  Model
} from './schema-helpers';
export {
  PluginStreamResponseDataSchema,
  type PluginStreamResponseDataType
} from '@domain/value-objects/plugin-stream.vo';
export type { PluginRuntimeSystemVarType } from '@domain/value-objects/system-var.vo';
export {
  type ContentPart,
  ContentPartSchema,
  defineContentSchema,
  MODEL_CONTENT_SCHEMA_KIND,
  MODEL_CONTENT_SCHEMA_META_KEY,
  ToolHandlerReturnSchema,
  type ToolHandlerReturnType,
  ToolMessageContentPartSchema,
  type ToolMessageContentPartType
} from '@domain/value-objects/tool.vo';

export type I18nSchemaMetaType = {
  title: I18nStringType;
  description?: I18nStringType;
  placeholder?: I18nStringType;
};

export type InputSchemaMetaType = z.GlobalMeta & {
  /** Localized strings for the UI. */
  'x-i18n'?: I18nSchemaMetaType;
  /** Whether AI should be encouraged to fill this field. */
  isToolParam?: boolean;
};

export type OutputSchemaMetaType = z.GlobalMeta & {
  /** Localized strings for the UI. */
  'x-i18n'?: I18nSchemaMetaType;
};

export type SecretSchemaMetaType = z.GlobalMeta & {
  /** Localized strings for the UI. */
  'x-i18n'?: I18nSchemaMetaType;
  /** Whether this field should be stored encrypted. */
  isSecret: boolean;
};

export interface DefinedToolFactory<TStartup = any> {
  getPluginType(): PluginTypeType;
  getLifecycle(): PluginLifecycleHooks<TStartup>;
  setSecretSchema<TSecret extends Record<string, unknown>>(schema: z.ZodType<TSecret>): void;
  registerTool(
    definition: ToolHandlerDefinition<any, any, any, any>,
    id?: string,
    childManifest?: ToolChildManifestDefinition
  ): void;
  getSecretSchema(): z.ZodType<any>;
  getToolHandler(): ToolHandlerDefinition<any, any, any, any>;
  getToolHandler(childId: string): ToolHandlerDefinition<any, any, any, any> | undefined;
  getUserToolManifest(): UserToolManifestType;
  getChildManifests(): ToolChildManifestDefinition[];
}

export const defineTool = <
  TInput extends ToolInputSchema = ToolInputSchema,
  TOutput extends ToolOutputSchema = ToolOutputSchema,
  TSecret extends ToolSecretSchema = undefined,
  TStartup = undefined
>({
  manifest,
  startup,
  shutdown,
  handler
}: {
  manifest: UserToolManifestType;
  startup?: PluginStartupFn<TStartup>;
  shutdown?: PluginShutdownFn<NoInfer<TStartup>>;
  handler: ToolHandlerDefinition<TInput, TOutput, TSecret, NoInfer<TStartup>>;
}): DefinedToolFactory<TStartup> => {
  const tool = ToolFactory.getInstance<TStartup>(manifest, {
    startup,
    shutdown
  });
  tool.setSecretSchema(
    (handler.secretSchema as z.ZodType<Record<string, unknown>> | undefined) ?? z.object()
  );
  tool.registerTool(handler);
  return tool;
};

export type ToolSetChildDefinition<TStartup = undefined> = ToolChildManifestDefinition & {
  handler: ToolHandlerDefinition<any, any, any, TStartup>;
};

export type ToolSetChildHandlerFactory<TStartup = undefined> = <
  TInput extends ToolInputSchema,
  TOutput extends ToolOutputSchema,
  TSecret extends ToolSecretSchema = undefined
>(
  def: ToolHandlerDefinition<TInput, TOutput, TSecret, TStartup>
) => ToolHandlerDefinition<TInput, TOutput, TSecret, TStartup>;

export const defineToolSet = <TStartup = undefined>({
  manifest,
  children,
  secretSchema,
  startup,
  shutdown
}: {
  manifest: UserToolManifestType;
  secretSchema?: z.ZodObject<any>;
  startup?: PluginStartupFn<TStartup>;
  shutdown?: PluginShutdownFn<NoInfer<TStartup>>;
  children:
    | ToolSetChildDefinition<NoInfer<TStartup>>[]
    | ((
        createHandler: ToolSetChildHandlerFactory<NoInfer<TStartup>>
      ) => ToolSetChildDefinition<NoInfer<TStartup>>[]);
}): DefinedToolFactory<TStartup> => {
  const toolSet = ToolFactory.getInstance<TStartup>(manifest, {
    startup,
    shutdown
  });
  const resolvedChildren =
    typeof children === 'function'
      ? children(
          createToolHandler as unknown as ToolSetChildHandlerFactory<NoInfer<TStartup>>
        )
      : children;
  resolvedChildren.forEach((child) => {
    toolSet.registerTool(child.handler, child.id, {
      id: child.id,
      description: child.description,
      name: child.name,
      ...(child.icon !== undefined ? { icon: child.icon } : {})
    });
  });
  toolSet.setSecretSchema(secretSchema ?? z.object());
  return toolSet;
};

export type { ToolHandlerContext } from './tool-factory';
