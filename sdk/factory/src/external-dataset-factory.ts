import z from 'zod';

import type { ExternalDatasetEventNameType } from '@domain/entities/external-dataset.entity';
import { PluginTypeEnum, type PluginTypeType } from '@domain/entities/plugin-base.entity';
import type { InvokePort } from '@domain/ports/invoke.port';
import {
  type ExternalDatasetDownloadDocumentInputType,
  ExternalDatasetDownloadDocumentPayloadSchema,
  ExternalDatasetDownloadDocumentResultSchema,
  type ExternalDatasetDownloadDocumentResultType,
  type ExternalDatasetGetChunkInputType,
  ExternalDatasetGetChunkPayloadSchema,
  ExternalDatasetGetChunkResultSchema,
  type ExternalDatasetGetChunkResultType,
  type ExternalDatasetGetDocumentInputType,
  ExternalDatasetGetDocumentPayloadSchema,
  ExternalDatasetGetDocumentResultSchema,
  type ExternalDatasetGetDocumentResultType,
  type ExternalDatasetListDatasetsInputType,
  ExternalDatasetListDatasetsPayloadSchema,
  ExternalDatasetListDatasetsResultSchema,
  type ExternalDatasetListDatasetsResultType,
  type ExternalDatasetSearchInputType,
  ExternalDatasetSearchPayloadSchema,
  ExternalDatasetSearchResultSchema,
  type ExternalDatasetSearchResultType,
  ExternalDatasetValidatePayloadSchema,
  ExternalDatasetValidateResultSchema,
  type ExternalDatasetValidateResultType
} from '@domain/value-objects/external-dataset.vo';
import type { PluginStreamMessageType } from '@domain/value-objects/plugin-stream.vo';
import { StreamData } from '@domain/value-objects/stream.vo';
import type { PluginRuntimeSystemVarType } from '@domain/value-objects/system-var.vo';
import {
  type PluginChannelHandlerResult,
  type PluginChannelHostMethod,
  type PluginChannelRequestContext
} from '@infrastructure/plugin/plugin-runtime/ports/channel';
import { getErrText } from '@shared/utils/err';

import { InvokeClient } from './invoke.client';
import type { UserExternalDatasetManifestType } from './manifest.type';
import {
  type PluginAppStateField,
  PluginFactory,
  type PluginLifecycleHooks,
  type PluginShutdownFn,
  type PluginStartupFn
} from './plugin-factory';

export type ExternalDatasetSecretSchema = z.ZodObject<any> | undefined;

type ExternalDatasetSecretValue<TSecret extends ExternalDatasetSecretSchema> =
  TSecret extends z.ZodTypeAny ? z.output<NoInfer<TSecret>> : Record<string, unknown>;

export type ExternalDatasetProviderContext<
  TSecret extends ExternalDatasetSecretSchema = undefined,
  TStartup = undefined
> = {
  secrets: ExternalDatasetSecretValue<TSecret>;
  remoteDatasetId?: string;
  systemVar: PluginRuntimeSystemVarType;
  invoke: InvokePort;
} & PluginAppStateField<TStartup>;

export type ExternalDatasetProvider<
  TSecret extends ExternalDatasetSecretSchema = undefined,
  TStartup = undefined
> = {
  /** 必填：只读检索，返回标准化分块列表 */
  search: (
    input: ExternalDatasetSearchInputType,
    ctx: ExternalDatasetProviderContext<TSecret, TStartup>
  ) => Promise<ExternalDatasetSearchResultType>;
  /** 可选：校验连接与凭证 */
  validate?: (
    ctx: ExternalDatasetProviderContext<TSecret, TStartup>
  ) => Promise<ExternalDatasetValidateResultType>;
  /** 可选：列举远端知识库列表（多库平台支持） */
  listDatasets?: (
    input: ExternalDatasetListDatasetsInputType,
    ctx: ExternalDatasetProviderContext<TSecret, TStartup>
  ) => Promise<ExternalDatasetListDatasetsResultType>;
  /** 可选：按需读取命中引用对应的原文（分块上下文、纯文本/Markdown 或安全预览链接） */
  getDocument?: (
    input: ExternalDatasetGetDocumentInputType,
    ctx: ExternalDatasetProviderContext<TSecret, TStartup>
  ) => Promise<ExternalDatasetGetDocumentResultType>;
  /** 可选：按分块 ID 实时读取单个分块正文 */
  getChunk?: (
    input: ExternalDatasetGetChunkInputType,
    ctx: ExternalDatasetProviderContext<TSecret, TStartup>
  ) => Promise<ExternalDatasetGetChunkResultType>;
  /** 可选：按文档 ID 下载原始文件二进制内容（Base64 编码，上限 20 MiB） */
  downloadDocument?: (
    input: ExternalDatasetDownloadDocumentInputType,
    ctx: ExternalDatasetProviderContext<TSecret, TStartup>
  ) => Promise<ExternalDatasetDownloadDocumentResultType>;
};

const defaultExternalDatasetInputSchema = z.object({
  query: z.string().min(1)
});

export class ExternalDatasetFactory<TStartup = undefined> extends PluginFactory<TStartup> {
  private secretSchema: z.ZodObject<any> | undefined;
  private inputSchema: z.ZodObject<any> | undefined;

  private constructor(
    private userManifest: UserExternalDatasetManifestType,
    private provider: ExternalDatasetProvider<any, any>,
    lifecycle: PluginLifecycleHooks<TStartup> = {}
  ) {
    super(lifecycle);
  }

  protected override handleHostRequest(
    msg: PluginChannelRequestContext<'client', typeof PluginChannelHostMethod.request>
  ): PluginChannelHandlerResult {
    if (msg.params.eventName === 'search') {
      return this.getChannel().createReply(undefined, {
        output: this.handleSearch(msg.params.payload, msg.traceId)
      });
    }
    if (msg.params.eventName === 'validate') {
      return this.getChannel().createReply(undefined, {
        output: this.handleValidate(msg.params.payload, msg.traceId)
      });
    }
    if (msg.params.eventName === 'listDatasets') {
      return this.getChannel().createReply(undefined, {
        output: this.handleListDatasets(msg.params.payload, msg.traceId)
      });
    }
    if (msg.params.eventName === 'getDocument') {
      return this.getChannel().createReply(undefined, {
        output: this.handleGetDocument(msg.params.payload, msg.traceId)
      });
    }
    if (msg.params.eventName === 'getChunk') {
      return this.getChannel().createReply(undefined, {
        output: this.handleGetChunk(msg.params.payload, msg.traceId)
      });
    }
    if (msg.params.eventName === 'downloadDocument') {
      return this.getChannel().createReply(undefined, {
        output: this.handleDownloadDocument(msg.params.payload, msg.traceId)
      });
    }
    return;
  }

  public setSecretSchema(schema: z.ZodObject<any>): void {
    this.secretSchema = schema;
  }

  public setInputSchema(schema: z.ZodObject<any>): void {
    this.inputSchema = schema;
  }

  public static getInstance<TStartup = undefined>(
    userManifest: UserExternalDatasetManifestType,
    provider: ExternalDatasetProvider<any, any>,
    options?: {
      secretSchema?: z.ZodObject<any>;
      inputSchema?: z.ZodObject<any>;
      lifecycle?: PluginLifecycleHooks<TStartup>;
    }
  ): ExternalDatasetFactory<TStartup> {
    const factory = new ExternalDatasetFactory<TStartup>(
      userManifest,
      provider,
      options?.lifecycle
    );
    if (options?.secretSchema) {
      factory.setSecretSchema(options.secretSchema);
    }
    if (options?.inputSchema) {
      factory.setInputSchema(options.inputSchema);
    }
    return factory;
  }

  public getPluginType(): PluginTypeType {
    return PluginTypeEnum.externalDataset;
  }

  public getSecretSchema(): z.ZodType<any> {
    return this.secretSchema ?? z.object({});
  }

  public getInputSchema(): z.ZodType<any> {
    return this.inputSchema ?? defaultExternalDatasetInputSchema;
  }

  public getSupportedEvents(): ExternalDatasetEventNameType[] {
    const events: ExternalDatasetEventNameType[] = ['search'];
    if (typeof this.provider.validate === 'function') {
      events.push('validate');
    }
    if (typeof this.provider.listDatasets === 'function') {
      events.push('listDatasets');
    }
    if (typeof this.provider.getDocument === 'function') {
      events.push('getDocument');
    }
    if (typeof this.provider.getChunk === 'function') {
      events.push('getChunk');
    }
    if (typeof this.provider.downloadDocument === 'function') {
      events.push('downloadDocument');
    }
    return events;
  }

  public getUserExternalDatasetManifest(): UserExternalDatasetManifestType {
    return this.userManifest;
  }

  public getProvider(): ExternalDatasetProvider<any, any> {
    return this.provider;
  }

  private parseSecrets(secrets: Record<string, unknown> | undefined):
    | {
        ok: true;
        data: Record<string, unknown>;
      }
    | {
        ok: false;
        error: string;
      } {
    if (!this.secretSchema) {
      return { ok: true, data: secrets ?? {} };
    }
    const result = this.secretSchema.safeParse(secrets ?? {});
    if (!result.success) {
      return { ok: false, error: JSON.stringify(result.error.issues) };
    }
    return { ok: true, data: result.data };
  }

  private handleSearch(payload: unknown, traceId?: string): StreamData<PluginStreamMessageType> {
    const output = StreamData.create<PluginStreamMessageType>();

    void (async () => {
      try {
        const parsed = ExternalDatasetSearchPayloadSchema.safeParse(payload);
        if (!parsed.success) {
          output.send({ type: 'error', data: JSON.stringify(parsed.error.issues) });
          return;
        }

        const { input, remoteDatasetId, secrets, systemVar } = parsed.data;
        const resolvedSecrets = this.parseSecrets(secrets);
        if (!resolvedSecrets.ok) {
          output.send({ type: 'error', data: resolvedSecrets.error });
          return;
        }

        const raw = await this.provider.search(input, {
          secrets: resolvedSecrets.data,
          remoteDatasetId,
          systemVar,
          invoke: new InvokeClient(this.getChannel(), { invocationId: traceId }),
          appState: this.getAppState()
        });

        const result = ExternalDatasetSearchResultSchema.parse(raw);
        output.send({ type: 'response', data: result });
      } catch (err) {
        output.send({
          type: 'error',
          data: getErrText(err, 'Unknown error during externalDataset search')
        });
      } finally {
        output.end();
      }
    })();

    return output;
  }

  private handleValidate(payload: unknown, traceId?: string): StreamData<PluginStreamMessageType> {
    const output = StreamData.create<PluginStreamMessageType>();

    void (async () => {
      try {
        if (!this.provider.validate) {
          output.send({
            type: 'error',
            data: 'This externalDataset plugin does not implement validate'
          });
          return;
        }

        const parsed = ExternalDatasetValidatePayloadSchema.safeParse(payload);
        if (!parsed.success) {
          output.send({ type: 'error', data: JSON.stringify(parsed.error.issues) });
          return;
        }

        const { remoteDatasetId, secrets, systemVar } = parsed.data;
        const resolvedSecrets = this.parseSecrets(secrets);
        if (!resolvedSecrets.ok) {
          output.send({ type: 'error', data: resolvedSecrets.error });
          return;
        }

        const raw = await this.provider.validate({
          secrets: resolvedSecrets.data,
          remoteDatasetId,
          systemVar,
          invoke: new InvokeClient(this.getChannel(), { invocationId: traceId }),
          appState: this.getAppState()
        });

        const result = ExternalDatasetValidateResultSchema.parse(raw);
        output.send({ type: 'response', data: result });
      } catch (err) {
        output.send({
          type: 'error',
          data: getErrText(err, 'Unknown error during externalDataset validate')
        });
      } finally {
        output.end();
      }
    })();

    return output;
  }

  private handleListDatasets(
    payload: unknown,
    traceId?: string
  ): StreamData<PluginStreamMessageType> {
    const output = StreamData.create<PluginStreamMessageType>();

    void (async () => {
      try {
        if (!this.provider.listDatasets) {
          output.send({
            type: 'error',
            data: 'This externalDataset plugin does not implement listDatasets'
          });
          return;
        }

        const parsed = ExternalDatasetListDatasetsPayloadSchema.safeParse(payload);
        if (!parsed.success) {
          output.send({ type: 'error', data: JSON.stringify(parsed.error.issues) });
          return;
        }

        const { input, secrets, systemVar } = parsed.data;
        const resolvedSecrets = this.parseSecrets(secrets);
        if (!resolvedSecrets.ok) {
          output.send({ type: 'error', data: resolvedSecrets.error });
          return;
        }

        const raw = await this.provider.listDatasets(input ?? {}, {
          secrets: resolvedSecrets.data,
          systemVar,
          invoke: new InvokeClient(this.getChannel(), { invocationId: traceId }),
          appState: this.getAppState()
        });

        const result = ExternalDatasetListDatasetsResultSchema.parse(raw);
        output.send({ type: 'response', data: result });
      } catch (err) {
        output.send({
          type: 'error',
          data: getErrText(err, 'Unknown error during externalDataset listDatasets')
        });
      } finally {
        output.end();
      }
    })();

    return output;
  }

  private handleGetDocument(
    payload: unknown,
    traceId?: string
  ): StreamData<PluginStreamMessageType> {
    const output = StreamData.create<PluginStreamMessageType>();

    void (async () => {
      try {
        if (!this.provider.getDocument) {
          output.send({
            type: 'error',
            data: 'This externalDataset plugin does not implement getDocument'
          });
          return;
        }

        const parsed = ExternalDatasetGetDocumentPayloadSchema.safeParse(payload);
        if (!parsed.success) {
          output.send({ type: 'error', data: JSON.stringify(parsed.error.issues) });
          return;
        }

        const { input, remoteDatasetId, secrets, systemVar } = parsed.data;
        const resolvedSecrets = this.parseSecrets(secrets);
        if (!resolvedSecrets.ok) {
          output.send({ type: 'error', data: resolvedSecrets.error });
          return;
        }

        const raw = await this.provider.getDocument(input, {
          secrets: resolvedSecrets.data,
          remoteDatasetId,
          systemVar,
          invoke: new InvokeClient(this.getChannel(), { invocationId: traceId }),
          appState: this.getAppState()
        });

        const result = ExternalDatasetGetDocumentResultSchema.parse(raw);
        output.send({ type: 'response', data: result });
      } catch (err) {
        output.send({
          type: 'error',
          data: getErrText(err, 'Unknown error during externalDataset getDocument')
        });
      } finally {
        output.end();
      }
    })();

    return output;
  }

  private handleGetChunk(payload: unknown, traceId?: string): StreamData<PluginStreamMessageType> {
    const output = StreamData.create<PluginStreamMessageType>();

    void (async () => {
      try {
        if (!this.provider.getChunk) {
          output.send({
            type: 'error',
            data: 'This externalDataset plugin does not implement getChunk'
          });
          return;
        }

        const parsed = ExternalDatasetGetChunkPayloadSchema.safeParse(payload);
        if (!parsed.success) {
          output.send({ type: 'error', data: JSON.stringify(parsed.error.issues) });
          return;
        }

        const { input, remoteDatasetId, secrets, systemVar } = parsed.data;
        const resolvedSecrets = this.parseSecrets(secrets);
        if (!resolvedSecrets.ok) {
          output.send({ type: 'error', data: resolvedSecrets.error });
          return;
        }

        const raw = await this.provider.getChunk(input, {
          secrets: resolvedSecrets.data,
          remoteDatasetId,
          systemVar,
          invoke: new InvokeClient(this.getChannel(), { invocationId: traceId }),
          appState: this.getAppState()
        });

        const result = ExternalDatasetGetChunkResultSchema.parse(raw);
        output.send({ type: 'response', data: result });
      } catch (err) {
        output.send({
          type: 'error',
          data: getErrText(err, 'Unknown error during externalDataset getChunk')
        });
      } finally {
        output.end();
      }
    })();

    return output;
  }

  private handleDownloadDocument(
    payload: unknown,
    traceId?: string
  ): StreamData<PluginStreamMessageType> {
    const output = StreamData.create<PluginStreamMessageType>();

    void (async () => {
      try {
        if (!this.provider.downloadDocument) {
          output.send({
            type: 'error',
            data: 'This externalDataset plugin does not implement downloadDocument'
          });
          return;
        }

        const parsed = ExternalDatasetDownloadDocumentPayloadSchema.safeParse(payload);
        if (!parsed.success) {
          output.send({ type: 'error', data: JSON.stringify(parsed.error.issues) });
          return;
        }

        const { input, remoteDatasetId, secrets, systemVar } = parsed.data;
        const resolvedSecrets = this.parseSecrets(secrets);
        if (!resolvedSecrets.ok) {
          output.send({ type: 'error', data: resolvedSecrets.error });
          return;
        }

        const raw = await this.provider.downloadDocument(input, {
          secrets: resolvedSecrets.data,
          remoteDatasetId,
          systemVar,
          invoke: new InvokeClient(this.getChannel(), { invocationId: traceId }),
          appState: this.getAppState()
        });

        const result = ExternalDatasetDownloadDocumentResultSchema.parse(raw);
        output.send({ type: 'response', data: result });
      } catch (err) {
        output.send({
          type: 'error',
          data: getErrText(err, 'Unknown error during externalDataset downloadDocument')
        });
      } finally {
        output.end();
      }
    })();

    return output;
  }
}

export const defineExternalDataset = <
  TSecretSchema extends ExternalDatasetSecretSchema = undefined,
  TStartup = undefined
>({
  manifest,
  secretSchema,
  inputSchema,
  startup,
  shutdown,
  provider
}: {
  manifest: UserExternalDatasetManifestType;
  secretSchema?: TSecretSchema;
  inputSchema?: z.ZodObject<any>;
  startup?: PluginStartupFn<TStartup>;
  shutdown?: PluginShutdownFn<NoInfer<TStartup>>;
  provider: ExternalDatasetProvider<TSecretSchema, NoInfer<TStartup>>;
}): ExternalDatasetFactory<TStartup> => {
  return ExternalDatasetFactory.getInstance<TStartup>(manifest, provider, {
    secretSchema,
    inputSchema,
    lifecycle: {
      startup,
      shutdown
    }
  });
};
