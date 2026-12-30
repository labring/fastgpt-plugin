import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  ConnectionGatewayClient,
  HmacGatewayConnectToken
} from '@fastgpt-plugin/connection-gateway-protocol';

import { CoworkerdConfigSchema, CoworkerdPluginConfigSchema } from '@domain/entities/plugin-coworkerd.entity';
import { failureResult, successResult } from '@domain/value-objects/result.vo';
import { serverEnv } from '@infrastructure/env';
import { LocalFileStorageRepo } from '@infrastructure/file-storage/local-file-storage.repo';
import { RemoteFileStorageRepo } from '@infrastructure/file-storage/remote-file-storage.repo';
import { FileTTLManager } from '@infrastructure/file-ttl/file-ttl.impl';
import { getRuntimeMetrics } from '@infrastructure/metrics';
import { RedisPluginDebugConnectionStore } from '@infrastructure/plugin/debug-connection.store';
import { DebugPluginRepoOverlay } from '@infrastructure/plugin/debug-plugin.repo';
import { RedisPluginDebugSessionRepo } from '@infrastructure/plugin/debug-session.repo';
import { InternalPluginInvokeTokenService } from '@infrastructure/plugin/invoke/internal-invoke-token.service';
import { ModerationManager } from '@infrastructure/plugin/moderation.impl';
import { PluginRepo } from '@infrastructure/plugin/plugin.repo';
import { CompositePluginRuntimeManager } from '@infrastructure/plugin/plugin-runtime/composite-runtime.manager';
import { ConnectionGatewayDebugRuntimeManager } from '@infrastructure/plugin/plugin-runtime/drivers/connection-gateway/debug-runtime.driver';
import { CoworkerdPluginRuntimeDriver, type CoworkerdTenantDeploymentStore } from '@infrastructure/plugin/plugin-runtime/drivers/coworkerd/coworkerd-runtime.driver';
import {
  createWorkerArtifactBuilder,
  readWorkerArtifact,
  WorkerArtifactGatewayChangedError
} from '@infrastructure/plugin/plugin-runtime/drivers/coworkerd/worker-artifact';
import { LocalPoolPluginRuntimeManager } from '@infrastructure/plugin/plugin-runtime/drivers/local-pool/local-pool-runtime.driver';
import { resolveSdkFactoryPackageRoot } from '@infrastructure/plugin/plugin-runtime/drivers/local-pool/sdk-factory-runtime';
import { PluginRuntimeConfigRepo } from '@infrastructure/plugin/plugin-runtime/plugin-runtime-config.repo';
import { ToolManager } from '@infrastructure/plugin/tool.impl';
import { PluginPKFFileResolver } from '@infrastructure/plugin/utils/plugin-pkg-file-resolver.impl';
import { RedisClient } from '@infrastructure/redis/redis-client';
import { MongoClient } from '@infrastructure/storage/mongo/index';
import { createS3Clients } from '@infrastructure/storage/s3';
import { URLFileFetcher } from '@infrastructure/utils/url-file-fetcher';

// Load the standalone SDK module from the runtime-sdk copied into the server
// distribution. Bundling it into main.js would break its import.meta-relative entries.
const loadWorkerBundler = () => import(pathToFileURL(join(resolveSdkFactoryPackageRoot(), 'dist/bundler.js')).href) as Promise<typeof import('@fastgpt-plugin/sdk-factory/bundler')>;

export const mongoClient = MongoClient.getInstance();
export const { privateClients: s3PrivateClients, publicClients: s3PublicClients } =
  createS3Clients();

export const localFileStorageRepo = LocalFileStorageRepo.getInstance();

export const privateRemoteFileStorageRepo = new RemoteFileStorageRepo({
  mongoClient,
  s3Clients: s3PrivateClients
});

export const publicRemoteFileStorageRepo = new RemoteFileStorageRepo({
  mongoClient,
  s3Clients: s3PublicClients
});

export const fileTTLManager = new FileTTLManager({
  mongoClient,
  privateRemoteFileStorageRepo,
  publicRemoteFileStorageRepo
});

export const redisClient = RedisClient.getInstance();

export const pluginDebugConnectionStore = new RedisPluginDebugConnectionStore(
  redisClient.getClient,
  serverEnv.CONNECTION_GATEWAY_DEBUG_SESSION_TTL_MS
);

export const gatewayClient = serverEnv.CONNECTION_GATEWAY_BASE_URL
  ? new ConnectionGatewayClient({
      baseUrl: serverEnv.CONNECTION_GATEWAY_BASE_URL,
      authToken: serverEnv.CONNECTION_GATEWAY_AUTH_TOKEN ?? ''
    })
  : undefined;

export const gatewayTokenSigner = new HmacGatewayConnectToken(serverEnv.JWT_SECRET);

const mongoPluginRepo = PluginRepo.getInstance({
  localFileStorageRepo,
  mongoClient,
  privateRemoteFileStorageRepo,
  publicRemoteFileStorageRepo,
  fileTTLManager,
  artifactBuilder: serverEnv.PLUGIN_RUNTIME_MODE === 'coworkerd'
    ? createWorkerArtifactBuilder({
        invokeGatewayUrl: serverEnv.INTERNAL_PLUGIN_INVOKE_GATEWAY_URL!,
        compile: async (options) => (await loadWorkerBundler()).compileWorker(options)
      })
    : undefined
});

export const pruneExpiredPluginUploads = () => mongoPluginRepo.pruneExpiredUploads();

export const pluginRepo = new DebugPluginRepoOverlay({
  fallback: mongoPluginRepo,
  debugConnectionStore: pluginDebugConnectionStore,
  gatewayClient,
  remoteDebugEnabled: serverEnv.REMOTE_DEBUG_ENABLED
});

export const pluginPKGFileResolver = new PluginPKFFileResolver({
  pluginRepo
});

export const urlFileFetcher = new URLFileFetcher();

const localPoolPluginRuntimeManager =
  serverEnv.PLUGIN_RUNTIME_MODE === 'localPool'
    ? LocalPoolPluginRuntimeManager.getInstance({ pluginRepo, mongoClient, redisClient })
    : undefined;
const connectionGatewayDebugRuntimeManager = new ConnectionGatewayDebugRuntimeManager({
  enabled: serverEnv.REMOTE_DEBUG_ENABLED,
  debugConnectionStore: pluginDebugConnectionStore,
  gatewayClient,
  requestTimeoutMs: serverEnv.CONNECTION_GATEWAY_DEBUG_REQUEST_TIMEOUT_MS
});

const coworkerdDeploymentStore: CoworkerdTenantDeploymentStore = {
  async record(uniqueId, source, tenantId) {
    try {
      const key = coworkerdDeploymentKey(uniqueId);
      await redisClient.getClient.sadd(key, `${source}\0${tenantId}`);
    } catch {
      // Best-effort cross-replica tracking
    }
  },
  async list(uniqueId) {
    try {
      const members = await redisClient.getClient.smembers(coworkerdDeploymentKey(uniqueId));
      return members
        .map((member) => {
          const sep = member.indexOf('\0');
          if (sep <= 0 || sep === member.length - 1) return null;
          return { source: member.slice(0, sep), tenantId: member.slice(sep + 1) };
        })
        .filter((item): item is { source: string; tenantId: string } => item !== null);
    } catch {
      return [];
    }
  },
  async removeSource(uniqueId, source) {
    try {
      const key = coworkerdDeploymentKey(uniqueId);
      const members = await redisClient.getClient.smembers(key);
      const toRemove = members.filter((member) => member.startsWith(`${source}\0`));
      if (toRemove.length > 0) {
        await redisClient.getClient.srem(key, ...toRemove);
      }
    } catch {
      // Best-effort cross-replica tracking
    }
  },
  async clear(uniqueId) {
    try {
      await redisClient.getClient.del(coworkerdDeploymentKey(uniqueId));
    } catch {
      // Best-effort cross-replica tracking
    }
  }
};

function coworkerdDeploymentKey(uniqueId: { pluginId: string; version: string; etag: string }): string {
  const digest = createHash('sha256')
    .update(JSON.stringify([uniqueId.pluginId, uniqueId.version, uniqueId.etag]))
    .digest('hex');
  return `coworkerd:deployments:${digest}`;
}

const coworkerdRuntimeManager = serverEnv.PLUGIN_RUNTIME_MODE === 'coworkerd'
  ? new CoworkerdPluginRuntimeDriver({
      deploymentStore: coworkerdDeploymentStore,
      config: CoworkerdConfigSchema.parse({
        apiServerUrl: serverEnv.COWORKERD_API_SERVER_URL,
        ingressUrl: serverEnv.COWORKERD_INGRESS_URL,
        managementToken: serverEnv.COWORKERD_MANAGEMENT_TOKEN,
        defaultLimits: {
          cpuMs: serverEnv.COWORKERD_DEFAULT_CPU_MS,
          memoryMiB: serverEnv.COWORKERD_DEFAULT_MEMORY_MIB
        },
        internalInvokeGatewayUrl: serverEnv.INTERNAL_PLUGIN_INVOKE_GATEWAY_URL,
        requestTimeoutMs: serverEnv.POOL_SERVICE_POD_TIMEOUT
      }),
      configRepo: new PluginRuntimeConfigRepo(
        { mongoClient },
        CoworkerdPluginConfigSchema.parse({
          tenantId: 'system',
          limits: {
            cpuMs: serverEnv.COWORKERD_DEFAULT_CPU_MS,
            memoryMiB: serverEnv.COWORKERD_DEFAULT_MEMORY_MIB
          }
        }),
        'coworkerd'
      ),
      defaultPluginConfig: CoworkerdPluginConfigSchema.parse({
        tenantId: 'system',
        limits: {
          cpuMs: serverEnv.COWORKERD_DEFAULT_CPU_MS,
          memoryMiB: serverEnv.COWORKERD_DEFAULT_MEMORY_MIB
        }
      }),
      compatibilityDate: serverEnv.COWORKERD_COMPATIBILITY_DATE,
      resolveWorkerCode: async (uniqueId) => {
        const gatewayUrl = serverEnv.INTERNAL_PLUGIN_INVOKE_GATEWAY_URL!;
        const [bytes, error] = await mongoPluginRepo.getWorkerArtifact(uniqueId);
        if (error) return failureResult(error);
        try {
          return successResult(readWorkerArtifact(bytes, gatewayUrl).code);
        } catch (readErr) {
          if (readErr instanceof WorkerArtifactGatewayChangedError) {
            const [rebuiltBytes, rebuildError] = await mongoPluginRepo.getWorkerArtifact(uniqueId, { forceRebuild: true });
            if (rebuildError) return failureResult(rebuildError);
            try {
              return successResult(readWorkerArtifact(rebuiltBytes, gatewayUrl).code);
            } catch (rebuiltReadErr) {
              return failureResult({ en: 'Invalid Worker artifact; upload the plugin again', 'zh-CN': 'Worker 产物无效，请重新上传插件' }, rebuiltReadErr);
            }
          }
          return failureResult({ en: 'Invalid Worker artifact; upload the plugin again', 'zh-CN': 'Worker 产物无效，请重新上传插件' }, readErr);
        }
      },
      package: async (options) => (await loadWorkerBundler()).packageWorkerBundle(options),
      metricsRecorder: getRuntimeMetrics()
    })
  : undefined;

const runtimeMode = (() => {
  if (serverEnv.PLUGIN_RUNTIME_MODE === 'coworkerd') return 'coworkerd' as const;
  if (serverEnv.PLUGIN_RUNTIME_MODE === 'localPool') return 'primary' as const;
  throw new Error(`Unsupported PLUGIN_RUNTIME_MODE: ${String(serverEnv.PLUGIN_RUNTIME_MODE)}`);
})();

export const pluginRuntimeManager = new CompositePluginRuntimeManager({
  primary: localPoolPluginRuntimeManager,
  coworkerd: coworkerdRuntimeManager,
  mode: runtimeMode,
  debug: connectionGatewayDebugRuntimeManager
});

export const internalPluginInvokeTokenService = serverEnv.INTERNAL_PLUGIN_INVOKE_GATEWAY_URL && serverEnv.INTERNAL_PLUGIN_INVOKE_SECRET
  ? new InternalPluginInvokeTokenService(
      serverEnv.INTERNAL_PLUGIN_INVOKE_SECRET,
      serverEnv.INTERNAL_PLUGIN_INVOKE_TOKEN_TTL_MS
    )
  : undefined;

export const toolManager = ToolManager.getInstance({
  pluginRepo,
  pluginRuntimeManager,
  fastgptBaseUrl: serverEnv.FASTGPT_BASE_URL,
  internalInvokeTokenService: internalPluginInvokeTokenService,
  internalInvokeGatewayUrl: serverEnv.INTERNAL_PLUGIN_INVOKE_GATEWAY_URL
});

export const moderationManager = ModerationManager.getInstance({
  pluginRepo,
  pluginRuntimeManager,
  fastgptBaseUrl: serverEnv.FASTGPT_BASE_URL,
  internalInvokeTokenService: internalPluginInvokeTokenService,
  internalInvokeGatewayUrl: serverEnv.INTERNAL_PLUGIN_INVOKE_GATEWAY_URL
});

export const pluginDebugSessionRepo = new RedisPluginDebugSessionRepo(
  redisClient.getClient,
  serverEnv.JWT_SECRET
);

const deps = {
  pluginPKGFileResolver,
  urlFileFetcher,
  privateRemoteFileStorageRepo,
  publicRemoteFileStorageRepo,
  pluginRepo,
  mongoClient,
  fileTTLManager,
  toolManager,
  moderationManager,
  pluginRuntimeManager,
  pluginDebugSessionRepo,
  pluginDebugConnectionStore,
  gatewayClient,
  gatewayTokenSigner
};

export default deps;
