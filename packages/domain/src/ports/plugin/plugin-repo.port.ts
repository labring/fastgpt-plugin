import z from 'zod';

import {
  PluginBaseSchema,
  type PluginTagType,
  type PluginType,
  type PluginTypeType
} from '../../entities/plugin.entity';
import type { FileObject } from '../../value-objects/file/file-object.vo';
import type { PkgContentFileObjects } from '../../value-objects/file/pkg-file.vo';
import { I18nStringSchema } from '../../value-objects/i18n-string.vo';
import {
  PluginSourceSchema,
  type PluginSourceType,
  type PluginTagListType,
  type PluginUniqueIdType,
  type UserPluginIdType
} from '../../value-objects/plugin.vo';
import type { Result } from '../../value-objects/result.vo';

import type { ToolListInputType, ToolListOutputType } from './tool.port';

export const PluginListItemSchema = z.object({
  ...PluginBaseSchema.omit({
    versionDescription: true,
    permission: true
  }).shape,
  source: PluginSourceSchema,
  installationStatus: z.enum(['active', 'disabled']).optional(),
});

export type PluginListItemType = z.infer<typeof PluginListItemSchema>;

export type PluginListInputType = {
  includeDisabled?: boolean;
  /** 筛选类型 */
  types?: PluginTypeType[]; // 筛选 type
  /** 筛选标签 */
  tags?: PluginTagType[]; // 筛选 tag
  /** 操作符，默认为 or */
  op?: 'or' | 'and'; // 默认为 or
  /** 插件来源，默认只拉取 system 的*/
  sources?: PluginSourceType[];
};

export type PluginListOutputType = PluginListItemType[];

export const PluginVersionItemSchema = z.object({
  version: z.string(),
  versionDescription: I18nStringSchema.optional()
});

export type PluginVersionItemType = z.infer<typeof PluginVersionItemSchema>;

export type PluginVersionListInputType = {
  pluginId: string;
  source: PluginSourceType;
};

export type PluginVersionListOutputType = PluginVersionItemType[];

export type PluginCreateResultType = {
  runtimeRegistrationRequired: boolean;
  replacedInstallationIds?: PluginUniqueIdType[];
};

export type PluginConfirmResultType = PluginType & {
  runtimeRegistrationRequired?: boolean;
  idempotent?: boolean;
  replacedInstallationIds?: PluginUniqueIdType[];
};

export type PluginRollbackTargetStatusType = 'pending' | 'disabled';

export type PluginRollbackActivationInputType = {
  uniqueId: PluginUniqueIdType;
  source?: PluginSourceType;
  replacedInstallationIds?: PluginUniqueIdType[];
  rollbackStatus?: PluginRollbackTargetStatusType;
};

export type PluginDeleteInputType =
  | (Required<Pick<UserPluginIdType, 'pluginId' | 'source' | 'version'>> & {
      scope?: 'version';
    })
  | (Required<Pick<UserPluginIdType, 'pluginId' | 'source'>> & {
      scope: 'allVersions';
    });

export type PluginDeleteResultType = {
  plugins: {
    plugin: PluginType;
    disabled: boolean;
  }[];
};

/** 操作 Plugin S3, Mongo，本地缓存, 代码里面的静态配置 ...*/
export interface PluginRepoPort {
  /** 获取 pending 的 plugin id */
  getPendingPluginIds(source?: PluginSourceType): Promise<Result<PluginUniqueIdType[]>>;
  /** 创建插件 */
  createPlugin(arg: {
    plugin: PluginType;
    pending?: boolean;
    source?: PluginSourceType;
    files: PkgContentFileObjects;
  }): Promise<Result<PluginCreateResultType>>;

  /** 移除某个插件的 pending 状态 */
  confirmPlugin(
    uniqueId: PluginUniqueIdType,
    source?: PluginSourceType,
    restore?: boolean
  ): Promise<Result<PluginConfirmResultType>>;
  rollbackPluginActivation(input: PluginRollbackActivationInputType): Promise<Result>;
  /** 删除 pending 插件及其临时文件 */
  deletePendingPlugin(uniqueId: PluginUniqueIdType, source?: PluginSourceType): Promise<Result>;
  /** 删除指定 source 下的安装关系；没有其他 source 引用时才禁用插件实体 */
  deletePluginInstallation(
    input: PluginDeleteInputType
  ): Promise<Result<PluginDeleteResultType>>;

  /** 仅读取插件元数据（不拉取远端或本地 index.js） */
  getPluginMetaById(uniqueId: PluginUniqueIdType): Promise<Result<PluginType>>;

  /** 获取某个插件信息 */
  getPluginById(
    uniqueId: PluginUniqueIdType
  ): Promise<Result<{ info: PluginType; indexFile: FileObject; entryFilePath: string }>>;

  getPluginsByPluginId(pluginId: string): Promise<Result<PluginType[]>>;
  getPluginByUserPluginId(userPluginId: UserPluginIdType): Promise<Result<PluginType>>;
  listVersions(arg: PluginVersionListInputType): Promise<Result<PluginVersionListOutputType>>;

  /** 列出所有插件 */
  list(arg: PluginListInputType): Promise<Result<PluginListOutputType>>;
  listToolSummaries(arg: ToolListInputType): Promise<Result<ToolListOutputType>>;
  listActive(): Promise<Result<PluginType[]>>;
  disablePlugins(uniqueIds: PluginUniqueIdType[]): Promise<Result>;
  disableUnreferencedPlugins(
    uniqueIds: PluginUniqueIdType[]
  ): Promise<Result<{ plugins: PluginUniqueIdType[] }>>;
  pruneDisabled(): Promise<Result<{ count: number; plugins: PluginUniqueIdType[] }>>;

  listTags(): Promise<Result<PluginTagListType>>;

  // File-Store
  // Remote
  getPluginFileAccessURL(
    uniqueId: PluginUniqueIdType,
    filePath: string[],
    pending: boolean,
    source?: PluginSourceType
  ): Promise<Result<string>>;
}
