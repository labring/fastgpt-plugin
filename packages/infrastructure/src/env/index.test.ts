import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const originalEnv = process.env;

const resetEnv = () => {
  process.env = { ...originalEnv };
  delete process.env.AUTH_TOKEN;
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
  delete process.env.DB_DIALECT;
  delete process.env.OCEANBASE_DB_URI;
  delete process.env.OCEANBASE_MAX_LINK;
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
    process.env.CONNECTION_GATEWAY_BASE_URL = 'http://localhost:3010';
    process.env.CONNECTION_GATEWAY_AUTH_TOKEN = 'g'.repeat(32);

    const { serverEnv } = await import('./index');

    expect(serverEnv.AUTH_TOKEN).toBe('s'.repeat(32));
    expect(serverEnv.CONNECTION_GATEWAY_AUTH_TOKEN).toBe('g'.repeat(32));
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

  it('defaults DB_DIALECT to mongo with optional OCEANBASE_DB_URI', async () => {
    const { env } = await import('./index');

    expect(env.DB_DIALECT).toBe('mongo');
    expect(env.OCEANBASE_DB_URI).toBeUndefined();
    expect(env.OCEANBASE_MAX_LINK).toBe(10);
  });

  it('requires OCEANBASE_DB_URI when DB_DIALECT is oceanbase', async () => {
    process.env.DB_DIALECT = 'oceanbase';

    const { env } = await import('./index');

    expect(() => env.DB_DIALECT).toThrow('OCEANBASE_DB_URI');
  });

  it('rejects non-mysql OCEANBASE_DB_URI protocol when DB_DIALECT is oceanbase', async () => {
    process.env.DB_DIALECT = 'oceanbase';
    process.env.OCEANBASE_DB_URI = 'postgres://user:pass@localhost:5432/db';

    const { env } = await import('./index');

    expect(() => env.DB_DIALECT).toThrow('OCEANBASE_DB_URI');
  });

  it('accepts valid mysql and mysqls OCEANBASE_DB_URI when DB_DIALECT is oceanbase', async () => {
    process.env.DB_DIALECT = 'oceanbase';
    process.env.OCEANBASE_DB_URI = 'mysql://user:pass@localhost:2881/fastgpt_plugin';
    process.env.OCEANBASE_MAX_LINK = '16';

    const { env } = await import('./index');

    expect(env.DB_DIALECT).toBe('oceanbase');
    expect(env.OCEANBASE_DB_URI).toBe('mysql://user:pass@localhost:2881/fastgpt_plugin');
    expect(env.OCEANBASE_MAX_LINK).toBe(16);

    vi.resetModules();
    resetEnv();
    process.env.DB_DIALECT = 'oceanbase';
    process.env.OCEANBASE_DB_URI = 'mysqls://user:pass@localhost:2881/fastgpt_plugin';

    const { env: tlsEnv } = await import('./index');
    expect(tlsEnv.OCEANBASE_DB_URI).toBe('mysqls://user:pass@localhost:2881/fastgpt_plugin');
  });
});
