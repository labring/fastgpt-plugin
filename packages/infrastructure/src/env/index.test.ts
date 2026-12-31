import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const originalEnv = process.env;

const resetEnv = () => {
  process.env = { ...originalEnv };
  delete process.env.AUTH_TOKEN;
  delete process.env.JWT_SECRET;
  delete process.env.CONNECTION_GATEWAY_BASE_URL;
  delete process.env.CONNECTION_GATEWAY_AUTH_TOKEN;
  delete process.env.NODE_ENV;
  delete process.env.DISABLE_SSRF_CHECK;
  delete process.env.ALLOWED_INSTALL_HOSTS;
  delete process.env.METRICS_ENABLE_OTEL;
  delete process.env.METRICS_OTEL_URL;
  delete process.env.METRICS_EXPORT_INTERVAL_MS;
  delete process.env.METRICS_EXPORT_TIMEOUT_MS;
  delete process.env.POOL_SERVICE_POD_MAX_OLD_SPACE_SIZE_MB;
  delete process.env.POOL_SERVICE_POD_ALLOW_NET;
  delete process.env.POOL_SERVICE_POD_NODE_OPTIONS;
  delete process.env.POOL_SERVICE_POD_TERMINATION_GRACE_PERIOD;
  delete process.env.POOL_SERVICE_POD_STARTUP_TIMEOUT;
  delete process.env.PLUGIN_REGISTER_CONCURRENCY;
  delete process.env.INTERNAL_PLUGIN_INVOKE_GATEWAY_URL;
  delete process.env.INTERNAL_PLUGIN_INVOKE_SECRET;
  delete process.env.INTERNAL_PLUGIN_INVOKE_TOKEN_TTL_MS;
  delete process.env.PLUGIN_RUNTIME_MODE;
  delete process.env.COWORKERD_API_SERVER_URL;
  delete process.env.COWORKERD_INGRESS_URL;
  delete process.env.COWORKERD_MANAGEMENT_TOKEN;
  delete process.env.COWORKERD_COMPATIBILITY_DATE;
  delete process.env.COWORKERD_DEFAULT_CPU_MS;
  delete process.env.COWORKERD_DEFAULT_MEMORY_MIB;
  delete process.env.CONNECTION_GATEWAY_ROLES;
  delete process.env.CONNECTION_GATEWAY_REDIS_PREFIX;
  delete process.env.CONNECTION_GATEWAY_UPSTREAM_SINKS;
  delete process.env.CONNECTION_GATEWAY_STATE_DRIVER;
};

describe('env AUTH_TOKEN', () => {
  beforeEach(() => {
    vi.resetModules();
    resetEnv();
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it('keeps the development fallback token for local compatibility', async () => {
    const { env } = await import('./index');

    expect(env.AUTH_TOKEN).toBe('token');
  });

  it('allows FastGPT hosts for plugin URL installation by default', async () => {
    const { env } = await import('./index');

    expect(env.ALLOWED_INSTALL_HOSTS).toBe('*.fastgpt.cn');
  });

  it('requires AUTH_TOKEN in production', async () => {
    process.env.NODE_ENV = 'production';

    const { env } = await import('./index');

    expect(() => env.AUTH_TOKEN).toThrow('AUTH_TOKEN');
  });

  it('rejects default AUTH_TOKEN values in production', async () => {
    process.env.NODE_ENV = 'production';
    process.env.AUTH_TOKEN = 'token';

    const { env } = await import('./index');

    expect(() => env.AUTH_TOKEN).toThrow('AUTH_TOKEN');
  });

  it('rejects short AUTH_TOKEN values in production', async () => {
    process.env.NODE_ENV = 'production';
    process.env.AUTH_TOKEN = 'short-token';

    const { env } = await import('./index');

    expect(() => env.AUTH_TOKEN).toThrow('AUTH_TOKEN');
  });

  it('accepts a strong AUTH_TOKEN in production', async () => {
    process.env.NODE_ENV = 'production';
    process.env.AUTH_TOKEN = 'a'.repeat(32);
    process.env.CONNECTION_GATEWAY_AUTH_TOKEN = 'b'.repeat(32);

    const { env } = await import('./index');

    expect(env.AUTH_TOKEN).toBe('a'.repeat(32));
  });

  it('allows server auth token and gateway auth token to differ', async () => {
    process.env.AUTH_TOKEN = 'server-token';
    process.env.CONNECTION_GATEWAY_BASE_URL = 'http://localhost:3010';
    process.env.CONNECTION_GATEWAY_AUTH_TOKEN = 'gateway-token';

    const { serverEnv } = await import('./index');

    expect(serverEnv.AUTH_TOKEN).toBe('server-token');
    expect(serverEnv.CONNECTION_GATEWAY_AUTH_TOKEN).toBe('gateway-token');
  });

  it('falls back to AUTH_TOKEN for gateway auth token in local development', async () => {
    process.env.AUTH_TOKEN = 'server-and-gateway-token';
    process.env.CONNECTION_GATEWAY_BASE_URL = 'http://localhost:3010';

    const { serverEnv } = await import('./index');

    expect(serverEnv.CONNECTION_GATEWAY_AUTH_TOKEN).toBe('server-and-gateway-token');
  });

  it('keeps remote debug disabled when gateway base url is not configured', async () => {
    const { serverEnv } = await import('./index');

    expect(serverEnv.REMOTE_DEBUG_ENABLED).toBe(false);
    expect(serverEnv.CONNECTION_GATEWAY_BASE_URL).toBeUndefined();
  });

  it('enables remote debug when gateway base url is configured', async () => {
    process.env.CONNECTION_GATEWAY_BASE_URL = 'http://localhost:3010';

    const { serverEnv } = await import('./index');

    expect(serverEnv.REMOTE_DEBUG_ENABLED).toBe(true);
    expect(serverEnv.CONNECTION_GATEWAY_BASE_URL).toBe('http://localhost:3010');
  });

  it('does not require an explicit gateway auth token in production when remote debug is disabled', async () => {
    process.env.NODE_ENV = 'production';
    process.env.AUTH_TOKEN = 'a'.repeat(32);

    const { serverEnv } = await import('./index');

    expect(serverEnv.REMOTE_DEBUG_ENABLED).toBe(false);
    expect(serverEnv.CONNECTION_GATEWAY_AUTH_TOKEN).toBeUndefined();
  });

  it('requires an explicit gateway auth token in production when remote debug is enabled', async () => {
    process.env.NODE_ENV = 'production';
    process.env.AUTH_TOKEN = 'a'.repeat(32);
    process.env.CONNECTION_GATEWAY_BASE_URL = 'http://localhost:3010';

    const { serverEnv } = await import('./index');

    expect(() => serverEnv.CONNECTION_GATEWAY_AUTH_TOKEN).toThrow('CONNECTION_GATEWAY_AUTH_TOKEN');
  });

  it('accepts different strong server and gateway auth tokens in production', async () => {
    process.env.NODE_ENV = 'production';
    process.env.AUTH_TOKEN = 's'.repeat(32);
    process.env.JWT_SECRET = 'j'.repeat(32);
    process.env.CONNECTION_GATEWAY_BASE_URL = 'http://localhost:3010';
    process.env.CONNECTION_GATEWAY_AUTH_TOKEN = 'g'.repeat(32);

    const { serverEnv } = await import('./index');

    expect(serverEnv.AUTH_TOKEN).toBe('s'.repeat(32));
    expect(serverEnv.CONNECTION_GATEWAY_AUTH_TOKEN).toBe('g'.repeat(32));
    expect(serverEnv.JWT_SECRET).toBe('j'.repeat(32));
  });

  it('requires Coworkerd control, ingress and reverse-invoke settings when explicitly selected', async () => {
    process.env.PLUGIN_RUNTIME_MODE = 'coworkerd';
    const { serverEnv } = await import('./index');
    expect(() => serverEnv.PLUGIN_RUNTIME_MODE).toThrow(/COWORKERD_API_SERVER_URL/);
  });

  it('accepts Coworkerd mode only with its complete server-side configuration', async () => {
    process.env.PLUGIN_RUNTIME_MODE = 'coworkerd';
    process.env.COWORKERD_API_SERVER_URL = 'https://control.internal';
    process.env.COWORKERD_INGRESS_URL = 'https://ingress.internal';
    process.env.COWORKERD_MANAGEMENT_TOKEN = 'management-secret';
    process.env.INTERNAL_PLUGIN_INVOKE_GATEWAY_URL = 'https://plugin.internal/internal/plugin-invoke/v1';
    process.env.INTERNAL_PLUGIN_INVOKE_SECRET = 'test-only-secret-with-at-least-32-characters';
    const { serverEnv } = await import('./index');
    expect(serverEnv.PLUGIN_RUNTIME_MODE).toBe('coworkerd');
    expect(serverEnv.COWORKERD_COMPATIBILITY_DATE).toBe('2026-11-29');
    expect(serverEnv.COWORKERD_DEFAULT_CPU_MS).toBe(30_000);
    expect(serverEnv.COWORKERD_DEFAULT_MEMORY_MIB).toBe(128);
  });

  it('keeps LocalPool selected by default and does not require Coworkerd settings', async () => {
    const { serverEnv } = await import('./index');
    expect(serverEnv.PLUGIN_RUNTIME_MODE).toBe('localPool');
    expect(serverEnv.COWORKERD_API_SERVER_URL).toBeUndefined();
  });

  it.each(['coworker', 'serverless', 'unknown'])('rejects unsupported PLUGIN_RUNTIME_MODE=%s instead of falling back to localPool', async (mode) => {
    process.env.PLUGIN_RUNTIME_MODE = mode;
    const { serverEnv } = await import('./index');
    expect(() => serverEnv.PLUGIN_RUNTIME_MODE).toThrow('PLUGIN_RUNTIME_MODE');
  });

  it('requires the complete Coworkerd runtime configuration when explicitly selected', async () => {
    process.env.PLUGIN_RUNTIME_MODE = 'coworkerd';
    const { serverEnv } = await import('./index');
    expect(() => serverEnv.PLUGIN_RUNTIME_MODE).toThrow('COWORKERD_API_SERVER_URL');
  });

  it('accepts a complete Coworkerd runtime configuration', async () => {
    process.env.PLUGIN_RUNTIME_MODE = 'coworkerd';
    process.env.COWORKERD_API_SERVER_URL = 'https://coworkerd.internal/v1';
    process.env.COWORKERD_INGRESS_URL = 'https://workers.internal';
    process.env.COWORKERD_MANAGEMENT_TOKEN = 'management-test';
    process.env.INTERNAL_PLUGIN_INVOKE_GATEWAY_URL = 'https://plugin.internal/internal/plugin-invoke/v1';
    process.env.INTERNAL_PLUGIN_INVOKE_SECRET = 'test-only-secret-with-at-least-32-characters';
    const { serverEnv } = await import('./index');
    expect(serverEnv.PLUGIN_RUNTIME_MODE).toBe('coworkerd');
    expect(serverEnv.COWORKERD_COMPATIBILITY_DATE).toBe('2026-11-29');
    expect(serverEnv.COWORKERD_DEFAULT_CPU_MS).toBe(30_000);
    expect(serverEnv.COWORKERD_DEFAULT_MEMORY_MIB).toBe(128);
  });

  it('keeps internal invocation disabled by default', async () => {
    const { serverEnv } = await import('./index');
    expect(serverEnv.INTERNAL_PLUGIN_INVOKE_GATEWAY_URL).toBeUndefined();
    expect(serverEnv.INTERNAL_PLUGIN_INVOKE_SECRET).toBeUndefined();
  });

  it('requires a dedicated secret when internal invocation is enabled', async () => {
    process.env.INTERNAL_PLUGIN_INVOKE_GATEWAY_URL = 'https://plugin.internal/internal/plugin-invoke/v1';
    const { serverEnv } = await import('./index');
    expect(() => serverEnv.INTERNAL_PLUGIN_INVOKE_GATEWAY_URL).toThrow('INTERNAL_PLUGIN_INVOKE_SECRET');
  });

  it.each(['file:///tmp/gateway', 'https://user:password@host/invoke', 'https://host/invoke?token=secret'])('rejects unsafe internal gateway URL %s', async (url) => {
    process.env.INTERNAL_PLUGIN_INVOKE_GATEWAY_URL = url;
    process.env.INTERNAL_PLUGIN_INVOKE_SECRET = 'test-only-secret-with-at-least-32-characters';
    const { serverEnv } = await import('./index');
    expect(() => serverEnv.INTERNAL_PLUGIN_INVOKE_GATEWAY_URL).toThrow('INTERNAL_PLUGIN_INVOKE_GATEWAY_URL');
  });

  it('accepts a bounded internal invoke TTL with a dedicated key', async () => {
    process.env.INTERNAL_PLUGIN_INVOKE_GATEWAY_URL = 'https://plugin.internal/internal/plugin-invoke/v1';
    process.env.INTERNAL_PLUGIN_INVOKE_SECRET = 'test-only-secret-with-at-least-32-characters';
    process.env.INTERNAL_PLUGIN_INVOKE_TOKEN_TTL_MS = '10000';
    const { serverEnv } = await import('./index');
    expect(serverEnv.INTERNAL_PLUGIN_INVOKE_TOKEN_TTL_MS).toBe(10000);
  });

  it('rejects an excessively long internal invoke TTL', async () => {
    process.env.INTERNAL_PLUGIN_INVOKE_TOKEN_TTL_MS = '30001';
    const { serverEnv } = await import('./index');
    expect(() => serverEnv.INTERNAL_PLUGIN_INVOKE_TOKEN_TTL_MS).toThrow('INTERNAL_PLUGIN_INVOKE_TOKEN_TTL_MS');
  });

  it('keeps metrics disabled by default', async () => {
    const { env } = await import('./index');

    expect(env.METRICS_ENABLE_OTEL).toBe(false);
    expect(env.METRICS_OTEL_URL).toBe('http://localhost:4318/v1/metrics');
    expect(env.METRICS_EXPORT_INTERVAL_MS).toBe(30_000);
    expect(env.METRICS_EXPORT_TIMEOUT_MS).toBe(10_000);
  });

  it('rejects invalid metrics OTLP URLs', async () => {
    process.env.METRICS_OTEL_URL = 'not-a-url';

    const { env } = await import('./index');

    expect(() => env.METRICS_OTEL_URL).toThrow('METRICS_OTEL_URL');
  });

  it('rejects non-positive metrics export timings', async () => {
    process.env.METRICS_EXPORT_INTERVAL_MS = '0';

    const { env } = await import('./index');

    expect(() => env.METRICS_EXPORT_INTERVAL_MS).toThrow('METRICS_EXPORT_INTERVAL_MS');
  });

  it('does not require server gateway client token when only gateway env is read', async () => {
    process.env.NODE_ENV = 'production';
    process.env.AUTH_TOKEN = 'g'.repeat(32);
    process.env.JWT_SECRET = 'j'.repeat(32);

    const { gatewayEnv } = await import('./index');

    expect(gatewayEnv.AUTH_TOKEN).toBe('g'.repeat(32));
  });

  it('does not require server gateway client token when gateway imports auth middleware factory', async () => {
    process.env.NODE_ENV = 'production';
    process.env.AUTH_TOKEN = 'g'.repeat(32);

    await expect(import('../hono/middleware/auth')).resolves.toHaveProperty(
      'createBearerHonoAuthMiddleware'
    );
  });

  it('does not require server gateway client token when gateway imports shared Redis client', async () => {
    process.env.NODE_ENV = 'production';
    process.env.AUTH_TOKEN = 'g'.repeat(32);

    await expect(import('../redis/redis-client')).resolves.toHaveProperty('RedisClient');
  });

  it('uses bounded local-pool process defaults', async () => {
    const { env } = await import('./index');

    expect(env.POOL_SERVICE_POD_MAX_OLD_SPACE_SIZE_MB).toBe(512);
    expect(env.POOL_SERVICE_POD_ALLOW_NET).toBe(false);
    expect(env.POOL_SERVICE_POD_NODE_OPTIONS).toBeUndefined();
    expect(env.POOL_SERVICE_POD_TERMINATION_GRACE_PERIOD).toBe(5_000);
    expect(env.POOL_SERVICE_POD_STARTUP_TIMEOUT).toBe(10_000);
  });

  it('allows configuring local-pool pod startup timeout', async () => {
    process.env.POOL_SERVICE_POD_STARTUP_TIMEOUT = '25000';

    const { env } = await import('./index');

    expect(env.POOL_SERVICE_POD_STARTUP_TIMEOUT).toBe(25_000);
  });

  it('rejects a non-positive local-pool pod startup timeout', async () => {
    process.env.POOL_SERVICE_POD_STARTUP_TIMEOUT = '0';

    const { env } = await import('./index');

    expect(() => env.POOL_SERVICE_POD_STARTUP_TIMEOUT).toThrow(
      'POOL_SERVICE_POD_STARTUP_TIMEOUT'
    );
  });

  it('trims POOL_SERVICE_POD_NODE_OPTIONS and ignores blank values', async () => {
    process.env.POOL_SERVICE_POD_NODE_OPTIONS =
      '  --no-network-family-autoselection --dns-result-order=ipv4first  ';

    const { env } = await import('./index');

    expect(env.POOL_SERVICE_POD_NODE_OPTIONS).toBe(
      '--no-network-family-autoselection --dns-result-order=ipv4first'
    );

    vi.resetModules();
    resetEnv();
    process.env.POOL_SERVICE_POD_NODE_OPTIONS = '   ';

    const { env: blankEnv } = await import('./index');

    expect(blankEnv.POOL_SERVICE_POD_NODE_OPTIONS).toBeUndefined();
  });

  it('allows enabling local-pool network access explicitly', async () => {
    process.env.POOL_SERVICE_POD_ALLOW_NET = 'true';

    const { env } = await import('./index');

    expect(env.POOL_SERVICE_POD_ALLOW_NET).toBe(true);
  });

  it('rejects a non-positive local-pool heap limit', async () => {
    process.env.POOL_SERVICE_POD_MAX_OLD_SPACE_SIZE_MB = '0';

    const { env } = await import('./index');

    expect(() => env.POOL_SERVICE_POD_MAX_OLD_SPACE_SIZE_MB).toThrow(
      'POOL_SERVICE_POD_MAX_OLD_SPACE_SIZE_MB'
    );
  });

  it('rejects a non-positive local-pool termination grace period', async () => {
    process.env.POOL_SERVICE_POD_TERMINATION_GRACE_PERIOD = '0';

    const { env } = await import('./index');

    expect(() => env.POOL_SERVICE_POD_TERMINATION_GRACE_PERIOD).toThrow(
      'POOL_SERVICE_POD_TERMINATION_GRACE_PERIOD'
    );
  });

  it('defaults plugin registration concurrency to four', async () => {
    const { env } = await import('./index');

    expect(env.PLUGIN_REGISTER_CONCURRENCY).toBe(4);
  });

  it('uses the configured plugin registration concurrency', async () => {
    process.env.PLUGIN_REGISTER_CONCURRENCY = '7';

    const { env } = await import('./index');

    expect(env.PLUGIN_REGISTER_CONCURRENCY).toBe(7);
  });

  it('decouples GatewayEnv from MongoDB and parses roles, redis prefix, and upstream sinks', async () => {
    process.env.CONNECTION_GATEWAY_ROLES = 'inbound, outbound, inbound';
    process.env.CONNECTION_GATEWAY_REDIS_PREFIX = 'custom-gw:';
    process.env.CONNECTION_GATEWAY_STATE_DRIVER = 'memory';
    process.env.CONNECTION_GATEWAY_UPSTREAM_SINKS = JSON.stringify({
      'plugin-debug': {
        type: 'http',
        url: 'http://plugin-server:3000/api/internal/connection-gateway/events',
        authToken: 'secret-token'
      }
    });

    const { gatewayEnv } = await import('./index');

    expect('MONGODB_URI' in gatewayEnv).toBe(false);
    expect(gatewayEnv.CONNECTION_GATEWAY_ROLES).toEqual(['inbound', 'outbound']);
    expect(gatewayEnv.CONNECTION_GATEWAY_REDIS_PREFIX).toBe('custom-gw:');
    expect(gatewayEnv.CONNECTION_GATEWAY_STATE_DRIVER).toBe('memory');
    expect(gatewayEnv.CONNECTION_GATEWAY_UPSTREAM_SINKS['plugin-debug']).toEqual({
      type: 'http',
      url: 'http://plugin-server:3000/api/internal/connection-gateway/events',
      authToken: 'secret-token',
      timeoutMs: 5_000,
      maxRetries: 2
    });
  });

  it('rejects unknown CONNECTION_GATEWAY_ROLES values', async () => {
    process.env.CONNECTION_GATEWAY_ROLES = 'inbound,invalid-role';

    const { gatewayEnv } = await import('./index');

    expect(() => gatewayEnv.CONNECTION_GATEWAY_ROLES).toThrow('CONNECTION_GATEWAY_ROLES');
  });

  it('rejects missing, blank, default, or short JWT_SECRET in production for gateway and remote-debug server', async () => {
    // 1. Gateway omits JWT_SECRET in production
    process.env.NODE_ENV = 'production';
    process.env.AUTH_TOKEN = 'g'.repeat(32);
    let mod = await import('./index');
    expect(() => mod.gatewayEnv.JWT_SECRET).toThrow('JWT_SECRET');

    // 2. Gateway sets blank JWT_SECRET in production
    vi.resetModules();
    resetEnv();
    process.env.NODE_ENV = 'production';
    process.env.AUTH_TOKEN = 'g'.repeat(32);
    process.env.JWT_SECRET = '   ';
    mod = await import('./index');
    expect(() => mod.gatewayEnv.JWT_SECRET).toThrow('JWT_SECRET');

    // 3. Gateway sets default DEV_JWT_SECRET in production
    vi.resetModules();
    resetEnv();
    process.env.NODE_ENV = 'production';
    process.env.AUTH_TOKEN = 'g'.repeat(32);
    process.env.JWT_SECRET = 'fastgpt-plugin-secret';
    mod = await import('./index');
    expect(() => mod.gatewayEnv.JWT_SECRET).toThrow('JWT_SECRET');

    // 4. Gateway sets short JWT_SECRET in production
    vi.resetModules();
    resetEnv();
    process.env.NODE_ENV = 'production';
    process.env.AUTH_TOKEN = 'g'.repeat(32);
    process.env.JWT_SECRET = 'short';
    mod = await import('./index');
    expect(() => mod.gatewayEnv.JWT_SECRET).toThrow('JWT_SECRET');

    // 5. Server with CONNECTION_GATEWAY_BASE_URL omits JWT_SECRET in production
    vi.resetModules();
    resetEnv();
    process.env.NODE_ENV = 'production';
    process.env.AUTH_TOKEN = 's'.repeat(32);
    process.env.CONNECTION_GATEWAY_BASE_URL = 'http://localhost:3010';
    process.env.CONNECTION_GATEWAY_AUTH_TOKEN = 'g'.repeat(32);
    mod = await import('./index');
    expect(() => mod.serverEnv.JWT_SECRET).toThrow('JWT_SECRET');
  });
});
