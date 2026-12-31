/**
 * Plugin Manager
 * 1. 载入插件，管理插件在运行时的声明周期
 * 2. 运行插件
 * 3. 获取插件的信息
 */

import { Mutex } from 'es-toolkit';

import type { PluginRepoPort } from '@domain/ports/plugin/plugin-repo.port';
import {
  isPluginEventSupported,
  type PluginInvokeEventNameType,
  type PluginRuntimeInvokeOptions,
  type PluginRuntimeManagerPort
} from '@domain/ports/plugin/plugin-runtime-manager.port';
import { createError, type RegisteredError } from '@domain/value-objects/error.vo';
import type { I18nStringType } from '@domain/value-objects/i18n-string.vo';
import type { PluginUniqueIdType } from '@domain/value-objects/plugin.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import type { StreamData } from '@domain/value-objects/stream.vo';
import {
  type SystemVarType,
  toPluginRuntimeSystemVar
} from '@domain/value-objects/system-var.vo';
import { ErrorCode } from '@infrastructure/errors/error.registry';
import type { RedisClient } from '@infrastructure/redis/redis-client';
import { isAbortError } from '@shared/utils/abort';

import { env } from '../../../../env';
import { getLogger, mod } from '../../../../logger';
import { getRuntimeMetrics, registerRuntimeGaugeSource } from '../../../../metrics';
import { VersionKeyStore } from '../../../../redis/version-key';
import type { MongoClient } from '../../../../storage/mongo';
import { PluginRuntimeConfigRepo } from '../../plugin-runtime-config.repo';

import { PluginService } from './service/index';
import { LOCAL_POOL_DEFAULT_PLUGIN_CONFIG, LOCAL_POOL_GLOBAL_SERVICE_CONFIG } from './const';
import type {
  DestroyOptions,
  GlobalMetrics,
  LocalPoolGlobalConfigType,
  LocalPoolPluginConfigType,
  LocalPoolPluginItemType,
  LocalPoolServiceConfigType,
  ServiceMetrics
} from './types';
import { LocalPoolPluginConfigSchema } from './types';

export type LocalPoolPluginRuntimeManagerDeps = {
  mongoClient: MongoClient;
  redisClient: RedisClient;
  pluginRepo: PluginRepoPort;
};

type RegisterOptions = Partial<LocalPoolPluginConfigType> & {
  publishVersionKey?: boolean;
};

const MIN_HEALTH_CHECK_ERROR_RATE_SAMPLES = 10;
const HEALTH_CHECK_ERROR_RATE_THRESHOLD = 0.5;

// ============ PluginManager ============

/**
 * 插件运行时管理器。
 * 底层是 IPC 通信，只允许 Node.js 环境使用。
 */
export class LocalPoolPluginRuntimeManager
  implements PluginRuntimeManagerPort<LocalPoolPluginConfigType, ServiceMetrics>
{
  /** manager 级别的配置 */
  private readonly managerConfig: LocalPoolGlobalConfigType;
  /** 插件状态缓存 */
  private readonly plugins = new Map<string, LocalPoolPluginItemType>();
  /** key: pluginId, value: 这个 pluginId 对应的所有 runtimeId（包含共享池与租户分池） */
  private readonly pluginIdMap = new Map<string, string[]>();
  /** 并发租户池懒创建去重表，避免同租户首个并发请求重复建池 */
  private readonly pendingTenantRegistrations = new Map<
    string,
    Promise<LocalPoolPluginItemType | undefined>
  >();
  /** 注册中的插件预留的 minPods，避免并发注册同时通过全局配额检查 */
  private pendingPodReservations = 0;
  private versionKeyStore: VersionKeyStore;

  /** 插件运行时配置仓储 */
  private readonly configRepo: PluginRuntimeConfigRepo<LocalPoolPluginConfigType>;
  private logger = getLogger(mod.tool);
  private unregisterMetricsGaugeSource: (() => void) | null = null;

  /** manager 是否销毁（销毁则不再接收请求） */
  private destroyed = false;
  /** 定时健康检查 */
  private healthCheckTimer: NodeJS.Timeout | null = null;
  private readonly unhealthyErrorRatePlugins = new Set<string>();

  // 单例相关
  private static instance: LocalPoolPluginRuntimeManager;

  public static getInstance(deps: LocalPoolPluginRuntimeManagerDeps) {
    if (!LocalPoolPluginRuntimeManager.instance)
      LocalPoolPluginRuntimeManager.instance = new LocalPoolPluginRuntimeManager(deps);
    return LocalPoolPluginRuntimeManager.instance;
  }

  protected constructor(private deps: LocalPoolPluginRuntimeManagerDeps) {
    this.managerConfig = {
      healthCheckInterval: env.POOL_HEALTH_CHECK_INTERVAL,
      maxTotalPods: env.POOL_MAX_TOTAL_PODS
    };
    this.versionKeyStore = new VersionKeyStore(
      {
        redisClient: this.deps.redisClient
      },
      'plugin-runtime'
    );
    this.configRepo = new PluginRuntimeConfigRepo(
      {
        mongoClient: this.deps.mongoClient
      },
      LOCAL_POOL_DEFAULT_PLUGIN_CONFIG
    );
    this.unregisterMetricsGaugeSource = registerRuntimeGaugeSource({
      runtimeMode: 'localPool',
      getGlobalMetrics: () => this.getGlobalMetricsSnapshot()
    });
    this.startHealthCheck();
  }

  async globalStatus(): Promise<Result<GlobalMetrics>> {
    return successResult(this.getGlobalMetricsSnapshot());
  }

  /** uniqueId（及可选 teamId）转为 runtimeId 字符串，后缀拼接 teamId 保持指标属性解析位次不变 */
  private getRuntimeId({ etag, pluginId, version }: PluginUniqueIdType, teamId?: string) {
    const baseId = `localPool@${pluginId}@${version}@${etag}`;
    return teamId ? `${baseId}@${teamId}` : baseId;
  }

  private getConfigVersionKey(pluginId: string) {
    return `localPoolConfig@${pluginId}`;
  }

  /**
   * 获得一个插件实例，检查该插件的 VersionKey，如果已经过期，则需要立即触发更新。
   * 当传入 teamId 时（非 system 来源插件），在校验基础插件版本后懒创建/复用租户隔离池。
   */
  private async getPlugin(uniqueId: PluginUniqueIdType, teamId?: string) {
    const baseRuntimeId = this.getRuntimeId(uniqueId);
    const configVersionKey = this.getConfigVersionKey(uniqueId.pluginId);
    const [runtimeVersionExpired, configVersionExpired] = await Promise.all([
      this.versionKeyStore.isVersionKeyExpired(baseRuntimeId),
      this.versionKeyStore.isVersionKeyExpired(configVersionKey)
    ]);

    if (runtimeVersionExpired || configVersionExpired) {
      // 缓存过期，获取新数据

      // 1. 获取旧 service（含该版本关联的租户池）, 停机
      if (this.plugins.has(baseRuntimeId)) {
        await this.unregister(uniqueId);
      } else {
        await this.destroyTenantPoolsForBaseRuntime(uniqueId.pluginId, baseRuntimeId);
      }

      const [, registerErr] = await this.register(uniqueId, {
        publishVersionKey: false
      });
      if (registerErr) {
        return undefined;
      }

      await Promise.all([
        this.versionKeyStore.syncVersionKey(baseRuntimeId),
        this.versionKeyStore.syncVersionKey(configVersionKey)
      ]);
    }

    const basePlugin = this.plugins.get(baseRuntimeId);
    if (!basePlugin) {
      return undefined;
    }

    if (!teamId) {
      return basePlugin;
    }

    return this.getOrCreateTenantPlugin(uniqueId, basePlugin, teamId);
  }

  private async getOrCreateTenantPlugin(
    uniqueId: PluginUniqueIdType,
    basePlugin: LocalPoolPluginItemType,
    teamId: string
  ): Promise<LocalPoolPluginItemType | undefined> {
    const baseRuntimeId = this.getRuntimeId(uniqueId);
    const tenantRuntimeId = this.getRuntimeId(uniqueId, teamId);
    const existing = this.plugins.get(tenantRuntimeId);
    if (existing) {
      return existing;
    }

    const inflight = this.pendingTenantRegistrations.get(tenantRuntimeId);
    if (inflight) {
      return inflight;
    }

    const createPromise = (async (): Promise<LocalPoolPluginItemType | undefined> => {
      const doubleChecked = this.plugins.get(tenantRuntimeId);
      if (doubleChecked) {
        return doubleChecked;
      }
      if (this.destroyed) {
        return undefined;
      }

      const tenantPluginConfig: LocalPoolPluginConfigType = {
        ...basePlugin.config,
        minPods: 0
      };
      const svcConfig = this.toServiceConfig(tenantPluginConfig);
      const service = new PluginService(
        tenantRuntimeId,
        basePlugin.filePath,
        svcConfig,
        {
          ...this.createServiceCallbacks(tenantRuntimeId),
          onIdleEmpty: () => {
            this.evictIdleTenantPool(uniqueId.pluginId, tenantRuntimeId, service);
          }
        },
        basePlugin.meta.permission ?? []
      );

      try {
        await service.initialize();
      } catch (error) {
        this.logger.error('Failed to initialize tenant plugin runtime', {
          pluginId: tenantRuntimeId,
          error
        });
        await service.destroy().catch(() => {});
        return undefined;
      }

      if (this.destroyed || !this.plugins.has(baseRuntimeId)) {
        await service.destroy().catch(() => {});
        return undefined;
      }

      const item: LocalPoolPluginItemType = {
        config: tenantPluginConfig,
        filePath: basePlugin.filePath,
        service,
        meta: basePlugin.meta,
        mutex: new Mutex(),
        teamId,
        baseRuntimeId
      };
      this.plugins.set(tenantRuntimeId, item);
      this.addPluginRuntimeId(uniqueId.pluginId, tenantRuntimeId);
      return item;
    })();

    this.pendingTenantRegistrations.set(tenantRuntimeId, createPromise);
    try {
      return await createPromise;
    } finally {
      this.pendingTenantRegistrations.delete(tenantRuntimeId);
    }
  }

  private evictIdleTenantPool(
    pluginId: string,
    tenantRuntimeId: string,
    service: PluginService
  ): void {
    const current = this.plugins.get(tenantRuntimeId);
    if (!current || current.service !== service) {
      return;
    }

    const metrics = service.getMetrics();
    if (metrics.pods.total > 0 || metrics.pods.pending > 0 || metrics.queueLength > 0) {
      return;
    }

    this.plugins.delete(tenantRuntimeId);
    this.unhealthyErrorRatePlugins.delete(tenantRuntimeId);
    this.removePluginRuntimeId(pluginId, tenantRuntimeId);
    void service.destroy().catch((error) => {
      this.logger.warn('Failed to destroy evicted idle tenant plugin service', {
        pluginId: tenantRuntimeId,
        error
      });
    });
  }

  private async destroyTenantPoolsForBaseRuntime(
    pluginId: string,
    baseRuntimeId: string
  ): Promise<void> {
    const tenantEntries = [...this.plugins.entries()].filter(
      ([, item]) => item.baseRuntimeId === baseRuntimeId
    );
    if (tenantEntries.length === 0) {
      return;
    }

    await Promise.all(
      tenantEntries.map(async ([tenantRuntimeId, item]) => {
        this.plugins.delete(tenantRuntimeId);
        this.unhealthyErrorRatePlugins.delete(tenantRuntimeId);
        this.removePluginRuntimeId(pluginId, tenantRuntimeId);
        await item.service.destroy();
      })
    );
  }

  private createServiceCallbacks(id: string) {
    return {
      onPodCreated: () => {
        const totalPods = this.getTotalPodsIncludingReservations();
        if (totalPods > this.managerConfig.maxTotalPods) {
          this.logger.warn('Plugin runtime exceeded global pod quota', {
            current: totalPods,
            max: this.managerConfig.maxTotalPods,
            pluginId: id
          });
        }
      },
      onPodStartup: ({ outcome }: { outcome: 'success' | 'failure' | 'timeout' }) => {
        getRuntimeMetrics().recordPodStartup({
          ...toRuntimeMetricAttributes(id),
          outcome
        });
      },
      onRequestCompleted: ({ duration }: { requestId: string; duration: number }) => {
        this.logger.debug(`Plugin request completed`, { pluginId: id, duration });
      },
      onRequestFailed: ({ error }: { requestId: string; error: unknown }) => {
        if (isAbortError(error)) {
          this.logger.debug(`Plugin request aborted`, { pluginId: id });
          return;
        }
        this.logger.error(`Plugin request failed`, { pluginId: id, error });
      },
      onPodLog: ({
        podId,
        stream,
        message
      }: {
        podId: string;
        stream: 'stdout' | 'stderr';
        message: string;
      }) => {
        const prefix = `[plugin:${id}][pod:${podId.slice(0, 8)}]`;
        this.logger.debug(`${prefix} ${message}`, {
          pluginId: id,
          podId,
          stream
        });
      }
    };
  }

  // ========================================
  //                  公开接口
  // ========================================

  async getConfig(pluginId: string): Promise<Result<LocalPoolPluginConfigType>> {
    const [config, err] = await this.configRepo.getPluginRuntimeConfig(pluginId);
    if (err) {
      return failureResult(createError(ErrorCode.pluginRuntimeConfigLoadFailed, { cause: err }));
    }
    const [pluginConfig, parseErr] = this.parsePluginConfig(config);
    if (parseErr) {
      return failureResult(parseErr);
    }

    return successResult(pluginConfig);
  }

  async updateConfig(pluginId: string, config: LocalPoolPluginConfigType): Promise<Result> {
    const [pluginConfig, parseErr] = this.parsePluginConfig(config);
    if (parseErr) {
      return failureResult(parseErr);
    }

    const [, err] = await this.configRepo.savePluginRuntimeConfig(pluginId, pluginConfig);
    if (err) {
      return failureResult(createError(ErrorCode.pluginRuntimeConfigUpdateFailed, { cause: err }));
    }

    const updatedLocalRuntime = await this.updateLoadedPluginConfigs(pluginId, pluginConfig);
    await this.versionKeyStore.refreshVersionKey(this.getConfigVersionKey(pluginId), {
      syncLocal: updatedLocalRuntime
    });

    return successResult({});
  }

  async resetConfig(pluginId: string): Promise<Result> {
    const [config, err] = await this.configRepo.resetPluginRuntimeConfig(pluginId);
    if (err) {
      return failureResult(createError(ErrorCode.pluginRuntimeConfigResetFailed, { cause: err }));
    }

    const [pluginConfig, parseErr] = this.parsePluginConfig(config);
    if (parseErr) {
      return failureResult(parseErr);
    }

    const updatedLocalRuntime = await this.updateLoadedPluginConfigs(pluginId, pluginConfig);
    await this.versionKeyStore.refreshVersionKey(this.getConfigVersionKey(pluginId), {
      syncLocal: updatedLocalRuntime
    });

    return successResult({});
  }

  async status(uniqueId: PluginUniqueIdType): Promise<Result<ServiceMetrics>> {
    const metric = this.getPluginMetrics(this.getRuntimeId(uniqueId));
    return successResult(metric);
  }

  async shutdown(timeout?: number): Promise<Result> {
    try {
      await this.destroy({
        timeout,
        force: false
      });
    } catch (err) {
      return failureResult(createError(ErrorCode.pluginRuntimeShutdownFailed, { cause: err }));
    }
    return successResult({});
  }

  // ============ 注册 / 注销 ============

  /**
   * 注册一个插件。
   * IPC 模式下会初始化进程池（minPods 个 Pod 立即启动）。
   */
  async register(uniqueId: PluginUniqueIdType, options: RegisterOptions = {}): Promise<Result> {
    const id = this.getRuntimeId(uniqueId);
    if (this.destroyed)
      return failureResult(createError(ErrorCode.pluginRuntimeManagerDestroyed));

    if (this.plugins.has(id))
      return failureResult(createError(ErrorCode.pluginRuntimeAlreadyRegistered));

    const [config, configErr] = await this.configRepo.getPluginRuntimeConfig(uniqueId.pluginId);

    if (configErr) {
      return failureResult(
        createError(ErrorCode.pluginRuntimeConfigLoadFailed, { cause: configErr })
      );
    }

    const [pluginConfig, parseErr] = this.parsePluginConfig(config);
    if (parseErr) {
      return failureResult(parseErr);
    }

    const svcConfig = this.toServiceConfig(pluginConfig);

    // 检查并预留全局 Pod 配额。预留会持续到注册流程结束，覆盖异步初始化期间的窗口。
    const currentPods = this.getTotalPodsIncludingReservations();
    if (currentPods + svcConfig.minPods > this.managerConfig.maxTotalPods) {
      this.logger.warn('Plugin registration rejected because pod quota was exceeded', {
        current: currentPods,
        requested: svcConfig.minPods,
        max: this.managerConfig.maxTotalPods,
        pluginId: id
      });

      return failureResult(
        createError(ErrorCode.pluginRuntimePodQuotaExceeded, {
          message: `Pod quota exceeded: current=${currentPods}, required=${svcConfig.minPods}, max=${this.managerConfig.maxTotalPods}`,
          reason: {
            en: `Pod quota exceeded: current=${currentPods}, required=${svcConfig.minPods}, max=${this.managerConfig.maxTotalPods}`,
            'zh-CN': `Pod 配额超出：当前=${currentPods}, 需要=${svcConfig.minPods}, 最大=${this.managerConfig.maxTotalPods}`
          },
          data: {
            currentPods,
            requestedPods: svcConfig.minPods,
            maxTotalPods: this.managerConfig.maxTotalPods,
            pluginId: id
          }
        })
      );
    }

    try {
      this.pendingPodReservations += svcConfig.minPods;

      const [info, err] = await this.deps.pluginRepo.getPluginById(uniqueId);
      if (err) {
        return failureResult(
          createError(ErrorCode.pluginRuntimePluginInfoLoadFailed, { cause: err })
        );
      }
      const service = new PluginService(
        id,
        info.entryFilePath,
        svcConfig,
        this.createServiceCallbacks(id),
        info.info.permission ?? []
      );

      try {
        await service.initialize();
      } catch (error) {
        return failureResult(
          createError(ErrorCode.pluginRuntimeInitializeFailed, {
            cause: error,
            data: {
              pluginId: id
            }
          })
        );
      }

      this.plugins.set(id, {
        config: pluginConfig,
        filePath: info.entryFilePath,
        service,
        meta: info.info,
        mutex: new Mutex()
      });
      this.addPluginRuntimeId(uniqueId.pluginId, id);
      await Promise.all([
        options.publishVersionKey ?? true
          ? this.versionKeyStore.ensureVersionKey(id)
          : this.versionKeyStore.syncVersionKey(id),
        this.versionKeyStore.syncVersionKey(this.getConfigVersionKey(uniqueId.pluginId))
      ]);

      return successResult({});
    } finally {
      this.pendingPodReservations -= svcConfig.minPods;
    }
  }

  /**
   * 注销一个插件，优雅关闭其进程池。
   */
  async unregister(
    uniqueId: PluginUniqueIdType,
    options?: {
      replacementUniqueId?: PluginUniqueIdType;
      source?: string;
      fullyDisabled?: boolean;
    }
  ): Promise<Result> {
    if (options?.fullyDisabled === false) {
      return successResult({});
    }
    const id = this.getRuntimeId(uniqueId);

    const record = this.plugins.get(id);
    if (!record) {
      return failureResult(createError(ErrorCode.pluginRuntimePluginNotFound));
    }

    if (options?.replacementUniqueId) {
      const replacementId = this.getRuntimeId(options.replacementUniqueId);
      const replacement = this.plugins.get(replacementId);
      if (!replacement) {
        return failureResult(createError(ErrorCode.pluginRuntimeReplacementPluginNotFound));
      }

      await record.service.drainTo(replacement.service);
    } else {
      await record.service.destroy();
    }

    this.plugins.delete(id);
    this.unhealthyErrorRatePlugins.delete(id);
    this.removePluginRuntimeId(uniqueId.pluginId, id);
    await this.destroyTenantPoolsForBaseRuntime(uniqueId.pluginId, id);
    return successResult({});
  }

  async invoke<
    E extends PluginInvokeEventNameType,
    P = unknown,
    R = unknown,
    S extends boolean = boolean
  >({
    uniqueId,
    eventName,
    payload,
    returnStream,
    options
  }: {
    uniqueId: PluginUniqueIdType;
    eventName: E;
    payload: P;
    returnStream: S;
    options?: PluginRuntimeInvokeOptions;
  }): Promise<Result<S extends true ? StreamData<R> : R>> {
    if (this.destroyed)
      return failureResult(createError(ErrorCode.pluginRuntimeManagerDestroyed));

    const source = options?.source ?? 'system';
    const isTenantIsolated = source !== 'system';
    const teamId = options?.teamId?.trim() || undefined;

    if (isTenantIsolated && !teamId) {
      return failureResult(
        createError(ErrorCode.pluginRuntimeTenantRequired, {
          data: {
            pluginId: uniqueId.pluginId,
            source
          }
        })
      );
    }

    const plugin = await this.getPlugin(uniqueId, isTenantIsolated ? teamId : undefined);
    if (!plugin) return failureResult(createError(ErrorCode.pluginRuntimePluginNotFound));

    // 判断插件是否能调用这个方法
    if (isPluginEventSupported(plugin.meta.type, eventName)) {
      try {
        const sanitizedPayload = sanitizeLocalPoolPayload(payload);
        const result = await plugin.service.invoke<P, R, S>({
          eventName,
          payload: sanitizedPayload,
          returnStream,
          options
        });
        return successResult(result);
      } catch (error) {
        return failureResult(toInvokeFailureError(error));
      }
    }
    return failureResult(createError(ErrorCode.pluginRuntimeEventNotSupported));
  }

  // ============ 指标 ============

  getPluginMetrics(id: string): ServiceMetrics {
    const record = this.plugins.get(id);
    if (!record) throw new Error(`Plugin not found: ${id}`);
    return record.service.getMetrics();
  }

  // ============ 销毁 ============

  private async destroy(options?: DestroyOptions): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;

    if (this.healthCheckTimer) {
      clearInterval(this.healthCheckTimer);
      this.healthCheckTimer = null;
    }
    this.unregisterMetricsGaugeSource?.();
    this.unregisterMetricsGaugeSource = null;

    await Promise.all([...this.plugins.values()].map(({ service }) => service.destroy(options)));
    this.plugins.clear();
    this.unhealthyErrorRatePlugins.clear();
  }

  // ============ 内部 ============

  private getTotalPods(): number {
    let total = 0;
    for (const { service } of this.plugins.values()) {
      total += service.getMetrics().pods.total;
    }
    return total;
  }

  private getTotalPodsIncludingReservations(): number {
    return this.getTotalPods() + this.pendingPodReservations;
  }

  private getGlobalMetricsSnapshot(): GlobalMetrics {
    const totalPods = this.getTotalPods();
    const services = Object.fromEntries(
      [...this.plugins.entries()].map(([id, { service }]) => [id, service.getMetrics()])
    );

    return {
      services,
      totalPods,
      totalRequests: Object.values(services).reduce((sum, m) => sum + m.totalRequests, 0),
      totalServices: Object.keys(services).length
    } satisfies GlobalMetrics;
  }

  private toServiceConfig(config: LocalPoolPluginConfigType): LocalPoolServiceConfigType {
    return {
      ...config,
      ...LOCAL_POOL_GLOBAL_SERVICE_CONFIG
    };
  }

  private parsePluginConfig(config: LocalPoolPluginConfigType): Result<LocalPoolPluginConfigType> {
    const result = LocalPoolPluginConfigSchema.safeParse(config);

    if (!result.success) {
      return failureResult(createError(ErrorCode.pluginRuntimeConfigInvalid, { cause: result.error }));
    }

    return successResult(result.data);
  }

  private async updateLoadedPluginConfigs(
    pluginId: string,
    pluginConfig: LocalPoolPluginConfigType
  ): Promise<boolean> {
    const pluginRuntimeIds = this.pluginIdMap.get(pluginId) ?? [];
    let updatedLocalRuntime = false;

    await Promise.all(
      pluginRuntimeIds.map(async (runtimeId) => {
        const item = this.plugins.get(runtimeId);
        if (!item) {
          return;
        }
        try {
          await item.mutex.acquire();
          const effectiveConfig = item.teamId ? { ...pluginConfig, minPods: 0 } : pluginConfig;
          item.config = effectiveConfig;
          await item.service.updateConfig(this.toServiceConfig(effectiveConfig));
          updatedLocalRuntime = true;
        } finally {
          item.mutex.release();
        }
      })
    );

    return updatedLocalRuntime;
  }

  private addPluginRuntimeId(pluginId: string, runtimeId: string): void {
    const runtimeIds = this.pluginIdMap.get(pluginId) ?? [];
    if (!runtimeIds.includes(runtimeId)) {
      runtimeIds.push(runtimeId);
    }
    this.pluginIdMap.set(pluginId, runtimeIds);
  }

  private removePluginRuntimeId(pluginId: string, runtimeId: string): void {
    const runtimeIds = this.pluginIdMap.get(pluginId);
    if (!runtimeIds) {
      return;
    }

    const nextRuntimeIds = runtimeIds.filter((id) => id !== runtimeId);
    if (nextRuntimeIds.length === 0) {
      this.pluginIdMap.delete(pluginId);
      return;
    }

    this.pluginIdMap.set(pluginId, nextRuntimeIds);
  }

  private startHealthCheck(): void {
    this.healthCheckTimer = setInterval(() => {
      for (const [id, { service }] of this.plugins) {
        const m = service.getMetrics();
        if (m.pods.total === 0 && (m.minPods ?? 0) > 0) {
          this.logger.warn('Plugin unhealthy: no available pods', { pluginId: id });
        }

        const sampleCount = m.recentSampleCount;
        const isErrorRateHigh = m.errorRate > HEALTH_CHECK_ERROR_RATE_THRESHOLD;

        if (sampleCount >= MIN_HEALTH_CHECK_ERROR_RATE_SAMPLES && isErrorRateHigh) {
          if (!this.unhealthyErrorRatePlugins.has(id)) {
            this.unhealthyErrorRatePlugins.add(id);
            this.logger.warn('Plugin unhealthy: error rate too high', {
              pluginId: id,
              errorRate: m.errorRate,
              sampleCount
            });
          }
        } else if (
          (sampleCount === 0 || !isErrorRateHigh) &&
          this.unhealthyErrorRatePlugins.delete(id)
        ) {
          this.logger.info('Plugin recovered: error rate normal', {
            pluginId: id,
            errorRate: m.errorRate,
            sampleCount
          });
        }
      }
    }, this.managerConfig.healthCheckInterval);

    // 不阻塞进程退出
    this.healthCheckTimer.unref?.();
  }
}

function toInvokeFailureError(error: unknown): RegisteredError {
  const localPoolError = getLocalPoolInvokeError(error);
  if (localPoolError) {
    return localPoolError;
  }

  const errorMessage = getErrorMessage(error);
  const reason = formatInvokeFailureReason(errorMessage);
  return createError(ErrorCode.pluginInvokeFailed, {
    message: reason.en,
    reason,
    cause: error
  });
}

function getErrorMessage(error: unknown): string | undefined {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === 'string') {
    return error;
  }
  return undefined;
}

function getLocalPoolInvokeError(error: unknown): RegisteredError | undefined {
  if (!(error instanceof Error)) {
    return undefined;
  }

  const code = (error as { code?: unknown }).code;
  if (code === 'REQUEST_TIMEOUT') {
    const method = getStringErrorField(error, 'method');
    const timeoutMs = getNumberErrorField(error, 'timeoutMs');
    const reason = {
      en: `Plugin invocation timed out${formatDurationEn(timeoutMs)}${formatEventNameEn(method)}`,
      'zh-CN': `插件调用超时${formatDurationZh(timeoutMs)}${formatEventNameZh(method)}`
    };
    return createError(ErrorCode.pluginInvokeTimeout, {
      message: reason.en,
      reason,
      cause: error,
      data: {
        ...(method !== undefined ? { method } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {})
      }
    });
  }

  if (code === 'QUEUE_TIMEOUT') {
    const method = getStringErrorField(error, 'method');
    const timeoutMs = getNumberErrorField(error, 'timeoutMs');
    const reason = {
      en: `Plugin invocation waited too long for an available local-pool pod${formatDurationEn(timeoutMs)}${formatEventNameEn(method)}`,
      'zh-CN': `插件调用等待空闲本地运行实例超时${formatDurationZh(timeoutMs)}${formatEventNameZh(method)}`
    };
    return createError(ErrorCode.pluginInvokeQueueTimeout, {
      message: reason.en,
      reason,
      cause: error,
      data: {
        ...(method !== undefined ? { method } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {})
      }
    });
  }

  return undefined;
}

function formatInvokeFailureReason(errorMessage?: string): I18nStringType {
  if (!errorMessage) {
    return {
      en: 'Invoke failed',
      'zh-CN': '调用失败'
    };
  }

  return {
    en: `Invoke failed: ${errorMessage}`,
    'zh-CN': `调用失败：${errorMessage}`
  };
}

function getStringErrorField(error: Error, field: string): string | undefined {
  const value = (error as unknown as Record<string, unknown>)[field];
  return typeof value === 'string' ? value : undefined;
}

function getNumberErrorField(error: Error, field: string): number | undefined {
  const value = (error as unknown as Record<string, unknown>)[field];
  return typeof value === 'number' ? value : undefined;
}

function formatDurationEn(timeoutMs?: number): string {
  return timeoutMs === undefined ? '' : ` after ${timeoutMs}ms`;
}

function formatDurationZh(timeoutMs?: number): string {
  return timeoutMs === undefined ? '' : `（${timeoutMs}ms）`;
}

function formatEventNameEn(method?: string): string {
  return method ? ` while handling event "${method}"` : '';
}

function formatEventNameZh(method?: string): string {
  return method ? `，事件：${method}` : '';
}

function sanitizeLocalPoolPayload<P>(payload: P): P {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return payload;
  }

  const record = payload as Record<string, unknown>;
  const systemVar = record.systemVar;
  if (!systemVar || typeof systemVar !== 'object' || Array.isArray(systemVar)) {
    return payload;
  }

  return {
    ...record,
    systemVar: toPluginRuntimeSystemVar(systemVar as SystemVarType)
  } as P;
}

function toRuntimeMetricAttributes(runtimeId: string) {
  const [, pluginId, pluginVersion, pluginEtag] = runtimeId.split('@');

  return {
    runtimeMode: 'localPool' as const,
    pluginId,
    pluginVersion,
    pluginEtag
  };
}
