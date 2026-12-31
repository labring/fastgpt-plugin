import os from 'node:os';
import path from 'node:path';

import {
  type GatewayRole,
  GatewayRoleSchema
} from '@fastgpt-plugin/connection-gateway-protocol';
import { z } from 'zod';

import { BoolStringSchema, PositiveIntSchema } from '@domain/value-objects/baisc.vo';
import {
  PluginRuntimeModeEnum
} from '@domain/value-objects/plugin.vo';

const DEV_AUTH_TOKEN = 'token';
const DEV_JWT_SECRET = 'fastgpt-plugin-secret';
const MIN_PRODUCTION_AUTH_TOKEN_LENGTH = 32;
const MIN_PRODUCTION_JWT_SECRET_LENGTH = 16;
const WEAK_AUTH_TOKENS = new Set(['token', 'changeme', 'password', 'secret', 'default']);
const WEAK_JWT_SECRETS = new Set([...WEAK_AUTH_TOKENS, DEV_JWT_SECRET]);

const validateProductionJwtSecret = (secret: string, ctx: z.RefinementCtx) => {
  if (
    secret.length < MIN_PRODUCTION_JWT_SECRET_LENGTH ||
    WEAK_JWT_SECRETS.has(secret.toLowerCase())
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['JWT_SECRET'],
      message: `JWT_SECRET must be at least ${MIN_PRODUCTION_JWT_SECRET_LENGTH} characters and not use a default value in production`
    });
  }
};

const JwtSecretSchema = z
  .string()
  .trim()
  .optional()
  .transform((value, ctx) => {
    if (!value) {
      return DEV_JWT_SECRET;
    }

    if (
      process.env.NODE_ENV === 'production' &&
      (value.length < MIN_PRODUCTION_JWT_SECRET_LENGTH ||
        WEAK_JWT_SECRETS.has(value.toLowerCase()))
    ) {
      ctx.addIssue({
        code: 'custom',
        message: `JWT_SECRET must be at least ${MIN_PRODUCTION_JWT_SECRET_LENGTH} characters and not use a default value in production`
      });
    }

    return value;
  });

const AuthTokenSchema = z
  .string()
  .trim()
  .optional()
  .transform((value, ctx) => {
    const token = value || DEV_AUTH_TOKEN;

    if (process.env.NODE_ENV !== 'production') {
      return token;
    }

    if (!value) {
      ctx.addIssue({
        code: 'custom',
        message: 'AUTH_TOKEN is required in production'
      });
    } else if (
      token.length < MIN_PRODUCTION_AUTH_TOKEN_LENGTH ||
      WEAK_AUTH_TOKENS.has(token.toLowerCase())
    ) {
      ctx.addIssue({
        code: 'custom',
        message: `AUTH_TOKEN must be at least ${MIN_PRODUCTION_AUTH_TOKEN_LENGTH} characters and not use a default value in production`
      });
    }

    return token;
  });

const GatewayAuthTokenSchema = z
  .string()
  .trim()
  .optional()
  .transform((value) => {
    if (process.env.NODE_ENV !== 'production') {
      return value || process.env.AUTH_TOKEN || DEV_AUTH_TOKEN;
    }

    return value;
  });

const createValidatedEnv = <TOutput>(schema: z.ZodType<TOutput>): TOutput => {
  const result = schema.safeParse(normalizeRuntimeEnv(process.env));
  if (!result.success) {
    const paths = result.error.issues.map((issue) => issue.path).join(', ');
    throw new Error(`Invalid environment variables. Please check: ${paths}\n`);
  }

  return result.data as TOutput;
};

const createLazyValidatedEnv = <TOutput extends object>(schema: z.ZodType<TOutput>): TOutput => {
  let cachedEnv: TOutput | undefined;
  const getEnv = () => (cachedEnv ??= createValidatedEnv<TOutput>(schema));

  return new Proxy(
    {},
    {
      get(_target, property) {
        return Reflect.get(getEnv(), property);
      },
      has(_target, property) {
        return property in getEnv();
      },
      ownKeys() {
        return Reflect.ownKeys(getEnv());
      },
      getOwnPropertyDescriptor(_target, property) {
        return Reflect.getOwnPropertyDescriptor(getEnv(), property);
      }
    }
  ) as TOutput;
};

function normalizeRuntimeEnv(runtimeEnv: NodeJS.ProcessEnv): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(runtimeEnv).map(([key, value]) => [key, value === '' ? undefined : value])
  );
}

const NodeEnvSchema = z.enum(['development', 'production', 'test']).default('development');

const GatewayRolesEnvSchema = z
  .string()
  .default('inbound,outbound')
  .transform((value, ctx): GatewayRole[] => {
    const items = value
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean);

    if (items.length === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'CONNECTION_GATEWAY_ROLES must contain at least one role (inbound, outbound)'
      });
      return [];
    }

    const parsed: GatewayRole[] = [];
    for (const item of items) {
      const role = GatewayRoleSchema.safeParse(item);
      if (!role.success) {
        ctx.addIssue({
          code: 'custom',
          message: `Invalid CONNECTION_GATEWAY_ROLES entry: ${item}`
        });
        return [];
      }
      if (!parsed.includes(role.data)) {
        parsed.push(role.data);
      }
    }

    return parsed;
  });

export const GatewayUpstreamSinkConfigSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('http'),
    url: z.url(),
    authToken: z.string().min(1).optional(),
    hmacSecret: z.string().min(1).optional(),
    timeoutMs: z.number().int().positive().default(5_000),
    maxRetries: z.number().int().min(0).max(5).default(2)
  })
]);
export type GatewayUpstreamSinkConfig = z.infer<typeof GatewayUpstreamSinkConfigSchema>;

const GatewayUpstreamSinksEnvSchema = z
  .string()
  .optional()
  .transform((value, ctx): Record<string, GatewayUpstreamSinkConfig> => {
    if (!value) {
      return {};
    }

    let raw: unknown;
    try {
      raw = JSON.parse(value);
    } catch {
      ctx.addIssue({
        code: 'custom',
        message: 'CONNECTION_GATEWAY_UPSTREAM_SINKS must be valid JSON'
      });
      return {};
    }

    const parsed = z.record(z.string().min(1), GatewayUpstreamSinkConfigSchema).safeParse(raw);
    if (!parsed.success) {
      ctx.addIssue({
        code: 'custom',
        message: `Invalid CONNECTION_GATEWAY_UPSTREAM_SINKS: ${parsed.error.message}`
      });
      return {};
    }

    return parsed.data;
  });

const SharedRuntimeEnvSchema = {
  NODE_ENV: NodeEnvSchema,

  // 代理
  HTTP_PROXY: z.string().optional(),
  HTTPS_PROXY: z.string().optional(),
  NO_PROXY: z.string().optional(),
  ALL_PROXY: z.string().optional(),

  // Redis
  REDIS_URL: z.string().nonempty().default('redis://default:password@localhost:6379/0'),

  // 日志
  LOG_ENABLE_CONSOLE: BoolStringSchema.default(true),
  LOG_CONSOLE_LEVEL: z.enum(['trace', 'debug', 'info', 'warning', 'error', 'fatal']).default('info'),
  LOG_ENABLE_OTEL: BoolStringSchema.default(false),
  LOG_OTEL_LEVEL: z.enum(['trace', 'debug', 'info', 'warning', 'error', 'fatal']).default('info'),
  LOG_OTEL_SERVICE_NAME: z.string().default('fastgpt-plugin'),
  LOG_OTEL_URL: z.url().default('http://localhost:4318/v1/logs'),

  // 指标
  METRICS_ENABLE_OTEL: BoolStringSchema.default(false),
  METRICS_OTEL_SERVICE_NAME: z.string().default('fastgpt-plugin'),
  METRICS_OTEL_URL: z.url().default('http://localhost:4318/v1/metrics'),
  METRICS_EXPORT_INTERVAL_MS: PositiveIntSchema.default(30_000),
  METRICS_EXPORT_TIMEOUT_MS: PositiveIntSchema.default(10_000),
  METRICS_INCLUDE_PLUGIN_VERSION: BoolStringSchema.default(true),
  METRICS_INCLUDE_PLUGIN_ETAG: BoolStringSchema.default(false),
  METRICS_INCLUDE_HOSTNAME: BoolStringSchema.default(true),
  SERVICE_INSTANCE_ID: z.string().optional(),
  DEPLOYMENT_ENVIRONMENT: z.string().optional()
};

const CommonEnvSchema = {
  ...SharedRuntimeEnvSchema,

  // MongoDB（仅业务服务需要，connection-gateway 不依赖 Mongo）
  MONGODB_URI: z
    .string()
    .nonempty()
    .default(
      'mongodb://username:password@localhost:27017/fastgpt?authSource=admin&directConnection=true'
    ),
  MONGO_MAX_LINK: PositiveIntSchema.default(20),
  SYNC_INDEX: BoolStringSchema.default(true)
};

const ServerEnvShape = {
  ...CommonEnvSchema,

  // 服务器配置
  PORT: PositiveIntSchema.min(1024).max(65535).default(3000),
  AUTH_TOKEN: AuthTokenSchema,
  JWT_SECRET: JwtSecretSchema,

  // Coworkerd control/data plane. Management credentials remain server-side only.
  COWORKERD_API_SERVER_URL: z.url().optional(),
  COWORKERD_INGRESS_URL: z.url().optional(),
  COWORKERD_MANAGEMENT_TOKEN: z.string().min(1).optional(),
  COWORKERD_COMPATIBILITY_DATE: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).default('2026-11-29'),
  COWORKERD_DEFAULT_CPU_MS: PositiveIntSchema.default(30_000),
  COWORKERD_DEFAULT_MEMORY_MIB: PositiveIntSchema.default(128),

  // Connection Gateway client 配置
  CONNECTION_GATEWAY_BASE_URL: z.url().optional(),
  CONNECTION_GATEWAY_PUBLIC_URL: z.string().default('ws://localhost:3011/connection-gateway/v1'),
  CONNECTION_GATEWAY_AUTH_TOKEN: GatewayAuthTokenSchema,
  CONNECTION_GATEWAY_DEBUG_SESSION_TTL_MS: PositiveIntSchema.default(24 * 60 * 60_000),
  CONNECTION_GATEWAY_DEBUG_TICKET_TTL_MS: PositiveIntSchema.default(5 * 60_000),
  CONNECTION_GATEWAY_DEBUG_REQUEST_TIMEOUT_MS: PositiveIntSchema.default(120_000),

  // Coworkerd Worker reverse-invoke gateway
  INTERNAL_PLUGIN_INVOKE_GATEWAY_URL: z.url().refine((value) => {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  }, 'Internal invoke gateway URL must use HTTP(S) without credentials, query or fragment').optional(),
  INTERNAL_PLUGIN_INVOKE_SECRET: z.string().min(32).optional(),
  INTERNAL_PLUGIN_INVOKE_TOKEN_TTL_MS: PositiveIntSchema.max(30_000).default(30_000),

  // 安全配置
  ALLOWED_INSTALL_HOSTS: z.string().optional().default('*.fastgpt.cn'),
  DISABLE_SSRF_CHECK: BoolStringSchema.default(false),

  // 插件运行配置
  PLUGIN_RUNTIME_MODE: z
    .enum([PluginRuntimeModeEnum.localPool, PluginRuntimeModeEnum.coworkerd])
    .default(PluginRuntimeModeEnum.localPool),
  PLUGIN_REGISTER_CONCURRENCY: PositiveIntSchema.default(4),

  // 进程池配置（插件级配置可被 MongoDB 中的 pluginConfig 覆盖）
  POOL_HEALTH_CHECK_INTERVAL: PositiveIntSchema.default(30_000),
  POOL_MAX_TOTAL_PODS: PositiveIntSchema.default(100),
  POOL_SERVICE_MIN_PODS: z.coerce.number().int().min(0).default(0),
  POOL_SERVICE_MAX_PODS: PositiveIntSchema.default(5),
  POOL_SERVICE_IDLE_TIMEOUT: PositiveIntSchema.default(60_000),
  POOL_SERVICE_POD_TIMEOUT: PositiveIntSchema.default(120_000),
  POOL_SERVICE_POD_STARTUP_TIMEOUT: PositiveIntSchema.default(10_000),
  POOL_SERVICE_MAX_CONCURRENT_REQUESTS_PER_POD: PositiveIntSchema.default(10),
  POOL_SERVICE_MAX_REQUESTS_PER_POD: PositiveIntSchema.default(100),
  POOL_SERVICE_POD_MAX_OLD_SPACE_SIZE_MB: PositiveIntSchema.default(512),
  POOL_SERVICE_POD_ALLOW_NET: BoolStringSchema.default(false),
  POOL_SERVICE_POD_NODE_OPTIONS: z
    .string()
    .trim()
    .optional()
    .transform((value) => value || undefined),
  POOL_SERVICE_POD_TERMINATION_GRACE_PERIOD: PositiveIntSchema.default(5_000),
  POOL_SERVICE_MAX_QUEUE_SIZE: PositiveIntSchema.default(500),
  POOL_SERVICE_QUEUE_TIMEOUT: PositiveIntSchema.default(60_000),
  POOL_SERVICE_STARTUP_RETRY_BASE_DELAY: PositiveIntSchema.default(1_000),
  POOL_SERVICE_STARTUP_RETRY_MAX_DELAY: PositiveIntSchema.default(10_000),

  // 文件存储配置
  LOCAL_FILE_BASE_PATH: z.string().default(path.join(os.tmpdir(), 'fastgpt-plugin')),
  S3_FILE_BASE_PATH: z.string().default('system/plugin'),

  // 系统
  HOSTNAME: z.string().optional(),
  MAX_API_SIZE: PositiveIntSchema.default(10),
  FASTGPT_BASE_URL: z.url().default('http://localhost:3000'),
  SERVICE_REQUEST_MAX_CONTENT_LENGTH: PositiveIntSchema.default(10),
  DISABLE_CACHE: BoolStringSchema.default(false),
  MODEL_PROVIDER_PRIORITY: z.string().default(''),
  MODEL_CHANNEL_PRIORITY: z.string().default(''),
  MAX_FILE_SIZE: PositiveIntSchema.default(20 * 1024 * 1024),

  // 对象存储
  STORAGE_VENDOR: z.enum(['minio', 'aws-s3', 'cos', 'oss']).default('minio'),
  STORAGE_REGION: z.string().default('us-east-1'),
  STORAGE_ACCESS_KEY_ID: z.string().default('minioadmin'),
  STORAGE_SECRET_ACCESS_KEY: z.string().default('minioadmin'),
  STORAGE_PUBLIC_BUCKET: z.string().default('fastgpt-public'),
  STORAGE_PRIVATE_BUCKET: z.string().default('fastgpt-private'),
  STORAGE_EXTERNAL_ENDPOINT: z.url().default('http://localhost:9000'),
  STORAGE_S3_ENDPOINT: z.url().default('http://localhost:9000'),
  STORAGE_S3_FORCE_PATH_STYLE: BoolStringSchema.default(true),
  STORAGE_S3_MAX_RETRIES: PositiveIntSchema.default(3),
  STORAGE_PUBLIC_ACCESS_EXTRA_SUB_PATH: z.string().optional(),

  // 可选的对象存储配置
  STORAGE_COS_PROTOCOL: z.enum(['https:', 'http:']).default('https:'),
  STORAGE_COS_USE_ACCELERATE: BoolStringSchema.default(false),
  STORAGE_COS_CNAME_DOMAIN: z.string().optional(),
  STORAGE_COS_PROXY: z.string().optional(),
  STORAGE_OSS_ENDPOINT: z.url().optional(),
  STORAGE_OSS_INTERNAL: BoolStringSchema.default(false),
  STORAGE_OSS_SECURE: BoolStringSchema.default(true),
  STORAGE_OSS_ENABLE_PROXY: BoolStringSchema.default(false),
  STORAGE_OSS_CNAME: BoolStringSchema.default(false)
};

const ServerEnvSchema = z
  .object(ServerEnvShape)
  .superRefine((env, ctx) => {
    if (env.PLUGIN_RUNTIME_MODE === 'coworkerd') {
      for (const key of ['COWORKERD_API_SERVER_URL', 'COWORKERD_INGRESS_URL', 'COWORKERD_MANAGEMENT_TOKEN', 'INTERNAL_PLUGIN_INVOKE_GATEWAY_URL', 'INTERNAL_PLUGIN_INVOKE_SECRET'] as const) {
        if (!env[key]) ctx.addIssue({ code: 'custom', path: [key], message: `${key} is required when PLUGIN_RUNTIME_MODE=coworkerd` });
      }
    }
    if (env.INTERNAL_PLUGIN_INVOKE_GATEWAY_URL && !env.INTERNAL_PLUGIN_INVOKE_SECRET) {
      ctx.addIssue({
        code: 'custom',
        path: ['INTERNAL_PLUGIN_INVOKE_SECRET'],
        message: 'INTERNAL_PLUGIN_INVOKE_SECRET is required when the internal invoke gateway is enabled'
      });
    }
    if (!env.CONNECTION_GATEWAY_BASE_URL || env.NODE_ENV !== 'production') {
      return;
    }

    const token = env.CONNECTION_GATEWAY_AUTH_TOKEN;
    if (!token) {
      ctx.addIssue({
        code: 'custom',
        path: ['CONNECTION_GATEWAY_AUTH_TOKEN'],
        message: 'CONNECTION_GATEWAY_AUTH_TOKEN is required in production'
      });
    } else if (
      token.length < MIN_PRODUCTION_AUTH_TOKEN_LENGTH ||
      WEAK_AUTH_TOKENS.has(token.toLowerCase())
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['CONNECTION_GATEWAY_AUTH_TOKEN'],
        message: `CONNECTION_GATEWAY_AUTH_TOKEN must be at least ${MIN_PRODUCTION_AUTH_TOKEN_LENGTH} characters and not use a default value in production`
      });
    }

    // 生产启用远程调试时强制要求显式强 JWT_SECRET，禁止静默回退开发默认密钥导致公网伪造 Connect Token。
    validateProductionJwtSecret(env.JWT_SECRET, ctx);
  })
  .transform((env) => ({
    ...env,
    REMOTE_DEBUG_ENABLED: Boolean(env.CONNECTION_GATEWAY_BASE_URL)
  }));

const GatewayEnvSchema = z
  .object({
    ...SharedRuntimeEnvSchema,

    // Connection Gateway 服务配置
    CONNECTION_GATEWAY_PORT: PositiveIntSchema.min(1024).max(65535).default(3010),
    CONNECTION_GATEWAY_WS_PORT: PositiveIntSchema.min(1024).max(65535).default(3011),
    CONNECTION_GATEWAY_WS_PATH: z.string().min(1).default('/connection-gateway/v1'),
    CONNECTION_GATEWAY_ROLES: GatewayRolesEnvSchema,
    CONNECTION_GATEWAY_STATE_DRIVER: z.enum(['redis', 'memory']).default('redis'),
    CONNECTION_GATEWAY_REDIS_PREFIX: z.string().min(1).default('gw:'),
    CONNECTION_GATEWAY_NODE_ID: z.string().optional(),
    CONNECTION_GATEWAY_INTERNAL_URL: z.url().optional(),
    POD_IP: z.string().optional(),
    CONNECTION_GATEWAY_HEARTBEAT_INTERVAL_MS: PositiveIntSchema.default(5_000),
    CONNECTION_GATEWAY_NODE_HEARTBEAT_TTL_MS: PositiveIntSchema.default(15_000),
    CONNECTION_GATEWAY_LEASE_TTL_MS: PositiveIntSchema.default(15_000),
    CONNECTION_GATEWAY_OUTBOUND_RECONCILE_INTERVAL_MS: PositiveIntSchema.default(10_000),
    CONNECTION_GATEWAY_MAX_CONNECTIONS: PositiveIntSchema.default(5_000),
    CONNECTION_GATEWAY_MAX_IN_FLIGHT_PER_CONNECTION: PositiveIntSchema.default(50),
    CONNECTION_GATEWAY_MAX_FRAME_BYTES: PositiveIntSchema.default(1024 * 1024),
    CONNECTION_GATEWAY_SLOW_CONSUMER_BUFFER_BYTES: PositiveIntSchema.default(8 * 1024 * 1024),
    CONNECTION_GATEWAY_UPSTREAM_SINKS: GatewayUpstreamSinksEnvSchema,

    // 认证配置
    AUTH_TOKEN: AuthTokenSchema,
    JWT_SECRET: JwtSecretSchema
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV !== 'production') {
      return;
    }

    // 生产环境 Connection Gateway 必须配置强 JWT_SECRET，禁止回退开发默认密钥。
    validateProductionJwtSecret(env.JWT_SECRET, ctx);
  });

export type ServerEnv = {
  NODE_ENV: 'development' | 'production' | 'test';
  PORT: number;
  AUTH_TOKEN: string;
  JWT_SECRET: string;
  REMOTE_DEBUG_ENABLED: boolean;
  COWORKERD_API_SERVER_URL?: string;
  COWORKERD_INGRESS_URL?: string;
  COWORKERD_MANAGEMENT_TOKEN?: string;
  COWORKERD_COMPATIBILITY_DATE: string;
  COWORKERD_DEFAULT_CPU_MS: number;
  COWORKERD_DEFAULT_MEMORY_MIB: number;
  CONNECTION_GATEWAY_BASE_URL?: string;
  CONNECTION_GATEWAY_PUBLIC_URL: string;
  CONNECTION_GATEWAY_AUTH_TOKEN?: string;
  CONNECTION_GATEWAY_DEBUG_SESSION_TTL_MS: number;
  CONNECTION_GATEWAY_DEBUG_TICKET_TTL_MS: number;
  CONNECTION_GATEWAY_DEBUG_REQUEST_TIMEOUT_MS: number;
  INTERNAL_PLUGIN_INVOKE_GATEWAY_URL?: string;
  INTERNAL_PLUGIN_INVOKE_SECRET?: string;
  INTERNAL_PLUGIN_INVOKE_TOKEN_TTL_MS: number;
  HTTP_PROXY?: string;
  HTTPS_PROXY?: string;
  NO_PROXY?: string;
  ALL_PROXY?: string;
  MONGODB_URI: string;
  MONGO_MAX_LINK: number;
  SYNC_INDEX: boolean;
  REDIS_URL: string;
  LOG_ENABLE_CONSOLE: boolean;
  LOG_CONSOLE_LEVEL: 'trace' | 'debug' | 'info' | 'warning' | 'error' | 'fatal';
  LOG_ENABLE_OTEL: boolean;
  LOG_OTEL_LEVEL: 'trace' | 'debug' | 'info' | 'warning' | 'error' | 'fatal';
  LOG_OTEL_SERVICE_NAME: string;
  LOG_OTEL_URL: string;
  METRICS_ENABLE_OTEL: boolean;
  METRICS_OTEL_SERVICE_NAME: string;
  METRICS_OTEL_URL: string;
  METRICS_EXPORT_INTERVAL_MS: number;
  METRICS_EXPORT_TIMEOUT_MS: number;
  METRICS_INCLUDE_PLUGIN_VERSION: boolean;
  METRICS_INCLUDE_PLUGIN_ETAG: boolean;
  METRICS_INCLUDE_HOSTNAME: boolean;
  SERVICE_INSTANCE_ID?: string;
  DEPLOYMENT_ENVIRONMENT?: string;
  ALLOWED_INSTALL_HOSTS?: string;
  DISABLE_SSRF_CHECK: boolean;
  PLUGIN_RUNTIME_MODE: 'localPool' | 'coworkerd';
  PLUGIN_REGISTER_CONCURRENCY: number;
  POOL_HEALTH_CHECK_INTERVAL: number;
  POOL_MAX_TOTAL_PODS: number;
  POOL_SERVICE_MIN_PODS: number;
  POOL_SERVICE_MAX_PODS: number;
  POOL_SERVICE_IDLE_TIMEOUT: number;
  POOL_SERVICE_POD_TIMEOUT: number;
  POOL_SERVICE_POD_STARTUP_TIMEOUT: number;
  POOL_SERVICE_MAX_CONCURRENT_REQUESTS_PER_POD: number;
  POOL_SERVICE_MAX_REQUESTS_PER_POD: number;
  POOL_SERVICE_POD_MAX_OLD_SPACE_SIZE_MB: number;
  POOL_SERVICE_POD_ALLOW_NET: boolean;
  POOL_SERVICE_POD_NODE_OPTIONS?: string;
  POOL_SERVICE_POD_TERMINATION_GRACE_PERIOD: number;
  POOL_SERVICE_MAX_QUEUE_SIZE: number;
  POOL_SERVICE_QUEUE_TIMEOUT: number;
  POOL_SERVICE_STARTUP_RETRY_BASE_DELAY: number;
  POOL_SERVICE_STARTUP_RETRY_MAX_DELAY: number;
  LOCAL_FILE_BASE_PATH: string;
  S3_FILE_BASE_PATH: string;
  HOSTNAME?: string;
  MAX_API_SIZE: number;
  FASTGPT_BASE_URL: string;
  SERVICE_REQUEST_MAX_CONTENT_LENGTH: number;
  DISABLE_CACHE: boolean;
  MODEL_PROVIDER_PRIORITY: string;
  MODEL_CHANNEL_PRIORITY: string;
  MAX_FILE_SIZE: number;
  STORAGE_VENDOR: 'minio' | 'aws-s3' | 'cos' | 'oss';
  STORAGE_REGION: string;
  STORAGE_ACCESS_KEY_ID: string;
  STORAGE_SECRET_ACCESS_KEY: string;
  STORAGE_PUBLIC_BUCKET: string;
  STORAGE_PRIVATE_BUCKET: string;
  STORAGE_EXTERNAL_ENDPOINT: string;
  STORAGE_S3_ENDPOINT: string;
  STORAGE_S3_FORCE_PATH_STYLE: boolean;
  STORAGE_S3_MAX_RETRIES: number;
  STORAGE_PUBLIC_ACCESS_EXTRA_SUB_PATH?: string;
  STORAGE_COS_PROTOCOL: 'https:' | 'http:';
  STORAGE_COS_USE_ACCELERATE: boolean;
  STORAGE_COS_CNAME_DOMAIN?: string;
  STORAGE_COS_PROXY?: string;
  STORAGE_OSS_ENDPOINT?: string;
  STORAGE_OSS_INTERNAL: boolean;
  STORAGE_OSS_SECURE: boolean;
  STORAGE_OSS_ENABLE_PROXY: boolean;
  STORAGE_OSS_CNAME: boolean;
};

export type GatewayEnv = Pick<
  ServerEnv,
  | 'NODE_ENV'
  | 'HTTP_PROXY'
  | 'HTTPS_PROXY'
  | 'NO_PROXY'
  | 'ALL_PROXY'
  | 'REDIS_URL'
  | 'LOG_ENABLE_CONSOLE'
  | 'LOG_CONSOLE_LEVEL'
  | 'LOG_ENABLE_OTEL'
  | 'LOG_OTEL_LEVEL'
  | 'LOG_OTEL_SERVICE_NAME'
  | 'LOG_OTEL_URL'
  | 'METRICS_ENABLE_OTEL'
  | 'METRICS_OTEL_SERVICE_NAME'
  | 'METRICS_OTEL_URL'
  | 'METRICS_EXPORT_INTERVAL_MS'
  | 'METRICS_EXPORT_TIMEOUT_MS'
  | 'METRICS_INCLUDE_PLUGIN_VERSION'
  | 'METRICS_INCLUDE_PLUGIN_ETAG'
  | 'METRICS_INCLUDE_HOSTNAME'
  | 'SERVICE_INSTANCE_ID'
  | 'DEPLOYMENT_ENVIRONMENT'
  | 'AUTH_TOKEN'
  | 'JWT_SECRET'
> & {
  CONNECTION_GATEWAY_PORT: number;
  CONNECTION_GATEWAY_WS_PORT: number;
  CONNECTION_GATEWAY_WS_PATH: string;
  CONNECTION_GATEWAY_ROLES: GatewayRole[];
  CONNECTION_GATEWAY_STATE_DRIVER: 'redis' | 'memory';
  CONNECTION_GATEWAY_REDIS_PREFIX: string;
  CONNECTION_GATEWAY_NODE_ID?: string;
  CONNECTION_GATEWAY_INTERNAL_URL?: string;
  POD_IP?: string;
  CONNECTION_GATEWAY_HEARTBEAT_INTERVAL_MS: number;
  CONNECTION_GATEWAY_NODE_HEARTBEAT_TTL_MS: number;
  CONNECTION_GATEWAY_LEASE_TTL_MS: number;
  CONNECTION_GATEWAY_OUTBOUND_RECONCILE_INTERVAL_MS: number;
  CONNECTION_GATEWAY_MAX_CONNECTIONS: number;
  CONNECTION_GATEWAY_MAX_IN_FLIGHT_PER_CONNECTION: number;
  CONNECTION_GATEWAY_MAX_FRAME_BYTES: number;
  CONNECTION_GATEWAY_SLOW_CONSUMER_BUFFER_BYTES: number;
  CONNECTION_GATEWAY_UPSTREAM_SINKS: Record<string, GatewayUpstreamSinkConfig>;
};

export const serverEnv: ServerEnv = createLazyValidatedEnv<ServerEnv>(ServerEnvSchema);
export const gatewayEnv: GatewayEnv = createLazyValidatedEnv<GatewayEnv>(GatewayEnvSchema);

export const env: ServerEnv = serverEnv;
