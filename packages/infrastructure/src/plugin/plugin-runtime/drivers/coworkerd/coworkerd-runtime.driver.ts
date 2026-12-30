import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { CoworkerdConfigSchema, type CoworkerdConfigType, CoworkerdPluginConfigSchema, type CoworkerdPluginConfigType } from '@domain/entities/plugin-coworkerd.entity';
import type { PluginInvokeEventNameType, PluginRuntimeInvokeOptions, PluginRuntimeManagerPort } from '@domain/ports/plugin/plugin-runtime-manager.port';
import { createError } from '@domain/value-objects/error.vo';
import type { PluginSourceType, PluginUniqueIdType } from '@domain/value-objects/plugin.vo';
import { failureResult, type Result, successResult } from '@domain/value-objects/result.vo';
import type { StreamData } from '@domain/value-objects/stream.vo';
import { ErrorCode } from '@infrastructure/errors/error.registry';
import { getRuntimeMetrics, type RuntimeMetricsRecorder } from '@infrastructure/metrics';

import type { PluginRuntimeConfigRepo } from '../../plugin-runtime-config.repo';

import { CircuitBreaker, type CircuitBreakerOptions, type CircuitBreakerState } from './circuit-breaker';
import { CoworkerdApiClient, type CoworkerdChangePosition } from './coworkerd-api.client';
import { isCoworkerdNotFoundError, mapCoworkerdApiError, mapErrorToFailureKind } from './error-handler';
import { HealthChecker } from './health-checker';
import { CoworkerdIngressInvoker } from './ingress-invoker';

export type CoworkerdWorkerPackageOptions = {
  code: string;
  tenantId: string;
  workerId: string;
  versionId: string;
  compatibilityDate: string;
  limits?: CoworkerdPluginConfigType['limits'];
  activate: true;
};

export type CoworkerdWorkerPackageResult = {
  bundle: Buffer;
  contentHash: string;
};

export type CoworkerdTenantDeploymentStore = {
  record(uniqueId: PluginUniqueIdType, source: string, tenantId: string): Promise<void>;
  list(uniqueId: PluginUniqueIdType): Promise<Array<{ source: string; tenantId: string }>>;
  removeSource(uniqueId: PluginUniqueIdType, source: string): Promise<void>;
  clear(uniqueId: PluginUniqueIdType): Promise<void>;
};

export type CoworkerdRuntimeDeps = {
  config: CoworkerdConfigType;
  defaultPluginConfig: CoworkerdPluginConfigType;
  /** Persist infrastructure configuration only, in a dedicated coworkerd namespace. */
  configRepo: Pick<PluginRuntimeConfigRepo<CoworkerdPluginConfigType>, 'getPluginRuntimeConfig' | 'savePluginRuntimeConfig' | 'resetPluginRuntimeConfig'>;
  /** Read the persisted upload-time artifact; registration never compiles plugin code. */
  resolveWorkerCode: (id: PluginUniqueIdType) => Promise<Result<string>>;
  compatibilityDate: string;
  package: (options: CoworkerdWorkerPackageOptions) => Promise<CoworkerdWorkerPackageResult>;
  deploymentStore?: CoworkerdTenantDeploymentStore;
  managementFetch?: typeof fetch;
  ingressFetch?: typeof fetch;
  propagationTimeoutMs?: number;
  propagationPollMs?: number;
  metricsRecorder?: RuntimeMetricsRecorder;
  circuitBreakerOptions?: CircuitBreakerOptions;
  healthCheckIntervalMs?: number;
};

type Deployment = {
  uniqueId: PluginUniqueIdType;
  tenantId: string;
  workerId: string;
  versionId: string;
  contentHash: string;
  limits: CoworkerdPluginConfigType['limits'];
  sources: Set<string>;
};

export type CoworkerdRuntimeStatus = {
  registered: boolean;
  deployment?: Deployment;
  tenantDeployments?: Deployment[];
  remote?: unknown;
  inFlight: number;
  circuitBreaker?: {
    state: CircuitBreakerState;
    failureCount: number;
    isAvailable: boolean;
  };
};

const COWORKERD_SAFE_TEAM_TENANT_SEGMENT_REGEX = /^[a-z0-9](?:[a-z0-9-]{0,56}[a-z0-9])?$/;

/**
 * Map a FastGPT teamId to a deterministic, collision-free Coworkerd v0.7+ tenantId.
 * Always prefixed (`team-` or `teamx-`) so it never collides with `system`, `default`,
 * or other base tenants.
 */
export function resolveCoworkerdTeamTenantId(teamId: string): string {
  const trimmed = teamId.trim();
  if (!trimmed) {
    throw new Error('teamId must be a non-empty string');
  }
  if (COWORKERD_SAFE_TEAM_TENANT_SEGMENT_REGEX.test(trimmed)) {
    return `team-${trimmed}`;
  }
  const digest = createHash('sha256').update(trimmed).digest('hex').slice(0, 32);
  return `teamx-${digest}`;
}

/** Independent remote driver; process shutdown never deletes shared deployments. */
export class CoworkerdPluginRuntimeDriver implements PluginRuntimeManagerPort<CoworkerdPluginConfigType, CoworkerdRuntimeStatus> {
  private readonly api: CoworkerdApiClient;
  private readonly ingress: CoworkerdIngressInvoker;
  private readonly config: CoworkerdConfigType;
  private readonly circuitBreaker: CircuitBreaker;
  private readonly healthChecker: HealthChecker;
  private readonly metrics: RuntimeMetricsRecorder;
  private readonly deployments = new Map<string, Deployment>();
  private readonly registrations = new Map<string, Promise<Result>>();
  private readonly mutations = new Map<string, Promise<unknown>>();
  private readonly requests = new Map<AbortController, string>();
  private readonly shutdownSignal = new AbortController();
  private destroyed = false;

  constructor(private readonly deps: CoworkerdRuntimeDeps) {
    this.config = CoworkerdConfigSchema.parse(deps.config);
    CoworkerdPluginConfigSchema.parse(deps.defaultPluginConfig);
    if (!this.config.internalInvokeGatewayUrl) throw new Error('Coworkerd requires an internal invoke gateway URL');
    for (const value of [deps.propagationTimeoutMs ?? 15_000, deps.propagationPollMs ?? 250]) {
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error('Invalid propagation timeout/poll interval');
    }
    this.api = new CoworkerdApiClient({ ...this.config, fetch: deps.managementFetch, signal: this.shutdownSignal.signal });
    this.ingress = new CoworkerdIngressInvoker({ ...this.config, fetch: deps.ingressFetch });
    this.circuitBreaker = new CircuitBreaker(deps.circuitBreakerOptions);
    this.healthChecker = new HealthChecker({
      api: this.api,
      circuitBreaker: this.circuitBreaker,
      probeIntervalMs: deps.healthCheckIntervalMs ?? (deps.managementFetch ? 0 : 30_000)
    });
    this.metrics = deps.metricsRecorder ?? getRuntimeMetrics();
    this.healthChecker.start();
  }

  private key(id: PluginUniqueIdType): string {
    return JSON.stringify([id.pluginId, id.version, id.etag]);
  }

  private deploymentKey(id: PluginUniqueIdType, tenantId: string): string {
    return JSON.stringify([tenantId, id.pluginId, id.version, id.etag]);
  }

  private physicalIdentity(id: PluginUniqueIdType, tenantId: string) {
    const digest = createHash('sha256').update(JSON.stringify([tenantId, this.key(id), this.deps.compatibilityDate, this.config.internalInvokeGatewayUrl])).digest('hex').slice(0, 48);
    return { workerId: `fg-${digest}`, versionId: `v-${digest}` };
  }

  /**
   * Derive an immutable versionId from the actual deployment definition content.
   * Re-deploying identical bytes stays idempotent across restarts/replicas, while
   * SDK or compatibility-flag upgrades publish under a new versionId instead of
   * colliding with Coworkerd's immutable VERSION_EXISTS check.
   */
  private versionIdentity(code: string): string {
    const digest = createHash('sha256')
      .update(JSON.stringify([this.deps.compatibilityDate, ['nodejs_compat'], code]))
      .digest('hex')
      .slice(0, 48);
    return `v-${digest}`;
  }

  private async locked<T>(pluginId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.mutations.get(pluginId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(work);
    this.mutations.set(pluginId, next);
    try { return await next; } finally {
      if (this.mutations.get(pluginId) === next) this.mutations.delete(pluginId);
    }
  }

  async getConfig(pluginId: string): Promise<Result<CoworkerdPluginConfigType>> {
    try {
      const [config, error] = await this.deps.configRepo.getPluginRuntimeConfig(pluginId);
      if (error) return failureResult(error);
      return successResult(CoworkerdPluginConfigSchema.parse(config));
    } catch (error) { return this.failed(error); }
  }

  async updateConfig(pluginId: string, config: CoworkerdPluginConfigType): Promise<Result> {
    return this.locked(pluginId, async () => {
      if (this.destroyed) return this.closed();
      try {
        const parsedResult = CoworkerdPluginConfigSchema.safeParse(config);
        if (!parsedResult.success) {
          return failureResult(
            createError(ErrorCode.pluginRuntimeConfigInvalid, {
              message: parsedResult.error.message,
              cause: parsedResult.error
            })
          );
        }
        const parsed = parsedResult.data;
        const [previous, error] = await this.getConfig(pluginId);
        if (error) return failureResult(error);
        // Tenant movement needs an explicit migration, not an implicit orphaned deployment.
        if (parsed.tenantId !== previous.tenantId) {
          return failureResult(
            createError(ErrorCode.pluginRuntimeConfigInvalid, {
              message: 'Tenant migration requires unregistering deployments and explicit migration'
            })
          );
        }
        return await this.deps.configRepo.savePluginRuntimeConfig(pluginId, parsed);
      } catch (error) { return this.failed(error); }
    });
  }

  async resetConfig(pluginId: string): Promise<Result> {
    return this.locked(pluginId, async () => {
      if (this.destroyed) return this.closed();
      const [previous, readError] = await this.getConfig(pluginId);
      if (readError) return failureResult(readError);
      if (this.deps.defaultPluginConfig.tenantId !== previous.tenantId) {
        return failureResult(
          createError(ErrorCode.pluginRuntimeConfigInvalid, {
            message: 'Resetting to a different tenant requires unregistering deployments and explicit migration'
          })
        );
      }
      const [, error] = await this.deps.configRepo.resetPluginRuntimeConfig(pluginId);
      if (error) return failureResult(error);
      return successResult({});
    });
  }

  register(uniqueId: PluginUniqueIdType): Promise<Result> {
    return this.registerForTenant(uniqueId);
  }

  private registerForTenant(uniqueId: PluginUniqueIdType, tenantIdOverride?: string): Promise<Result> {
    if (this.destroyed) return Promise.resolve(this.closed());
    const regKey = tenantIdOverride ? this.deploymentKey(uniqueId, tenantIdOverride) : this.key(uniqueId);
    const pending = this.registrations.get(regKey);
    if (pending) return pending;
    const operation = this.locked(uniqueId.pluginId, () => this.deploy(uniqueId, tenantIdOverride));
    this.registrations.set(regKey, operation);
    void operation.then(
      () => { this.registrations.delete(regKey); },
      () => { this.registrations.delete(regKey); }
    );
    return operation;
  }

  private async deploy(uniqueId: PluginUniqueIdType, tenantIdOverride?: string): Promise<Result> {
    if (this.destroyed) return this.closed();
    try {
      if (!uniqueId.pluginId || !uniqueId.version || !uniqueId.etag) throw new Error('Incomplete immutable plugin identity');
      const [config, configError] = await this.getConfig(uniqueId.pluginId);
      if (configError) return failureResult(configError);
      const targetTenantId = tenantIdOverride ?? config.tenantId;
      const key = this.deploymentKey(uniqueId, targetTenantId);
      const existing = this.deployments.get(key);
      if (existing && sameLimits(existing.limits, config.limits)) return successResult({});
      if (!existing) {
        const [code, entryError] = await this.deps.resolveWorkerCode(uniqueId);
        if (entryError) return failureResult(entryError);
        // A dedicated physical Worker per immutable installation prevents active-version aliasing,
        // while versionId is content-addressed to the compiled bundle so runtime/SDK upgrades
        // publish cleanly without hitting Coworkerd's immutable VERSION_EXISTS conflict.
        const { workerId } = this.physicalIdentity(uniqueId, targetTenantId);
        const versionId = this.versionIdentity(code);
        const bundle = await this.deps.package({
          code, tenantId: targetTenantId, workerId, versionId,
          compatibilityDate: this.deps.compatibilityDate,
          limits: config.limits,
          activate: true
        });
        if (this.destroyed) return this.closed();
        const [, tenantError] = await this.api.ensureTenant(targetTenantId);
        if (tenantError) {
          this.circuitBreaker.recordFailure(tenantError);
          return failureResult(mapCoworkerdApiError(tenantError));
        }
        let uploadAttempt = await this.api.uploadVersion({ tenantId: targetTenantId, workerId, versionId, bundle: bundle.bundle, activate: true });
        if (uploadAttempt[1]?.code === 'TRIAL_UNAVAILABLE' && !this.destroyed) {
          // Coworkerd v0.7.2 can still answer 503 TRIAL_UNAVAILABLE once right after staging
          // or tenant creation when a node has not installed the revision yet. Nothing was written; retry once.
          await delay(Math.min(this.deps.propagationPollMs ?? 250, 250), undefined, { signal: this.shutdownSignal.signal });
          if (this.destroyed) return this.closed();
          uploadAttempt = await this.api.uploadVersion({ tenantId: targetTenantId, workerId, versionId, bundle: bundle.bundle, activate: true });
        }
        const [uploadResult, uploadError] = uploadAttempt;
        if (uploadError) {
          this.circuitBreaker.recordFailure(uploadError);
          return failureResult(mapCoworkerdApiError(uploadError));
        }
        this.circuitBreaker.recordSuccess();
        // upload?activate=true is atomic, trial-loads with workers[].limits and installs the manifest route.
        // Repeating it with identical bytes is safe across host replicas.
        const [, propagationError] = await this.waitForPropagation(targetTenantId, uploadResult.change);
        if (propagationError) return failureResult(propagationError);
        if (this.destroyed) return this.closed();
        this.deployments.set(key, { uniqueId: { ...uniqueId }, tenantId: targetTenantId, workerId, versionId, contentHash: bundle.contentHash, limits: { ...config.limits }, sources: new Set() });
      } else {
        const [limitsResult, limitsError] = await this.api.setWorkerLimits(existing.tenantId, existing.workerId, config.limits);
        if (limitsError) {
          this.circuitBreaker.recordFailure(limitsError);
          return failureResult(mapCoworkerdApiError(limitsError));
        }
        this.circuitBreaker.recordSuccess();
        const [, propagationError] = await this.waitForPropagation(existing.tenantId, limitsResult?.change);
        if (propagationError) return failureResult(propagationError);
        existing.limits = { ...config.limits };
      }
      return successResult({});
    } catch (error) { return this.failed(error); }
  }

  /** Poll per-tenant deployment confirmation only. Never execute a plugin as a readiness probe. */
  private async waitForPropagation(
    tenantId: string,
    change: CoworkerdChangePosition | null | undefined
  ): Promise<Result> {
    if (change === null) {
      return successResult({});
    }
    if (!isValidChangePosition(change)) {
      return this.failed(new Error('Missing or invalid coworkerd deployment change receipt'));
    }
    const deadline = Date.now() + (this.deps.propagationTimeoutMs ?? 15_000);
    while (true) {
      const [status, error] = await this.api.getDeploymentStatus(tenantId, change);
      if (error) return failureResult(mapCoworkerdApiError(error));
      if (status.complete === true && status.confirmed > 0 && status.unconfirmed === 0) {
        return successResult({});
      }
      if (Date.now() >= deadline) {
        const unconfirmedDetail = status.unconfirmedNodes?.length
          ? `; unconfirmedNodes=${status.unconfirmedNodes.join(',')}`
          : '';
        return this.failed(
          new Error(
            `Coworkerd routing propagation timed out (confirmed=${status.confirmed}, unconfirmed=${status.unconfirmed}${unconfirmedDetail}); deployment may be active remotely`
          )
        );
      }
      await delay(Math.min(this.deps.propagationPollMs ?? 250, deadline - Date.now()), undefined, { signal: this.shutdownSignal.signal });
    }
  }

  async unregister(
    uniqueId: PluginUniqueIdType,
    options?: {
      replacementUniqueId?: PluginUniqueIdType;
      source?: PluginSourceType;
      fullyDisabled?: boolean;
    }
  ): Promise<Result> {
    return this.locked(uniqueId.pluginId, async () => {
      if (this.destroyed) return this.closed();
      const [config, configError] = await this.getConfig(uniqueId.pluginId);
      if (configError) return failureResult(configError);

      const idKey = this.key(uniqueId);
      const isPartialDelete = options?.fullyDisabled === false && Boolean(options?.source);
      const deletedSource = options?.source;
      const persistedEntries = (await this.deps.deploymentStore?.list(uniqueId).catch(() => [])) ?? [];

      const targets = new Map<string, { tenantId: string; workerId: string; versionIds: string[]; cached?: Deployment }>();
      const addTarget = (tenantId: string) => {
        const depKey = this.deploymentKey(uniqueId, tenantId);
        if (targets.has(depKey)) return;
        const cached = this.deployments.get(depKey);
        if (cached) {
          targets.set(depKey, {
            tenantId: cached.tenantId,
            workerId: cached.workerId,
            versionIds: [cached.versionId],
            cached
          });
          return;
        }
        const identity = this.physicalIdentity(uniqueId, tenantId);
        targets.set(depKey, {
          tenantId,
          workerId: identity.workerId,
          versionIds: []
        });
      };

      if (isPartialDelete && deletedSource) {
        if (deletedSource === 'system') {
          addTarget(config.tenantId);
          const baseDep = this.deployments.get(this.deploymentKey(uniqueId, config.tenantId));
          baseDep?.sources.delete(deletedSource);
        } else {
          const otherActiveTenants = new Set<string>([config.tenantId]);
          for (const entry of persistedEntries) {
            if (entry.source !== deletedSource) {
              otherActiveTenants.add(entry.tenantId);
            }
          }
          for (const dep of this.deployments.values()) {
            if (this.key(dep.uniqueId) !== idKey) continue;
            for (const src of dep.sources) {
              if (src !== deletedSource) {
                otherActiveTenants.add(dep.tenantId);
              }
            }
          }

          const candidateTenants = new Set<string>();
          for (const dep of this.deployments.values()) {
            if (this.key(dep.uniqueId) === idKey && dep.sources.has(deletedSource)) {
              candidateTenants.add(dep.tenantId);
            }
          }
          for (const entry of persistedEntries) {
            if (entry.source === deletedSource) {
              candidateTenants.add(entry.tenantId);
            }
          }
          if (deletedSource.startsWith('team:')) {
            const teamId = deletedSource.slice('team:'.length).trim();
            if (teamId) {
              candidateTenants.add(resolveCoworkerdTeamTenantId(teamId));
            }
          }

          for (const tenantId of candidateTenants) {
            if (!otherActiveTenants.has(tenantId)) {
              addTarget(tenantId);
            }
            const dep = this.deployments.get(this.deploymentKey(uniqueId, tenantId));
            dep?.sources.delete(deletedSource);
          }
        }
      } else {
        for (const dep of this.deployments.values()) {
          if (this.key(dep.uniqueId) === idKey) {
            addTarget(dep.tenantId);
          }
        }
        for (const entry of persistedEntries) {
          addTarget(entry.tenantId);
        }
        if (deletedSource?.startsWith('team:')) {
          const teamId = deletedSource.slice('team:'.length).trim();
          if (teamId) {
            addTarget(resolveCoworkerdTeamTenantId(teamId));
          }
        }
        // Reconstruct the stable base address after a host restart; no local cache is required to remove it.
        addTarget(config.tenantId);
      }

      const activeKeys = new Set(this.requests.values());
      for (const depKey of targets.keys()) {
        if (activeKeys.has(depKey)) {
          return this.failed(new Error('Cannot unregister a deployment with active requests'));
        }
      }

      try {
        for (const [depKey, target] of targets.entries()) {
          let versionIds = target.versionIds;
          if (!target.cached) {
            const [remote, remoteError] = await this.api.getWorker(target.tenantId, target.workerId);
            if (remoteError) {
              if (isCoworkerdNotFoundError(remoteError)) {
                this.deployments.delete(depKey);
                continue;
              }
              return failureResult(remoteError);
            }
            const discoveredVersions = new Set<string>();
            if (remote.activeVersion) discoveredVersions.add(remote.activeVersion);
            for (const version of remote.versions ?? []) {
              if (version.versionId) discoveredVersions.add(version.versionId);
            }
            if (discoveredVersions.size === 0) {
              discoveredVersions.add(this.physicalIdentity(uniqueId, target.tenantId).versionId);
            }
            versionIds = [...discoveredVersions];
          }

          const [workerResult, error] = await this.api.deleteWorker(target.tenantId, target.workerId);
          const workerNotFound = Boolean(error && isCoworkerdNotFoundError(error));
          if (error && !workerNotFound) return failureResult(error);

          let anyVersionDeleted = false;
          let latestChange = workerNotFound ? undefined : workerResult?.change;
          // Coworkerd Worker removal retains immutable versions. Delete inactive versions too so
          // repeated register/unregister cycles do not consume the tenant's versionsPerWorker quota.
          for (const versionId of versionIds) {
            const [versionResult, versionError] = await this.api.deleteVersion(target.tenantId, target.workerId, versionId);
            const versionNotFound = Boolean(versionError && isCoworkerdNotFoundError(versionError));
            if (versionError && !versionNotFound) return failureResult(versionError);
            if (!versionNotFound) {
              anyVersionDeleted = true;
              if (versionResult?.change !== undefined && versionResult.change !== null) {
                latestChange = versionResult.change;
              }
            }
          }
          if (!workerNotFound || anyVersionDeleted) {
            // Deleting a worker while versions exist leaves an empty shell in Coworkerd.
            // Issue a second delete after all versions are removed to reclaim tenant worker quota.
            const [cleanupResult, cleanupError] = await this.api.deleteWorker(target.tenantId, target.workerId);
            if (cleanupError && !isCoworkerdNotFoundError(cleanupError)) {
              return failureResult(cleanupError);
            }
            if (cleanupResult?.change !== undefined && cleanupResult.change !== null) {
              latestChange = cleanupResult.change;
            }
            const [, propagationError] = await this.waitForPropagation(target.tenantId, latestChange);
            if (propagationError) return failureResult(propagationError);
          }
          this.deployments.delete(depKey);
        }

        if (isPartialDelete && deletedSource) {
          await this.deps.deploymentStore?.removeSource(uniqueId, deletedSource).catch(() => {});
        } else {
          await this.deps.deploymentStore?.clear(uniqueId).catch(() => {});
        }
        return successResult({});
      } catch (error) { return this.failed(error); }
    });
  }

  async status(uniqueId: PluginUniqueIdType): Promise<Result<CoworkerdRuntimeStatus>> {
    const idKey = this.key(uniqueId);
    const [config, configError] = await this.getConfig(uniqueId.pluginId);
    if (configError) return failureResult(configError);
    const baseDeploymentKey = this.deploymentKey(uniqueId, config.tenantId);
    const cached = this.deployments.get(baseDeploymentKey);
    const tenantDeployments: Deployment[] = [];
    const trackedKeys = new Set<string>([baseDeploymentKey]);
    for (const [depKey, dep] of this.deployments.entries()) {
      if (this.key(dep.uniqueId) === idKey && depKey !== baseDeploymentKey) {
        tenantDeployments.push(structuredClone(dep));
        trackedKeys.add(depKey);
      }
    }
    const deployment: Deployment = cached ?? { uniqueId: { ...uniqueId }, tenantId: config.tenantId, ...this.physicalIdentity(uniqueId, config.tenantId), contentHash: '', limits: config.limits, sources: new Set() };
    const [remote, error] = await this.api.getWorker(deployment.tenantId, deployment.workerId);
    if (error) {
      if (isCoworkerdNotFoundError(error)) {
        return successResult({
          registered: false,
          ...(tenantDeployments.length > 0 ? { tenantDeployments } : {}),
          inFlight: [...this.requests.values()].filter((id) => trackedKeys.has(id)).length
        });
      }
      return failureResult(error);
    }
    const registered =
      remote.workerId === `${deployment.tenantId}/${deployment.workerId}` &&
      (cached ? remote.activeVersion === deployment.versionId : Boolean(remote.activeVersion)) &&
      remote.valid;
    if (!cached && remote.activeVersion) {
      deployment.versionId = remote.activeVersion;
    }
    return successResult({
      registered,
      deployment: structuredClone(deployment),
      ...(tenantDeployments.length > 0 ? { tenantDeployments } : {}),
      remote,
      inFlight: [...this.requests.values()].filter((id) => trackedKeys.has(id)).length,
      circuitBreaker: {
        state: this.circuitBreaker.getState(),
        failureCount: this.circuitBreaker.getStats().consecutiveFailures,
        isAvailable: this.circuitBreaker.isAvailable()
      }
    });
  }

  async globalStatus() {
    const [status, error] = await this.healthChecker.checkHealth();
    const circuitBreaker = {
      state: this.circuitBreaker.getState(),
      failureCount: this.circuitBreaker.getStats().consecutiveFailures,
      isAvailable: this.circuitBreaker.isAvailable()
    };
    if (error) {
      return successResult({
        healthy: false,
        reachableNodes: 0,
        totalNodes: 0,
        circuitBreaker,
        error: error.message
      });
    }
    return successResult({
      ...status,
      circuitBreaker
    });
  }

  async invoke<R = unknown, S extends boolean = boolean, E extends PluginInvokeEventNameType = PluginInvokeEventNameType, P = unknown>(arg: {
    uniqueId: PluginUniqueIdType; eventName: E; payload: P; returnStream: S; options?: PluginRuntimeInvokeOptions;
  }): Promise<Result<S extends true ? StreamData<R> : R>> {
    if (this.destroyed) return this.closed();

    const metricAttributes = {
      pluginId: arg.uniqueId.pluginId,
      pluginVersion: arg.uniqueId.version,
      pluginEtag: arg.uniqueId.etag,
      runtimeMode: 'coworkerd' as const
    };
    this.metrics.recordInvocationStarted(metricAttributes);
    const startTime = Date.now();

    if (arg.eventName !== 'run' && arg.eventName !== 'check') {
      this.metrics.recordInvocationFailed({ ...metricAttributes, failureKind: 'unknown' });
      return failureResult(createError(ErrorCode.pluginRuntimeEventNotSupported));
    }

    const source = arg.options?.source ?? 'system';
    const isTenantIsolated = source !== 'system';
    const teamId = arg.options?.teamId?.trim() || undefined;
    if (isTenantIsolated && !teamId) {
      this.metrics.recordInvocationFailed({ ...metricAttributes, failureKind: 'tenant_required' });
      return failureResult(
        createError(ErrorCode.pluginRuntimeTenantRequired, {
          data: {
            pluginId: arg.uniqueId.pluginId,
            source
          }
        })
      );
    }

    const reverseContext = arg.options?.internalInvoke;
    if (
      !reverseContext ||
      !arg.options?.invocationId ||
      reverseContext.gatewayUrl.replace(/\/+$/, '') !==
        this.config.internalInvokeGatewayUrl!.replace(/\/+$/, '')
    ) {
      this.metrics.recordInvocationFailed({ ...metricAttributes, failureKind: 'unknown' });
      return this.failed(new Error('Missing or mismatched reverse-invoke context'));
    }

    const breakerLease = this.circuitBreaker.tryAcquire();
    if (!breakerLease.acquired) {
      this.metrics.recordInvocationFailed({ ...metricAttributes, failureKind: 'circuit_breaker_open' });
      return failureResult(createError(ErrorCode.pluginRuntimeClusterUnavailable, {
        message: 'Coworkerd cluster circuit breaker is open; failing fast without calling network',
        data: { circuitBreakerOpen: true }
      }));
    }

    let breakerSettled = false;
    let upstreamReached = false;
    try {
      const tenantIdOverride = isTenantIsolated ? resolveCoworkerdTeamTenantId(teamId!) : undefined;
      const [, registrationError] = await this.registerForTenant(arg.uniqueId, tenantIdOverride);
      if (registrationError) {
        this.metrics.recordInvocationFailed({ ...metricAttributes, failureKind: mapErrorToFailureKind(registrationError) });
        return failureResult(registrationError);
      }
      if (this.destroyed) return this.closed();
      const prepared = await this.locked(arg.uniqueId.pluginId, async () => {
        if (this.destroyed) throw new Error('Coworkerd runtime is shutting down');
        const resolvedTenantId = tenantIdOverride ?? (await this.getConfig(arg.uniqueId.pluginId))[0]?.tenantId;
        if (!resolvedTenantId) throw new Error('Failed to resolve tenantId for deployment');
        const depKey = this.deploymentKey(arg.uniqueId, resolvedTenantId);
        const deployment = this.deployments.get(depKey);
        if (!deployment) throw new Error('Deployment was unregistered before invocation');
        deployment.sources.add(source);
        // Reserve the request under the same lock as unregister, before issuing any HTTP request.
        const token = reverseContext.issueToken
          ? reverseContext.issueToken(deployment.tenantId)
          : undefined;
        if (reverseContext.issueToken && !token) {
          throw new Error('Reverse-invoke issuer returned an empty token');
        }
        const cancellation = new AbortController();
        this.requests.set(cancellation, depKey);
        return { deployment, token, cancellation };
      });
      await this.deps.deploymentStore?.record(arg.uniqueId, source, prepared.deployment.tenantId).catch(() => {});
      // The callback and InvokePort remain on the host; only this scoped token crosses ingress.
      const { deployment, token, cancellation } = prepared;
      let streamTransferred = false;
      const finish = () => { this.requests.delete(cancellation); cancellation.abort(); };
      try {
        const invokeSignal = arg.options?.signal
          ? AbortSignal.any([arg.options.signal, cancellation.signal])
          : cancellation.signal;
        upstreamReached = true;
        const result = await this.ingress.invoke<R, S>({
          tenantId: deployment.tenantId, workerId: deployment.workerId, pluginId: arg.uniqueId.pluginId,
          eventName: arg.eventName, payload: arg.payload, returnStream: arg.returnStream,
          invocationId: arg.options!.invocationId, invokeToken: token,
          timeoutMs: arg.options!.timeout, signal: invokeSignal, onStreamComplete: finish
        });
        if (result[1]) {
          this.circuitBreaker.recordFailure(result[1]);
          breakerSettled = true;
          this.metrics.recordInvocationFailed({ ...metricAttributes, failureKind: mapErrorToFailureKind(result[1]) });
          return result;
        }
        this.circuitBreaker.recordSuccess();
        breakerSettled = true;
        if (arg.returnStream) {
          const stream = result[0] as StreamData<R>;
          stream.onEnd(() => {
            this.metrics.recordInvocationCompleted({ ...metricAttributes, durationMs: Date.now() - startTime });
            finish();
          }).onError((streamErr) => {
            this.circuitBreaker.recordFailure(streamErr);
            this.metrics.recordInvocationFailed({ ...metricAttributes, failureKind: mapErrorToFailureKind(streamErr) });
            finish();
          });
          stream.toReadable().once('close', finish);
          streamTransferred = true;
        } else {
          this.metrics.recordInvocationCompleted({ ...metricAttributes, durationMs: Date.now() - startTime });
        }
        return result;
      } finally {
        if (!streamTransferred) { this.requests.delete(cancellation); cancellation.abort(); }
      }
    } catch (error) {
      if (upstreamReached) {
        this.circuitBreaker.recordFailure(error);
        breakerSettled = true;
      }
      this.metrics.recordInvocationFailed({ ...metricAttributes, failureKind: mapErrorToFailureKind(error) });
      return this.failed(error);
    } finally {
      if (!breakerSettled) {
        breakerLease.release();
      }
    }
  }

  async shutdown(timeout = 30_000): Promise<Result> {
    if (!Number.isSafeInteger(timeout) || timeout < 0) return this.failed(new Error('Invalid shutdown timeout'));
    this.destroyed = true;
    this.healthChecker.stop();
    const deadline = Date.now() + timeout;
    while ((this.requests.size || this.registrations.size || this.mutations.size) && Date.now() < deadline) await delay(10);
    this.shutdownSignal.abort();
    for (const request of this.requests.keys()) request.abort();
    this.deployments.clear();
    return successResult({});
  }

  private closed() { return failureResult(createError(ErrorCode.pluginRuntimeManagerDestroyed)); }
  private failed(error: unknown) { return failureResult({ en: 'Coworkerd runtime operation failed', 'zh-CN': 'Coworkerd 运行时操作失败' }, error); }
}

function sameLimits(a: CoworkerdPluginConfigType['limits'], b: CoworkerdPluginConfigType['limits']): boolean {
  return a.cpuMs === b.cpuMs && a.memoryMiB === b.memoryMiB;
}

const UINT64_MAX = 18446744073709551615n;

function isValidChangePosition(value: unknown): value is CoworkerdChangePosition {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<CoworkerdChangePosition>;
  if (typeof candidate.writer !== 'string' || !/^[0-9a-f]{16}$/.test(candidate.writer)) {
    return false;
  }
  if (typeof candidate.sequence !== 'string' || !/^[1-9][0-9]{0,19}$/.test(candidate.sequence)) {
    return false;
  }
  return BigInt(candidate.sequence) <= UINT64_MAX;
}
