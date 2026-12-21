import z from 'zod';

import { PluginTypeEnum, type PluginTypeType } from '@domain/entities/plugin-base.entity';
import {
  ModerationCheckInputSchema,
  ModerationCheckPayloadSchema,
  ModerationResultSchema
} from '@domain/value-objects/moderation.vo';
import type { PluginStreamMessageType } from '@domain/value-objects/plugin-stream.vo';
import { StreamData } from '@domain/value-objects/stream.vo';
import {
  type PluginChannelHandlerResult,
  type PluginChannelHostMethod,
  type PluginChannelRequestContext
} from '@infrastructure/plugin/plugin-runtime/ports/channel';
import { getErrText } from '@shared/utils/err';

import { InvokeClient } from './invoke.client';
import type { UserModerationManifestType } from './manifest.type';
import type {
  ModerationProvider,
  ModerationProviderContext,
  ModerationProviderResultType,
  ModerationSecretSchema
} from './moderation-definition';
import {
  PluginFactory,
  type PluginLifecycleHooks,
  type PluginShutdownFn,
  type PluginStartupFn
} from './plugin-factory';

export type {
  ModerationProvider,
  ModerationProviderContext,
  ModerationProviderResultType,
  ModerationSecretSchema
};

export class ModerationFactory<TStartup = undefined> extends PluginFactory<TStartup> {
  /**
   * 作者是否声明过 secretSchema。与 getSecretSchema() 的返回值语义不同：后者在缺省时要返回
   * z.object({}) 供构建期生成 JSON Schema，而用它去 safeParse 会把整份配置 strip 成 {}。
   */
  private secretSchema: z.ZodObject<any> | undefined;

  private constructor(
    private userModerationManifest: UserModerationManifestType,
    private provider: ModerationProvider<any, any>,
    lifecycle: PluginLifecycleHooks<TStartup> = {}
  ) {
    super(lifecycle);
  }

  protected override handleHostRequest(
    msg: PluginChannelRequestContext<'client', typeof PluginChannelHostMethod.request>
  ): PluginChannelHandlerResult {
    if (msg.params.eventName === 'check') {
      return this.getChannel().createReply(undefined, {
        output: this.handleCheck(msg.params.payload, msg.traceId)
      });
    }
    return;
  }

  /** 声明 secretSchema：顶层键由作者自定，嵌套可被 zod strip 是刻意行为 */
  public setSecretSchema(schema: z.ZodObject<any>): void {
    this.secretSchema = schema;
  }

  public static getInstance<TStartup = undefined>(
    userModerationManifest: UserModerationManifestType,
    provider: ModerationProvider<any, any>,
    secretSchema?: z.ZodObject<any>,
    lifecycle?: PluginLifecycleHooks<TStartup>
  ): ModerationFactory<TStartup> {
    const factory = new ModerationFactory<TStartup>(userModerationManifest, provider, lifecycle);
    if (secretSchema) {
      factory.setSecretSchema(secretSchema);
    }
    return factory;
  }

  public getPluginType(): PluginTypeType {
    return PluginTypeEnum.moderation;
  }

  /** 缺省时返回 z.object({})，仅为让构建期 z.toJSONSchema 有输入 */
  public getSecretSchema(): z.ZodType<any> {
    return this.secretSchema ?? z.object({});
  }

  public hasSecretSchema(): boolean {
    return this.secretSchema !== undefined;
  }

  public getCheckInputSchema() {
    return ModerationCheckInputSchema;
  }

  public getResultSchema() {
    return ModerationResultSchema;
  }

  public getUserModerationManifest(): UserModerationManifestType {
    return this.userModerationManifest;
  }

  public getProvider(): ModerationProvider<any, any> {
    return this.provider;
  }

  private handleCheck(payload: unknown, traceId?: string): StreamData<PluginStreamMessageType> {
    const output = StreamData.create<PluginStreamMessageType>();

    void (async () => {
      try {
        const parsed = ModerationCheckPayloadSchema.safeParse(payload);
        if (!parsed.success) {
          output.send({
            type: 'error',
            data: JSON.stringify(parsed.error.issues)
          });
          return;
        }

        const { input, secrets, systemVar } = parsed.data;

        let resolvedSecrets: Record<string, unknown>;
        if (this.secretSchema) {
          const secretsResult = this.secretSchema.safeParse(secrets ?? {});
          if (!secretsResult.success) {
            output.send({
              type: 'error',
              data: JSON.stringify(secretsResult.error.issues)
            });
            return;
          }
          resolvedSecrets = secretsResult.data;
        } else {
          resolvedSecrets = secrets ?? {};
        }

        const raw = await this.provider.check(input, {
          secrets: resolvedSecrets,
          systemVar,
          invoke: new InvokeClient(this.getChannel(), {
            invocationId: traceId
          }),
          appState: this.getAppState(),
          moderationError: (message) => ({
            verdict: 'error',
            hits: [],
            errorMessage: message
          })
        });

        // provider 与 keywords 在 parse 之前由 factory 权威填充：
        // keywords 是 hits[].keywords 的派生投影，派生规则只有这一份。
        const keywords = [...new Set(raw.hits.flatMap((hit) => hit.keywords ?? []))];
        const result = ModerationResultSchema.parse({
          ...raw,
          keywords,
          provider: this.provider.name
        });

        output.send({ type: 'response', data: result });
      } catch (err) {
        output.send({
          type: 'error',
          data: getErrText(err, 'Unknown error during moderation')
        });
      } finally {
        output.end();
      }
    })();

    return output;
  }
}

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
}): ModerationFactory<TStartup> => {
  return ModerationFactory.getInstance(manifest, provider, secretSchema, {
    startup,
    shutdown
  });
};
