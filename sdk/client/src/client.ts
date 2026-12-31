import {
  ExternalDatasetGetChunksInputDTOSchema,
  ExternalDatasetGetDocumentInputDTOSchema,
  ExternalDatasetGetParamsDTOSchema,
  ExternalDatasetListDatasetsInputDTOSchema,
  ExternalDatasetSearchInputDTOSchema,
  ExternalDatasetValidateInputDTOSchema
} from '@interface-adapter/contracts/dto/external-dataset.dto';
import {
  ModerationCheckInputDTOSchema,
  ModerationGetParamsDTOSchema
} from '@interface-adapter/contracts/dto/moderation.dto';
import {
  PluginConfirmParamsSchema,
  PluginDeleteParamsSchema,
  PluginInstallDTOSchema,
  PluginListParamsSchema,
  PluginRestoreParamsSchema,
  PluginRuntimeConfigGetParamsSchema,
  PluginRuntimeConfigResetParamsSchema,
  PluginRuntimeConfigSetParamsSchema,
  PluginVersionListParamsSchema
} from '@interface-adapter/contracts/dto/plugin.dto';
import {
  PluginDebugSessionConnectionKeyExchangeRequestDTOSchema,
  PluginDebugSessionCreateRequestDTOSchema,
  PluginDebugSessionGetParamsDTOSchema,
  PluginDebugSessionRevokeRequestDTOSchema
} from '@interface-adapter/contracts/dto/plugin-debug-session.dto';
import {
  ToolGetParamsDTOSchema,
  ToolListParamsDTOSchema,
  ToolRunInputDTOSchema
} from '@interface-adapter/contracts/dto/tool.dto';
import { ExternalDatasetContract } from '@interface-adapter/contracts/route/external-dataset.contract';
import { ModelContract } from '@interface-adapter/contracts/route/model.contract';
import { ModerationContract } from '@interface-adapter/contracts/route/moderation.contract';
import { PluginContract } from '@interface-adapter/contracts/route/plugin.contract';
import { PluginDebugSessionContract } from '@interface-adapter/contracts/route/plugin-debug-session.contract';
import { PluginServiceFeatureContract } from '@interface-adapter/contracts/route/plugin-service-feature.contract';
import { ToolContract } from '@interface-adapter/contracts/route/tool.contract';
import { WorkflowContract } from '@interface-adapter/contracts/route/workflow.contract';

import type { PluginSourceType } from '@domain/value-objects/plugin.vo';

import { RunToolWithStream } from './tool-stream';
import { ClientTransport } from './transport';
import type {
  ClientRequestOptions,
  ExternalDatasetDetailType,
  ExternalDatasetGetChunksParamsType,
  ExternalDatasetGetChunksResultType,
  ExternalDatasetGetDocumentParamsType,
  ExternalDatasetGetDocumentResultType,
  ExternalDatasetGetParamsType,
  ExternalDatasetListDatasetsParamsType,
  ExternalDatasetListDatasetsResultType,
  ExternalDatasetSearchParamsType,
  ExternalDatasetSearchResultType,
  ExternalDatasetValidateParamsType,
  ExternalDatasetValidateResultType,
  FastGPTPluginClientOptions,
  ModelListType,
  ModelPresetInstallResultType,
  ModelPresetRuntimeMetaType,
  ModelPresetSourceType,
  ModelProviderListType,
  ModerationCheckParamsType,
  ModerationDetailType,
  ModerationGetParamsType,
  ModerationResultType,
  PluginConfirmResultType,
  PluginDebugSessionConnectionKeyExchangeParamsType,
  PluginDebugSessionConnectionKeyExchangeResultType,
  PluginDebugSessionCreateParamsType,
  PluginDebugSessionCreateResultType,
  PluginDebugSessionRevokeParamsType,
  PluginDebugSessionRevokeResultType,
  PluginDebugSessionStatusParamsType,
  PluginDebugSessionStatusResultType,
  PluginDeleteParamsType,
  PluginInstallResultType,
  PluginListParamsType,
  PluginListType,
  PluginPruneDisabledResultType,
  PluginRuntimeConfigType,
  PluginServiceFeaturesType,
  PluginSourceRequestOptions,
  PluginStreamResponseDataType,
  PluginTagListType,
  PluginUniqueIdType,
  PluginUploadResultType,
  PluginVersionListParamsType,
  PluginVersionListType,
  RunToolStreamParams,
  ToolDetailType,
  ToolGetParamsType,
  ToolListParamsType,
  ToolListType,
  WorkflowListType
} from './types';
import { pluginTagList } from './types';

export class FastGPTPluginClient {
  private readonly transport: ClientTransport;
  private readonly toolRunner: RunToolWithStream;

  constructor(options: FastGPTPluginClientOptions) {
    this.transport = new ClientTransport(options);
    this.toolRunner = new RunToolWithStream(options);
  }

  async listModels(requestOptions?: ClientRequestOptions): Promise<ModelListType> {
    return this.transport.requestData<ModelListType>({
      path: this.withApiPath(ModelContract.List.meta.path),
      method: ModelContract.List.meta.method,
      signal: requestOptions?.signal
    });
  }

  async getModelProviders(requestOptions?: ClientRequestOptions): Promise<ModelProviderListType> {
    return this.transport.requestData<ModelProviderListType>({
      path: this.withApiPath(ModelContract.GetProviders.meta.path),
      method: ModelContract.GetProviders.meta.method,
      signal: requestOptions?.signal
    });
  }

  async getModelPresetMeta(
    requestOptions?: ClientRequestOptions
  ): Promise<ModelPresetRuntimeMetaType> {
    return this.transport.requestData<ModelPresetRuntimeMetaType>({
      path: this.withApiPath(ModelContract.GetPresetMeta.meta.path),
      method: ModelContract.GetPresetMeta.meta.method,
      signal: requestOptions?.signal
    });
  }

  async installModelPresets(
    files: (Blob | { file: Blob; filename?: string })[],
    requestOptions?: ClientRequestOptions & { source?: ModelPresetSourceType }
  ): Promise<ModelPresetInstallResultType> {
    const formData = new FormData();

    files.forEach((item, index) => {
      const file = item instanceof Blob ? item : item.file;
      const filename = item instanceof Blob ? undefined : item.filename;
      const defaultName =
        typeof File !== 'undefined' && file instanceof File
          ? file.name
          : `model-preset-${index}.pkg`;

      formData.append('files', file, filename ?? defaultName);
    });

    if (requestOptions?.source) {
      formData.append('source', requestOptions.source);
    }

    return this.transport.requestData<ModelPresetInstallResultType>({
      path: this.withApiPath(ModelContract.InstallPresets.meta.path),
      method: ModelContract.InstallPresets.meta.method,
      body: formData,
      signal: requestOptions?.signal
    });
  }

  async listWorkflows(requestOptions?: ClientRequestOptions): Promise<WorkflowListType> {
    return this.transport.requestData<WorkflowListType>({
      path: this.withApiPath(WorkflowContract.List.meta.path),
      method: WorkflowContract.List.meta.method,
      signal: requestOptions?.signal
    });
  }

  async getTool(
    params: ToolGetParamsType,
    requestOptions?: ClientRequestOptions
  ): Promise<ToolDetailType> {
    const query = ToolGetParamsDTOSchema.parse(params);

    return this.transport.requestData<ToolDetailType>({
      path: this.withApiPath(ToolContract.Get.meta.path),
      method: ToolContract.Get.meta.method,
      query,
      signal: requestOptions?.signal
    });
  }

  async listTools(
    params: ToolListParamsType = {},
    requestOptions?: ClientRequestOptions
  ): Promise<ToolListType> {
    const query = ToolListParamsDTOSchema.parse(params);

    return this.transport.requestData<ToolListType>({
      path: this.withApiPath(ToolContract.List.meta.path),
      method: ToolContract.List.meta.method,
      query,
      signal: requestOptions?.signal
    });
  }

  async getModeration(
    params: ModerationGetParamsType,
    requestOptions?: ClientRequestOptions
  ): Promise<ModerationDetailType> {
    const query = ModerationGetParamsDTOSchema.parse(params);

    return this.transport.requestData<ModerationDetailType>({
      path: this.withApiPath(ModerationContract.Get.meta.path),
      method: ModerationContract.Get.meta.method,
      query,
      signal: requestOptions?.signal
    });
  }

  async checkModeration(
    params: ModerationCheckParamsType,
    requestOptions?: ClientRequestOptions
  ): Promise<ModerationResultType> {
    const body = ModerationCheckInputDTOSchema.parse(params);

    return this.transport.requestData<ModerationResultType>({
      path: this.withApiPath(ModerationContract.Check.meta.path),
      method: ModerationContract.Check.meta.method,
      body,
      signal: requestOptions?.signal
    });
  }

  async getExternalDataset(
    params: ExternalDatasetGetParamsType,
    requestOptions?: ClientRequestOptions
  ): Promise<ExternalDatasetDetailType> {
    const query = ExternalDatasetGetParamsDTOSchema.parse(params);

    return this.transport.requestData<ExternalDatasetDetailType>({
      path: this.withApiPath(ExternalDatasetContract.Get.meta.path),
      method: ExternalDatasetContract.Get.meta.method,
      query,
      signal: requestOptions?.signal
    });
  }

  async searchExternalDataset(
    params: ExternalDatasetSearchParamsType,
    requestOptions?: ClientRequestOptions
  ): Promise<ExternalDatasetSearchResultType> {
    const body = ExternalDatasetSearchInputDTOSchema.parse(params);

    return this.transport.requestData<ExternalDatasetSearchResultType>({
      path: this.withApiPath(ExternalDatasetContract.Search.meta.path),
      method: ExternalDatasetContract.Search.meta.method,
      body,
      signal: requestOptions?.signal
    });
  }

  async validateExternalDataset(
    params: ExternalDatasetValidateParamsType,
    requestOptions?: ClientRequestOptions
  ): Promise<ExternalDatasetValidateResultType> {
    const body = ExternalDatasetValidateInputDTOSchema.parse(params);

    return this.transport.requestData<ExternalDatasetValidateResultType>({
      path: this.withApiPath(ExternalDatasetContract.Validate.meta.path),
      method: ExternalDatasetContract.Validate.meta.method,
      body,
      signal: requestOptions?.signal
    });
  }

  async listExternalDatasets(
    params: ExternalDatasetListDatasetsParamsType,
    requestOptions?: ClientRequestOptions
  ): Promise<ExternalDatasetListDatasetsResultType> {
    const body = ExternalDatasetListDatasetsInputDTOSchema.parse(params);

    return this.transport.requestData<ExternalDatasetListDatasetsResultType>({
      path: this.withApiPath(ExternalDatasetContract.ListDatasets.meta.path),
      method: ExternalDatasetContract.ListDatasets.meta.method,
      body,
      signal: requestOptions?.signal
    });
  }

  async getExternalDatasetDocument(
    params: ExternalDatasetGetDocumentParamsType,
    requestOptions?: ClientRequestOptions
  ): Promise<ExternalDatasetGetDocumentResultType> {
    const body = ExternalDatasetGetDocumentInputDTOSchema.parse(params);

    return this.transport.requestData<ExternalDatasetGetDocumentResultType>({
      path: this.withApiPath(ExternalDatasetContract.GetDocument.meta.path),
      method: ExternalDatasetContract.GetDocument.meta.method,
      body,
      signal: requestOptions?.signal
    });
  }

  async getExternalDatasetChunks(
    params: ExternalDatasetGetChunksParamsType,
    requestOptions?: ClientRequestOptions
  ): Promise<ExternalDatasetGetChunksResultType> {
    const body = ExternalDatasetGetChunksInputDTOSchema.parse(params);

    return this.transport.requestData<ExternalDatasetGetChunksResultType>({
      path: this.withApiPath(ExternalDatasetContract.GetChunks.meta.path),
      method: ExternalDatasetContract.GetChunks.meta.method,
      body,
      signal: requestOptions?.signal
    });
  }

  async uploadPlugin(
    files: (Blob | { file: Blob; filename?: string })[],
    requestOptions?: ClientRequestOptions & { source?: PluginSourceType }
  ): Promise<PluginUploadResultType> {
    const formData = new FormData();

    files.forEach((item, index) => {
      const file = item instanceof Blob ? item : item.file;
      const filename = item instanceof Blob ? undefined : item.filename;
      const defaultName =
        typeof File !== 'undefined' && file instanceof File ? file.name : `plugin-${index}.pkg`;

      formData.append('files', file, filename ?? defaultName);
    });
    if (requestOptions?.source) {
      formData.append('source', requestOptions.source);
    }

    return this.transport.requestData<PluginUploadResultType>({
      path: this.withApiPath(PluginContract.Upload.meta.path),
      method: PluginContract.Upload.meta.method,
      body: formData,
      signal: requestOptions?.signal
    });
  }

  async confirmPlugin(
    uniqueIds: PluginUniqueIdType[],
    requestOptions?: PluginSourceRequestOptions
  ): Promise<PluginConfirmResultType> {
    const payload = PluginConfirmParamsSchema.parse({
      uniqueIds,
      source: requestOptions?.source
    });

    return this.transport.requestData<PluginConfirmResultType>({
      path: this.withApiPath(PluginContract.Confirm.meta.path),
      method: PluginContract.Confirm.meta.method,
      body: payload,
      signal: requestOptions?.signal
    });
  }

  async pruneDisabledPlugins(
    requestOptions?: ClientRequestOptions
  ): Promise<PluginPruneDisabledResultType> {
    return this.transport.requestData<PluginPruneDisabledResultType>({
      path: this.withApiPath(PluginContract.PruneDisabled.meta.path),
      method: PluginContract.PruneDisabled.meta.method,
      signal: requestOptions?.signal
    });
  }

  async installPlugins(
    urls: string[],
    requestOptions?: PluginSourceRequestOptions
  ): Promise<PluginInstallResultType> {
    const payload = PluginInstallDTOSchema.request.parse({
      urls,
      source: requestOptions?.source
    });

    return this.transport.requestData<PluginInstallResultType>({
      path: this.withApiPath(PluginContract.Install.meta.path),
      method: PluginContract.Install.meta.method,
      body: payload,
      signal: requestOptions?.signal
    });
  }

  /** Restore retained files and runtime registration, scoped to one installation source. */
  async restorePlugin(params: { pluginId: string; version: string; etag: string; source?: string }, requestOptions?: ClientRequestOptions): Promise<void> {
    const body = PluginRestoreParamsSchema.parse(params);
    await this.transport.requestEmpty({ path: this.withApiPath(PluginContract.Restore.meta.path), method: PluginContract.Restore.meta.method, body, signal: requestOptions?.signal });
  }

  async deletePlugin(
    params: PluginDeleteParamsType,
    requestOptions?: ClientRequestOptions
  ): Promise<void> {
    const payload = PluginDeleteParamsSchema.parse(params);

    await this.transport.requestEmpty({
      path: this.withApiPath(PluginContract.Delete.meta.path),
      method: PluginContract.Delete.meta.method,
      body: payload,
      signal: requestOptions?.signal
    });
  }

  async listPlugins(
    params: PluginListParamsType = {},
    requestOptions?: ClientRequestOptions
  ): Promise<PluginListType> {
    const query = PluginListParamsSchema.parse(params);

    return this.transport.requestData<PluginListType>({
      path: this.withApiPath(PluginContract.List.meta.path),
      method: PluginContract.List.meta.method,
      query,
      signal: requestOptions?.signal
    });
  }

  async listPluginVersions(
    params: PluginVersionListParamsType,
    requestOptions?: ClientRequestOptions
  ): Promise<PluginVersionListType> {
    const query = PluginVersionListParamsSchema.parse(params);

    return this.transport.requestData<PluginVersionListType>({
      path: this.withApiPath(PluginContract.Versions.meta.path),
      method: PluginContract.Versions.meta.method,
      query,
      signal: requestOptions?.signal
    });
  }

  async listPluginTags(_requestOptions?: ClientRequestOptions): Promise<PluginTagListType> {
    return pluginTagList;
  }

  async getPluginServiceFeatures(
    requestOptions?: ClientRequestOptions
  ): Promise<PluginServiceFeaturesType> {
    return this.transport.requestData<PluginServiceFeaturesType>({
      path: this.withApiPath(PluginServiceFeatureContract.Get.meta.path),
      method: PluginServiceFeatureContract.Get.meta.method,
      signal: requestOptions?.signal
    });
  }

  async getPluginRuntimeConfig(
    pluginId: string,
    requestOptions?: ClientRequestOptions
  ): Promise<PluginRuntimeConfigType> {
    const payload = PluginRuntimeConfigGetParamsSchema.parse({ pluginId });

    return this.transport.requestData<PluginRuntimeConfigType>({
      path: this.withApiPath(PluginContract.RuntimeConfigGet.meta.path),
      method: PluginContract.RuntimeConfigGet.meta.method,
      body: payload,
      signal: requestOptions?.signal
    });
  }

  async setPluginRuntimeConfig(
    pluginId: string,
    config: PluginRuntimeConfigType,
    requestOptions?: ClientRequestOptions
  ): Promise<void> {
    const payload = PluginRuntimeConfigSetParamsSchema.parse({ pluginId, config });

    await this.transport.requestEmpty({
      path: this.withApiPath(PluginContract.RuntimeConfigSet.meta.path),
      method: PluginContract.RuntimeConfigSet.meta.method,
      body: payload,
      signal: requestOptions?.signal
    });
  }

  async resetPluginRuntimeConfig(
    pluginId: string,
    requestOptions?: ClientRequestOptions
  ): Promise<void> {
    const payload = PluginRuntimeConfigResetParamsSchema.parse({ pluginId });

    await this.transport.requestEmpty({
      path: this.withApiPath(PluginContract.RuntimeConfigReset.meta.path),
      method: PluginContract.RuntimeConfigReset.meta.method,
      body: payload,
      signal: requestOptions?.signal
    });
  }

  async createDebugSession(
    params: PluginDebugSessionCreateParamsType,
    requestOptions?: ClientRequestOptions
  ): Promise<PluginDebugSessionCreateResultType> {
    const payload = PluginDebugSessionCreateRequestDTOSchema.parse(params);

    return this.transport.requestData<PluginDebugSessionCreateResultType>({
      path: this.withApiPath(PluginDebugSessionContract.Create.meta.path),
      method: PluginDebugSessionContract.Create.meta.method,
      body: payload,
      signal: requestOptions?.signal
    });
  }

  async refreshDebugSessionKey(
    params: PluginDebugSessionCreateParamsType,
    requestOptions?: ClientRequestOptions
  ): Promise<PluginDebugSessionCreateResultType> {
    const payload = PluginDebugSessionCreateRequestDTOSchema.parse(params);

    return this.transport.requestData<PluginDebugSessionCreateResultType>({
      path: this.withApiPath(PluginDebugSessionContract.RefreshKey.meta.path),
      method: PluginDebugSessionContract.RefreshKey.meta.method,
      body: payload,
      signal: requestOptions?.signal
    });
  }

  async exchangeDebugSessionConnectionKey(
    params: PluginDebugSessionConnectionKeyExchangeParamsType,
    requestOptions?: ClientRequestOptions
  ): Promise<PluginDebugSessionConnectionKeyExchangeResultType> {
    const payload = PluginDebugSessionConnectionKeyExchangeRequestDTOSchema.parse(params);

    return this.transport.requestData<PluginDebugSessionConnectionKeyExchangeResultType>({
      path: this.withApiPath(PluginDebugSessionContract.ExchangeConnectionKey.meta.path),
      method: PluginDebugSessionContract.ExchangeConnectionKey.meta.method,
      body: payload,
      signal: requestOptions?.signal
    });
  }

  async getDebugSessionStatus(
    params: PluginDebugSessionStatusParamsType,
    requestOptions?: ClientRequestOptions
  ): Promise<PluginDebugSessionStatusResultType> {
    const query = PluginDebugSessionGetParamsDTOSchema.parse(params);

    return this.transport.requestData<PluginDebugSessionStatusResultType>({
      path: this.withApiPath(this.withTmbId(PluginDebugSessionContract.Status.meta.path, query.tmbId)),
      method: PluginDebugSessionContract.Status.meta.method,
      signal: requestOptions?.signal
    });
  }

  async revokeDebugSession(
    params: PluginDebugSessionRevokeParamsType,
    requestOptions?: ClientRequestOptions
  ): Promise<PluginDebugSessionRevokeResultType> {
    const payload = PluginDebugSessionRevokeRequestDTOSchema.parse({
      tmbId: params.tmbId,
      reason: params.reason
    });

    return this.transport.requestData<PluginDebugSessionRevokeResultType>({
      path: this.withApiPath(this.withTmbId(PluginDebugSessionContract.Revoke.meta.path, payload.tmbId)),
      method: PluginDebugSessionContract.Revoke.meta.method,
      body: payload,
      signal: requestOptions?.signal
    });
  }

  async runToolStream(
    params: RunToolStreamParams,
    requestOptions?: ClientRequestOptions
  ): Promise<PluginStreamResponseDataType> {
    ToolRunInputDTOSchema.parse(params);
    return this.toolRunner.run(params, requestOptions);
  }

  private withApiPath(path: string): string {
    return `/api${path}`;
  }

  private withTmbId(path: string, tmbId: string): string {
    return path.replace(':tmbId', encodeURIComponent(tmbId));
  }
}
