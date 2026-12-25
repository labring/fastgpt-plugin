import { PluginTypeEnum, type PluginTypeType } from '@domain/entities/plugin-base.entity';
import {
  type PluginStreamAnswerType,
  type PluginStreamMessageType,
  PluginStreamResponseDataSchema
} from '@domain/value-objects/plugin-stream.vo';
import { StreamData } from '@domain/value-objects/stream.vo';
import { toPluginRuntimeSystemVar } from '@domain/value-objects/system-var.vo';
import {
  type PluginChannelHandlerResult,
  PluginChannelHostMethod,
  type PluginChannelRequestContext
} from '@infrastructure/plugin/plugin-runtime/ports/channel';
import type { PluginToolRunPayloadType } from '@infrastructure/plugin/tool.impl';
import { createAbortError } from '@shared/utils/abort';
import { getErrText } from '@shared/utils/err';

import { InvokeClient } from './invoke.client';
import { PluginFactory } from './plugin-factory';
import type { DefinedToolFactory } from './tool-definition';

/** Node-only binding; the Worker entry never imports this module. */
class NodeToolRuntime<TStartup = any> extends PluginFactory<TStartup> {
  private readonly activeRequestControllers = new Map<string, AbortController>();
  private readonly tool: DefinedToolFactory<TStartup>;

  public getPluginType(): PluginTypeType {
    return PluginTypeEnum.tool;
  }

  constructor(tool: DefinedToolFactory<TStartup>) {
    super(tool.getLifecycle());
    this.tool = tool;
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
    }
  }

  protected override async handleHostRequest(
    msg: PluginChannelRequestContext<'client', typeof PluginChannelHostMethod.request>
  ): Promise<PluginChannelHandlerResult> {
    if (msg.params.eventName !== 'run') {
      return;
    }

    const channel = this.getChannel();
    try {
      const { input, systemVar, childId, secrets } = msg.params
        .payload as PluginToolRunPayloadType;
      const def = this.tool.getToolHandler(childId ?? 'tool');

      if (!def) {
        throw new Error('No tool registered');
      }

      const runtimeSystemVar =
        systemVar && typeof systemVar === 'object'
          ? toPluginRuntimeSystemVar(systemVar)
          : systemVar;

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
            systemVar: runtimeSystemVar,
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
            signal: abortController.signal,
            appState: this.getAppState()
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
}

export function bindNodeTool<T extends DefinedToolFactory<any>>(tool: T): T {
  new NodeToolRuntime(tool);
  return tool;
}
