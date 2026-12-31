export { FastGPTPluginClient } from './client';
export { RunToolWithStream } from './tool-stream';
export type {
  AIProxyChannelItemType as AiproxyMapProviderItemType,
  ClientRequestOptions,
  EmbeddingModelItemType,
  ExternalDatasetChunkType,
  ExternalDatasetDetailType,
  ExternalDatasetDocumentChunkType,
  ExternalDatasetEventNameType,
  ExternalDatasetGetChunksInputType,
  ExternalDatasetGetChunksParamsType,
  ExternalDatasetGetChunksResultType,
  ExternalDatasetGetDocumentInputType,
  ExternalDatasetGetDocumentParamsType,
  ExternalDatasetGetDocumentResultType,
  ExternalDatasetGetParamsType,
  ExternalDatasetListDatasetsInputType,
  ExternalDatasetListDatasetsParamsType,
  ExternalDatasetListDatasetsResultType,
  ExternalDatasetMetaType,
  ExternalDatasetRemoteItemType,
  ExternalDatasetSearchInputType,
  ExternalDatasetSearchParamsType,
  ExternalDatasetSearchResultType,
  ExternalDatasetType,
  ExternalDatasetValidateParamsType,
  ExternalDatasetValidateResultType,
  FastGPTPluginClientOptions,
  I18nStringStrictType,
  I18nStringType,
  JsonObject,
  LLMModelItemType,
  ModelItemType,
  ModelListType,
  ModelPresetDataType,
  ModelPresetInstallResultType,
  ModelPresetMetaType,
  ModelPresetModelSummaryType,
  ModelPresetPluginType,
  ModelPresetProviderMetaItemType,
  ModelPresetRuntimeMetaType,
  ModelPresetSourceType,
  ModelProviderItemType,
  ModelProviderListType,
  ModerationCheckParamsType,
  ModerationDetailType,
  ModerationGetParamsType,
  ModerationHitType,
  ModerationLabelType,
  ModerationResultType,
  ModerationVerdictType,
  PluginConfirmResultType,
  PluginDebugSessionConnectionKeyExchangeParamsType,
  PluginDebugSessionConnectionKeyExchangeResultType,
  PluginDebugSessionCreateParamsType,
  PluginDebugSessionCreateResultType,
  PluginDebugSessionRevokeParamsType,
  PluginDebugSessionRevokeResultType,
  PluginDebugSessionStatusParamsType,
  PluginDebugSessionStatusResultType,
  PluginDebugSessionStatusType,
  PluginDeleteParamsType,
  PluginInstallFailureType,
  PluginInstallResultType,
  PluginListItemType,
  PluginListParamsType,
  PluginListType,
  PluginPermissionEnumType,
  PluginPruneDisabledResultType,
  PluginRuntimeConfigType,
  PluginServiceFeaturesType,
  PluginSourceRequestOptions,
  PluginSourceType,
  PluginStreamAnswerType,
  PluginStreamMessageType,
  PluginStreamResponseDataType,
  PluginSummaryType,
  PluginTagListItemType,
  PluginTagListType,
  PluginTagType,
  PluginTypeType,
  PluginUniqueIdType,
  PluginUploadFailureType,
  PluginUploadResultType,
  PluginVersionItemType,
  PluginVersionListParamsType,
  PluginVersionListType,
  ReasoningEffortLevelType,
  RerankModelItemType,
  RunToolStreamParams,
  STTModelItemType,
  SystemVarType,
  ToolDetailType,
  ToolGetParamsType,
  ToolListItemType,
  ToolListParamsType,
  ToolListType,
  ToolMessageContentPartType,
  ToolRunInputType,
  TTSModelItemType,
  WorkflowListType,
  WorkflowTemplateType
} from './types';
export { PluginPermissionEnum, PluginPermissionEnumSchema } from './types';
export { ToolMessageContentPartSchema } from './types';
export { pluginTagList } from './types';

/**
 * 内容审查（moderation）标准结构的运行时 zod schema。
 *
 * 这里额外导出 schema（而不只是 type），是因为宿主（FastGPT）需要在 API 边界用 `parse` 做运行时
 * 校验；只导出 type 会让宿主不得不手写一份同构 schema，两份契约会漂移。
 */
export {
  ModelPresetAIProxyChannelSchema,
  ModelPresetDataSchema,
  ModelPresetMetaSchema,
  ModelPresetModelSummarySchema,
  ModelPresetPluginSchema,
  ModelPresetProviderSchema,
  ModelPresetSourceSchema
} from '@domain/entities/model-preset.entity';
export { ModerationDetailSchema } from '@domain/ports/plugin/moderation.port';
export type { ModerationCheckInputType } from '@domain/value-objects/moderation.vo';
export {
  ModerationCheckInputSchema,
  ModerationCheckPayloadSchema,
  ModerationCheckRunInputSchema,
  ModerationHitSchema,
  ModerationLabelSchema,
  ModerationResultSchema,
  ModerationVerdictSchema
} from '@domain/value-objects/moderation.vo';

/**
 * 第三方知识库（externalDataset）标准结构的运行时 zod schema。
 */
export {
  ExternalDatasetEventNameSchema,
  ExternalDatasetMetaSchema,
  ExternalDatasetSchema
} from '@domain/entities/external-dataset.entity';
export { ExternalDatasetDetailSchema } from '@domain/ports/plugin/external-dataset.port';
export {
  ExternalDatasetChunkSchema,
  ExternalDatasetDocumentChunkSchema,
  ExternalDatasetGetChunksInputSchema,
  ExternalDatasetGetChunksPayloadSchema,
  ExternalDatasetGetChunksResultSchema,
  ExternalDatasetGetChunksRunInputSchema,
  ExternalDatasetGetDocumentInputSchema,
  ExternalDatasetGetDocumentPayloadSchema,
  ExternalDatasetGetDocumentResultSchema,
  ExternalDatasetGetDocumentRunInputSchema,
  ExternalDatasetListDatasetsInputSchema,
  ExternalDatasetListDatasetsPayloadSchema,
  ExternalDatasetListDatasetsResultSchema,
  ExternalDatasetListDatasetsRunInputSchema,
  ExternalDatasetRemoteItemSchema,
  ExternalDatasetSearchInputSchema,
  ExternalDatasetSearchPayloadSchema,
  ExternalDatasetSearchResultSchema,
  ExternalDatasetSearchRunInputSchema,
  ExternalDatasetValidatePayloadSchema,
  ExternalDatasetValidateResultSchema,
  ExternalDatasetValidateRunInputSchema,
  MAX_EXTERNAL_DATASET_CHUNK_BATCH_SIZE
} from '@domain/value-objects/external-dataset.vo';

// PKG 解析
export type {
  ParsedPkgFile,
  ParsedPkgFiles,
  ParsePkgParams
} from '@infrastructure/plugin/utils/pkg-parser';
export { parsePkg } from '@infrastructure/plugin/utils/pkg-parser';
export { type AIProxyChannelsType } from '@infrastructure/static-data/models/type';
