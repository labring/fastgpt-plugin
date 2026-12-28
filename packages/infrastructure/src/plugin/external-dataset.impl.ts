import type z from 'zod';

import type {
  ExternalDatasetEventNameType,
  ExternalDatasetType
} from '@domain/entities/external-dataset.entity';
import {
  type ExternalDatasetDetailInputType,
  type ExternalDatasetDetailType,
  type ExternalDatasetManagerPort
} from '@domain/ports/plugin/external-dataset.port';
import type { PluginRepoPort } from '@domain/ports/plugin/plugin-repo.port';
import type { PluginRuntimeManagerPort } from '@domain/ports/plugin/plugin-runtime-manager.port';
import { createError } from '@domain/value-objects/error.vo';
import {
  type ExternalDatasetDownloadDocumentPayloadType,
  ExternalDatasetDownloadDocumentResultSchema,
  type ExternalDatasetDownloadDocumentResultType,
  type ExternalDatasetDownloadDocumentRunInputType,
  type ExternalDatasetGetChunkPayloadType,
  ExternalDatasetGetChunkResultSchema,
  type ExternalDatasetGetChunkResultType,
  type ExternalDatasetGetChunkRunInputType,
  type ExternalDatasetGetDocumentPayloadType,
  ExternalDatasetGetDocumentResultSchema,
  type ExternalDatasetGetDocumentResultType,
  type ExternalDatasetGetDocumentRunInputType,
  type ExternalDatasetListDatasetsPayloadType,
  ExternalDatasetListDatasetsResultSchema,
  type ExternalDatasetListDatasetsResultType,
  type ExternalDatasetListDatasetsRunInputType,
  type ExternalDatasetSearchPayloadType,
  ExternalDatasetSearchResultSchema,
  type ExternalDatasetSearchResultType,
  type ExternalDatasetSearchRunInputType,
  type ExternalDatasetValidatePayloadType,
  ExternalDatasetValidateResultSchema,
  type ExternalDatasetValidateResultType,
  type ExternalDatasetValidateRunInputType
} from '@domain/value-objects/external-dataset.vo';
import type { PluginSourceType } from '@domain/value-objects/plugin.vo';
import type { PluginStreamMessageType } from '@domain/value-objects/plugin-stream.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import { ErrorCode } from '@infrastructure/errors/error.registry';

import { consumePluginResult } from './utils/consume-plugin-result';
import { createPluginInvokeOptions, toPluginInvokeError } from './utils/plugin-invoke';
import { wrapPluginDetailError, wrapPluginLookupError } from './utils/plugin-lookup-error';
import { Semver } from './utils/semver';

export type ExternalDatasetManagerDeps = {
  pluginRepo: PluginRepoPort;
  pluginRuntimeManager: PluginRuntimeManagerPort;
  fastgptBaseUrl: string;
};

export class ExternalDatasetManager implements ExternalDatasetManagerPort {
  private static instance: ExternalDatasetManager;
  private constructor(private deps: ExternalDatasetManagerDeps) {}

  private getLatestVersion<T extends { version: string }>(versionList: T[]): T | undefined {
    return versionList.reduce<T | undefined>((latest, current) => {
      if (!latest) {
        return current;
      }

      return new Semver(latest.version).compare(new Semver(current.version)) > 0 ? latest : current;
    }, undefined);
  }

  private toExternalDatasetDetail({
    plugin,
    source,
    isLatestVersion
  }: {
    plugin: ExternalDatasetType;
    source: PluginSourceType;
    isLatestVersion: boolean;
  }): ExternalDatasetDetailType {
    return {
      ...plugin,
      source,
      isLatestVersion
    };
  }

  public static getInstance(deps: ExternalDatasetManagerDeps): ExternalDatasetManager {
    if (!ExternalDatasetManager.instance) {
      ExternalDatasetManager.instance = new ExternalDatasetManager(deps);
    }
    return ExternalDatasetManager.instance;
  }

  private async resolveActiveExternalDatasetPlugin({
    pluginId,
    source,
    version,
    requiredEvent
  }: {
    pluginId: string;
    source: PluginSourceType;
    version?: string;
    requiredEvent: ExternalDatasetEventNameType;
  }): Promise<Result<ExternalDatasetType>> {
    const [plugin, pluginErr] = await this.deps.pluginRepo.getPluginByUserPluginId({
      pluginId,
      source,
      version
    });

    if (pluginErr) {
      return wrapPluginLookupError(pluginErr, {
        pluginId,
        source,
        ...(version ? { version } : {})
      });
    }

    if (plugin.type !== 'externalDataset') {
      return failureResult(
        createError(ErrorCode.pluginRuntimePluginNotFound, {
          message: 'Plugin type mismatch',
          reason: {
            en: 'Requested plugin is not an external dataset plugin',
            'zh-CN': '请求的插件不是第三方知识库类型'
          },
          data: { pluginId, source, version: plugin.version, type: plugin.type }
        })
      );
    }

    if (!plugin.supportedEvents.includes(requiredEvent)) {
      return failureResult(
        createError(ErrorCode.pluginInvokeFailed, {
          message: `External dataset plugin does not support event "${requiredEvent}"`,
          reason: {
            en: `This external dataset plugin does not support "${requiredEvent}"`,
            'zh-CN': `当前第三方知识库插件不支持 "${requiredEvent}" 能力`
          },
          data: {
            pluginId: plugin.pluginId,
            source,
            version: plugin.version,
            eventName: requiredEvent,
            supportedEvents: plugin.supportedEvents
          }
        })
      );
    }

    return successResult(plugin);
  }

  async detail({
    pluginId,
    source,
    version,
    fallbackLatestVersion,
    includeDisabled
  }: ExternalDatasetDetailInputType): Promise<Result<ExternalDatasetDetailType>> {
    const normalizedSource = source ?? 'system';
    const normalizedVersion = version?.trim();

    const [versionList, err] = await this.deps.pluginRepo.listVersions({
      pluginId,
      source: normalizedSource
    });

    if (err) return failureResult(err);

    const latestVersion = this.getLatestVersion(versionList);

    const [plugin, detailErr] = await this.deps.pluginRepo.getPluginByUserPluginId({
      pluginId,
      source: normalizedSource,
      version: normalizedVersion,
      ...(includeDisabled ? { includeDisabled } : {})
    });

    if (detailErr) {
      if (fallbackLatestVersion && normalizedVersion && latestVersion) {
        const [fallbackPlugin, fallbackErr] = await this.deps.pluginRepo.getPluginByUserPluginId({
          pluginId,
          source: normalizedSource,
          version: latestVersion.version
        });

        if (!fallbackErr && fallbackPlugin.type === 'externalDataset') {
          return successResult(
            this.toExternalDatasetDetail({
              plugin: fallbackPlugin,
              source: normalizedSource,
              isLatestVersion: true
            })
          );
        }
      }

      return wrapPluginDetailError(detailErr, {
        en: 'Failed to get external dataset plugin detail',
        'zh-CN': '获取第三方知识库插件详情失败'
      });
    }

    if (plugin.type !== 'externalDataset') {
      return failureResult(
        createError(ErrorCode.pluginRuntimePluginNotFound, {
          message: 'Plugin type mismatch',
          reason: {
            en: 'Requested plugin is not an external dataset plugin',
            'zh-CN': '请求的插件不是第三方知识库类型'
          },
          data: { pluginId, source: normalizedSource, version: plugin.version, type: plugin.type }
        })
      );
    }

    return successResult(
      this.toExternalDatasetDetail({
        plugin,
        source: normalizedSource,
        isLatestVersion: latestVersion
          ? plugin.version === latestVersion.version
          : !normalizedVersion
      })
    );
  }

  private async invokeEvent<TPayload extends Record<string, unknown>, TResult>({
    pluginId,
    source,
    version,
    systemVar,
    eventName,
    payload,
    schema,
    errorInput,
    signal
  }: {
    pluginId: string;
    source?: PluginSourceType;
    version?: string;
    systemVar: ExternalDatasetSearchRunInputType['systemVar'];
    eventName: ExternalDatasetEventNameType;
    payload: TPayload;
    schema: z.ZodType<TResult>;
    errorInput: Record<string, unknown>;
    signal?: AbortSignal;
  }): Promise<Result<TResult>> {
    const normalizedSource = source ?? 'system';
    const [plugin, resolveErr] = await this.resolveActiveExternalDatasetPlugin({
      pluginId,
      source: normalizedSource,
      version,
      requiredEvent: eventName
    });
    if (resolveErr) return failureResult(resolveErr);

    const options = {
      ...createPluginInvokeOptions({
        systemVar,
        source,
        fastgptBaseUrl: this.deps.fastgptBaseUrl
      }),
      ...(signal ? { signal } : {})
    };

    const [stream, invokeErr] = await this.deps.pluginRuntimeManager.invoke<
      PluginStreamMessageType,
      true
    >({
      uniqueId: {
        etag: plugin.etag,
        pluginId: plugin.pluginId,
        version: plugin.version
      },
      eventName,
      payload,
      returnStream: true,
      options
    });

    if (invokeErr) {
      return failureResult(
        toPluginInvokeError(invokeErr.error, {
          input: errorInput,
          pluginId: plugin.pluginId,
          source: normalizedSource,
          version: plugin.version
        })
      );
    }

    return consumePluginResult({
      stream,
      schema,
      context: {
        pluginId: plugin.pluginId,
        source: normalizedSource,
        version: plugin.version,
        eventName
      }
    });
  }

  async search(
    input: ExternalDatasetSearchRunInputType,
    requestOptions?: { signal?: AbortSignal }
  ): Promise<Result<ExternalDatasetSearchResultType>> {
    return this.invokeEvent({
      pluginId: input.pluginId,
      source: input.source,
      version: input.version,
      systemVar: input.systemVar,
      eventName: 'search',
      payload: {
        input: input.input,
        ...(input.remoteDatasetId ? { remoteDatasetId: input.remoteDatasetId } : {}),
        secrets: input.secrets,
        systemVar: input.systemVar
      } satisfies ExternalDatasetSearchPayloadType,
      schema: ExternalDatasetSearchResultSchema,
      errorInput: {
        queryLength: input.input.query.length,
        topK: input.input.topK,
        maxTokens: input.input.maxTokens,
        hasFilter: Boolean(input.input.filter),
        imageCount: input.input.imageUrls?.length ?? 0
      },
      signal: requestOptions?.signal
    });
  }

  async validate(
    input: ExternalDatasetValidateRunInputType,
    requestOptions?: { signal?: AbortSignal }
  ): Promise<Result<ExternalDatasetValidateResultType>> {
    return this.invokeEvent({
      pluginId: input.pluginId,
      source: input.source,
      version: input.version,
      systemVar: input.systemVar,
      eventName: 'validate',
      payload: {
        ...(input.remoteDatasetId ? { remoteDatasetId: input.remoteDatasetId } : {}),
        secrets: input.secrets,
        systemVar: input.systemVar
      } satisfies ExternalDatasetValidatePayloadType,
      schema: ExternalDatasetValidateResultSchema,
      errorInput: {
        hasRemoteDatasetId: Boolean(input.remoteDatasetId)
      },
      signal: requestOptions?.signal
    });
  }

  async listDatasets(
    input: ExternalDatasetListDatasetsRunInputType,
    requestOptions?: { signal?: AbortSignal }
  ): Promise<Result<ExternalDatasetListDatasetsResultType>> {
    return this.invokeEvent({
      pluginId: input.pluginId,
      source: input.source,
      version: input.version,
      systemVar: input.systemVar,
      eventName: 'listDatasets',
      payload: {
        ...(input.input ? { input: input.input } : {}),
        secrets: input.secrets,
        systemVar: input.systemVar
      } satisfies ExternalDatasetListDatasetsPayloadType,
      schema: ExternalDatasetListDatasetsResultSchema,
      errorInput: {
        page: input.input?.page,
        pageSize: input.input?.pageSize,
        hasKeyword: Boolean(input.input?.keyword)
      },
      signal: requestOptions?.signal
    });
  }

  async getDocument(
    input: ExternalDatasetGetDocumentRunInputType,
    requestOptions?: { signal?: AbortSignal }
  ): Promise<Result<ExternalDatasetGetDocumentResultType>> {
    return this.invokeEvent({
      pluginId: input.pluginId,
      source: input.source,
      version: input.version,
      systemVar: input.systemVar,
      eventName: 'getDocument',
      payload: {
        input: input.input,
        ...(input.remoteDatasetId ? { remoteDatasetId: input.remoteDatasetId } : {}),
        secrets: input.secrets,
        systemVar: input.systemVar
      } satisfies ExternalDatasetGetDocumentPayloadType,
      schema: ExternalDatasetGetDocumentResultSchema,
      errorInput: {
        hasRemoteDatasetId: Boolean(input.remoteDatasetId),
        hasDocumentId: Boolean(input.input.documentId),
        page: input.input.page,
        pageSize: input.input.pageSize
      },
      signal: requestOptions?.signal
    });
  }

  async getChunk(
    input: ExternalDatasetGetChunkRunInputType,
    requestOptions?: { signal?: AbortSignal }
  ): Promise<Result<ExternalDatasetGetChunkResultType>> {
    return this.invokeEvent({
      pluginId: input.pluginId,
      source: input.source,
      version: input.version,
      systemVar: input.systemVar,
      eventName: 'getChunk',
      payload: {
        input: input.input,
        ...(input.remoteDatasetId ? { remoteDatasetId: input.remoteDatasetId } : {}),
        secrets: input.secrets,
        systemVar: input.systemVar
      } satisfies ExternalDatasetGetChunkPayloadType,
      schema: ExternalDatasetGetChunkResultSchema,
      errorInput: {
        hasRemoteDatasetId: Boolean(input.remoteDatasetId),
        hasDocumentId: Boolean(input.input.documentId),
        hasChunkId: Boolean(input.input.chunkId)
      },
      signal: requestOptions?.signal
    });
  }

  async downloadDocument(
    input: ExternalDatasetDownloadDocumentRunInputType,
    requestOptions?: { signal?: AbortSignal }
  ): Promise<Result<ExternalDatasetDownloadDocumentResultType>> {
    return this.invokeEvent({
      pluginId: input.pluginId,
      source: input.source,
      version: input.version,
      systemVar: input.systemVar,
      eventName: 'downloadDocument',
      payload: {
        input: input.input,
        ...(input.remoteDatasetId ? { remoteDatasetId: input.remoteDatasetId } : {}),
        secrets: input.secrets,
        systemVar: input.systemVar
      } satisfies ExternalDatasetDownloadDocumentPayloadType,
      schema: ExternalDatasetDownloadDocumentResultSchema,
      errorInput: {
        hasRemoteDatasetId: Boolean(input.remoteDatasetId),
        hasDocumentId: Boolean(input.input.documentId)
      },
      signal: requestOptions?.signal
    });
  }
}
