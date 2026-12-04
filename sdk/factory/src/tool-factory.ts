import z from 'zod';

import { PluginTypeEnum, type PluginTypeType } from '@domain/entities/plugin-base.entity';
import type { InvokePort } from '@domain/ports/invoke.port';
import type {
  PluginStreamAnswerType,
  PluginStreamMessageType,
  PluginStreamResponseDataType
} from '@domain/value-objects/plugin-stream.vo';
import { PluginStreamResponseDataSchema } from '@domain/value-objects/plugin-stream.vo';
import { StreamData } from '@domain/value-objects/stream.vo';
import type { SystemVarType } from '@domain/value-objects/system-var.vo';
import { PluginChannelHostMethod } from '@infrastructure/plugin/plugin-runtime/ports/channel';
import type { PluginToolRunPayloadType } from '@infrastructure/plugin/tool.impl';
import { createAbortError } from '@shared/utils/abort';
import { getErrText } from '@shared/utils/err';

import { InvokeClient, type ToolInvokeClient } from './invoke.client';
import type { UserToolManifestType } from './manifest.type';
import { PluginFactory } from './plugin-factory';

export type ToolContextType<TSecret = Record<string, unknown>> = {
  systemVar: SystemVarType;
  secrets: TSecret;
};

export type ToolChildManifestDefinition = {
  id: string;
  description: UserToolManifestType['description'];
  name: UserToolManifestType['name'];
  icon?: string;
  toolDescription?: unknown;
};

type ToolInputSchema = z.ZodObject<any>;
type ToolOutputSchema = z.ZodObject<any>;
type ToolSecretSchema = z.ZodTypeAny | undefined;

type ToolSecretValue<TSecret extends ToolSecretSchema> = TSecret extends z.ZodTypeAny
  ? z.output<NoInfer<TSecret>>
  : undefined;

export type ToolHandlerContext<TSecret extends ToolSecretSchema = undefined> = {
  systemVar: SystemVarType;
  secrets?: ToolSecretValue<TSecret>;
  invoke: ToolInvokeClient;
  streamResponse: (msg: PluginStreamAnswerType) => void;
  signal?: AbortSignal;
};

type ToolHandlerFn<
  TInput extends ToolInputSchema,
  TOutput extends ToolOutputSchema,
  TSecret extends ToolSecretSchema
> = (
  input: z.output<NoInfer<TInput>>,
  ctx: ToolHandlerContext<TSecret>
) => Promise<z.output<NoInfer<TOutput>>>;

export type ToolHandlerDefinition<
  TInput extends ToolInputSchema = ToolInputSchema,
  TOutput extends ToolOutputSchema = ToolOutputSchema,
  TSecret extends ToolSecretSchema = undefined
> = {
  inputSchema: TInput;
  outputSchema: TOutput;
  secretSchema?: TSecret;
  handler: ToolHandlerFn<TInput, TOutput, TSecret>;
  toolDescription?: unknown;
};

export function createToolHandler<
  TInput extends ToolInputSchema,
  TOutput extends ToolOutputSchema,
  TSecret extends ToolSecretSchema = undefined
>(
  def: ToolHandlerDefinition<TInput, TOutput, TSecret>
): ToolHandlerDefinition<TInput, TOutput, TSecret> {
  return def;
}

export class ToolFactory extends PluginFactory {
  private toolHandlers: Map<string, ToolHandlerDefinition<any, any, any>> = new Map();
  private childManifests: Map<string, ToolChildManifestDefinition> = new Map();
  private secretSchema: z.ZodType<any> = z.record(z.string(), z.unknown());
  private userToolManifest: UserToolManifestType;
  private readonly activeRequestControllers = new Map<string, AbortController>();

  private constructor(userToolManifest: UserToolManifestType) {
    super();
    this.userToolManifest = userToolManifest;

    if (this.mode) {
      const channel = this.getChannel();
      channel.setNotificationHandler((notification) => {
        if (notification.method !== PluginChannelHostMethod.cancel) {
          return;
        }
        const requestKey = String(notification.params.requestId);
        const controller = this.activeRequestControllers.get(requestKey);
        if (!controller || controller.signal.aborted) {
          return;
        }
        controller.abort(
          notification.params.reason ? createAbortError(notification.params.reason) : undefined
        );
      });
      channel.onClose((reason) => {
        for (const controller of this.activeRequestControllers.values()) {
          if (!controller.signal.aborted) {
            controller.abort(reason);
          }
        }
        this.activeRequestControllers.clear();
      });

      channel.setRequestHandler(async (msg) => {
        if (msg.method === PluginChannelHostMethod.request && msg.params.eventName === 'run') {
          try {
            const { input, systemVar, childId, secrets } = msg.params
              .payload as PluginToolRunPayloadType;
            // 处理工具执行请求
            const def = this.toolHandlers.get(childId ?? 'tool');

            if (!def) {
              throw new Error('No tool registered');
            }

            const output = StreamData.create<PluginStreamMessageType>();
            const requestKey = String(msg.id);
            const abortController = new AbortController();
            this.activeRequestControllers.set(requestKey, abortController);
            let handlerFinished = false;

            output.onClose(() => {
              if (!handlerFinished && !abortController.signal.aborted) {
                abortController.abort();
              }
            });

            void (async () => {
              try {
                const result = await def.handler(input, {
                  systemVar,
                  secrets,
                  invoke: new InvokeClient(channel, {
                    invocationId: msg.traceId
                  }),
                  streamResponse: (streamMsg: PluginStreamAnswerType) => {
                    if (abortController.signal.aborted) {
                      return;
                    }
                    output.send({
                      type: 'stream',
                      data: streamMsg
                    });
                  },
                  signal: abortController.signal
                });

                if (abortController.signal.aborted) {
                  return;
                }

                // handler 返回值原样透传:content 等业务字段保持旧插件的任意 JSON 语义,
                // 结构化 content parts 由 outputSchema 声明约定,不在 wire 层强校验。
                output.send({
                  type: 'response',
                  data: PluginStreamResponseDataSchema.parse(result)
                });
              } catch (err) {
                if (abortController.signal.aborted) {
                  return;
                }
                output.send({
                  data: getErrText(err, 'Unknown error during tool execution'),
                  type: 'error'
                });
              } finally {
                handlerFinished = true;
                this.activeRequestControllers.delete(requestKey);
                output.end();
              }
            })();

            return channel.createReply(undefined, {
              output
            });
          } catch (err) {
            const output: StreamData<PluginStreamMessageType> = StreamData.create();
            output.write({
              data: getErrText(err, 'Unknown error during tool execution'),
              type: 'error'
            });
            output.end();
            return channel.createReply(undefined, {
              output
            });
          }
        }
        return;
      });
    }
  }

  public setSecretSchema<TSecret extends Record<string, unknown>>(
    schema: z.ZodType<TSecret>
  ): void {
    this.secretSchema = schema;
  }

  public registerTool(
    definition: ToolHandlerDefinition,
    id: string = 'tool',
    childManifest?: ToolChildManifestDefinition
  ): void {
    this.toolHandlers.set(id, definition);
    if (childManifest) {
      this.childManifests.set(id, childManifest);
    }
  }

  static getInstance(userToolManifest: UserToolManifestType): ToolFactory {
    return new ToolFactory(userToolManifest);
  }

  public getPluginType(): PluginTypeType {
    return PluginTypeEnum.tool;
  }

  public getSecretSchema() {
    return this.secretSchema;
  }
  /** 获取单独的工具 */
  public getToolHandler(): ToolHandlerDefinition;
  /** 获取子工具信息 */
  public getToolHandler(childId: string = 'tool'): ToolHandlerDefinition | undefined {
    return this.toolHandlers.get(childId);
  }
  public getUserToolManifest(): UserToolManifestType {
    return this.userToolManifest;
  }

  public getChildManifests(): ToolChildManifestDefinition[] {
    return [...this.childManifests.values()];
  }
}
