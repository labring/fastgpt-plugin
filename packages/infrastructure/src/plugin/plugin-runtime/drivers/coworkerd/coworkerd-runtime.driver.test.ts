import { describe, expect, it, vi } from 'vitest';

import type { CoworkerdPluginConfigType } from '@domain/entities/plugin-coworkerd.entity';
import type { PluginRuntimeInvokeOptions } from '@domain/ports/plugin/plugin-runtime-manager.port';
import { failureResult, successResult } from '@domain/value-objects/result.vo';
import { StreamData } from '@domain/value-objects/stream.vo';
import { ErrorCode } from '@infrastructure/errors/error.registry';
import type { RuntimeMetricsRecorder } from '@infrastructure/metrics';

import {
  CoworkerdPluginRuntimeDriver,
  type CoworkerdRuntimeDeps,
  resolveCoworkerdTeamTenantId
} from './coworkerd-runtime.driver';

const id = { pluginId: 'Get_Time', version: '1.0.0', etag: 'etag-1' };
const defaults: CoworkerdPluginConfigType = { tenantId: 'system', limits: { cpuMs: 200, memoryMiB: 128 } };
const gatewayUrl = 'https://plugin.internal/internal/plugin-invoke/v1';

const WRITER_ID = '0123456789abcdef';

function fixture(overrides: Partial<CoworkerdRuntimeDeps> = {}) {
  let config = structuredClone(defaults);
  let revision = 1;
  let sequence = 0n;
  const nextChange = () => {
    sequence += 1n;
    return { writer: WRITER_ID, sequence: sequence.toString() };
  };
  const activeVersions = new Map<string, string>();
  const calls: { path: string; search: string; method?: string; body: unknown }[] = [];
  const managementFetch = vi.fn<typeof fetch>(async (url, init) => {
    const parsedUrl = new URL(String(url));
    const path = parsedUrl.pathname;
    calls.push({ path, search: parsedUrl.search, method: init?.method, body: init?.body });
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer management-only');
    if (path === '/v1/status') {
      return Response.json({
        storage: { tenantsRevision: null, credentialsRevision: null },
        nodes: [{ nodeId: 'node-1', reachable: true, storage: { appliedTenantsRevision: null } }]
      });
    }
    if (init?.method === 'GET' && path.endsWith('/deployment')) {
      return Response.json({
        confirmed: 1,
        unconfirmed: 0,
        complete: true,
        confirmedNodes: ['node-1'],
        unconfirmedNodes: []
      });
    }
    if (init?.method === 'GET' && path.endsWith('/system')) {
      return Response.json({ tenant: { id: 'system', name: 'system', status: 'active', defaultLimits: defaults.limits } });
    }
    if (init?.method === 'PATCH' && path.endsWith('/system')) {
      revision++;
      return Response.json({
        tenant: { id: 'system', name: 'system', status: 'active', defaultLimits: defaults.limits },
        revision: String(revision),
        change: nextChange()
      });
    }
    if (init?.method === 'GET' && path.includes('/workers/')) {
      const parts = path.split('/');
      const tenant = parts[3];
      const workerId = parts.at(-1)!;
      const activeVersion = activeVersions.get(`${tenant}/${workerId}`) ?? `v-${workerId.slice(3)}`;
      return Response.json({ workerId: `${tenant}/${workerId}`, activeVersion, valid: true, versions: [] });
    }
    revision++;
    const change = nextChange();
    if (path.includes('/versions/') && init?.method === 'PUT') {
      const parts = path.split('/');
      const tenant = parts[3];
      const workerId = parts[5];
      const versionId = parts[7];
      if (tenant && workerId && versionId) {
        activeVersions.set(`${tenant}/${workerId}`, versionId);
      }
      return Response.json({
        activated: true,
        revision: String(revision),
        change,
        record: { revision: String(revision) }
      });
    }
    return Response.json({ revision: String(revision), change });
  });
  const ingressFetch = vi.fn<typeof fetch>(async (_url, init) => new Headers(init?.headers).get('Accept') === 'application/x-ndjson'
    ? new Response('{"event":"chunk","data":{"ok":true}}\n{"event":"end"}\n', { headers: { 'Content-Type': 'application/x-ndjson' } })
    : Response.json({ ok: true }));
  const build = vi.fn<CoworkerdRuntimeDeps['package'] & object>().mockResolvedValue({ bundle: Buffer.from('tar'), contentHash: 'hash' });
  const resolveWorkerCode = vi.fn<CoworkerdRuntimeDeps['resolveWorkerCode']>().mockResolvedValue(successResult('compiled-worker-code'));
  const configRepo = {
    getPluginRuntimeConfig: vi.fn(async () => successResult(structuredClone(config))),
    savePluginRuntimeConfig: vi.fn(async (_pluginId: string, value: CoworkerdPluginConfigType) => { config = structuredClone(value); return successResult({}); }),
    resetPluginRuntimeConfig: vi.fn(async () => { config = structuredClone(defaults); return successResult(structuredClone(defaults)); })
  };
  const metricsRecorder: RuntimeMetricsRecorder = {
    recordInvocationStarted: vi.fn(),
    recordInvocationCompleted: vi.fn(),
    recordInvocationFailed: vi.fn(),
    recordPodCrash: vi.fn(),
    recordPodStartup: vi.fn()
  };
  const deps: CoworkerdRuntimeDeps = {
    config: { apiServerUrl: 'https://management.internal', ingressUrl: 'https://ingress.internal', managementToken: 'management-only', defaultLimits: defaults.limits, internalInvokeGatewayUrl: gatewayUrl, requestTimeoutMs: 1000 },
    defaultPluginConfig: defaults, configRepo, resolveWorkerCode, package: build,
    compatibilityDate: '2026-01-01', managementFetch, ingressFetch,
    propagationTimeoutMs: 30, propagationPollMs: 1,
    metricsRecorder,
    ...overrides
  };
  const driver = new CoworkerdPluginRuntimeDriver(deps);
  const issueToken = vi.fn(() => 'scoped-token');
  const options: PluginRuntimeInvokeOptions = { invocationId: 'invoke-1', internalInvoke: { gatewayUrl, issueToken } };
  const invoke = (stream = false, opts = options) => driver.invoke({ uniqueId: id, eventName: 'run', payload: { input: {}, secrets: { apiKey: 'business-secret' }, systemVar: { invokeToken: 'upstream-private' } }, returnStream: stream, options: opts });
  return { driver, deps, managementFetch, ingressFetch, calls, build, resolveWorkerCode, configRepo, issueToken, options, invoke, metricsRecorder };
}

describe('CoworkerdPluginRuntimeDriver', () => {
  it('publishes an activating trial-load archive, applies limits and waits for per-tenant deployment confirmation', async () => {
    const f = fixture();
    expect((await f.driver.register(id))[1]).toBeNull();
    expect(f.build).toHaveBeenCalledWith(expect.objectContaining({
      code: 'compiled-worker-code',
      tenantId: 'system',
      limits: defaults.limits,
      activate: true
    }));
    const buildOptions = f.build.mock.calls[0][0];
    expect(buildOptions.workerId).toMatch(/^fg-[a-f0-9]{48}$/);
    expect(f.calls.map((c) => [c.method, c.path])).toEqual([
      ['GET', '/v1/tenants/system'],
      ['PUT', `/v1/tenants/system/workers/${buildOptions.workerId}/versions/${buildOptions.versionId}`],
      ['GET', '/v1/tenants/system/deployment']
    ]);
    expect(f.calls[2].search).toBe(`?writer=${WRITER_ID}&sequence=1`);
    expect(String(f.managementFetch.mock.calls[1][0])).toContain('?activate=true');
    expect(f.ingressFetch).not.toHaveBeenCalled();
    expect(f.issueToken).not.toHaveBeenCalled();
  });

  it('coalesces concurrent registrations and does not repackage an already registered deployment', async () => {
    const f = fixture();
    await Promise.all([f.driver.register(id), f.driver.register(id)]);
    await f.driver.register(id);
    expect(f.build).toHaveBeenCalledTimes(1);
  });

  it('uses distinct physical Workers for versions, etags and plugin IDs with deterministic restart addresses', async () => {
    const f = fixture();
    for (const uniqueId of [id, { ...id, version: '2.0.0' }, { ...id, etag: 'etag-2' }, { ...id, pluginId: 'another' }]) await f.driver.register(uniqueId);
    expect(new Set(f.build.mock.calls.map(([options]) => options.workerId)).size).toBe(4);
    const restarted = fixture();
    await restarted.driver.register(id);
    expect(restarted.build.mock.calls[0][0].workerId).toBe(f.build.mock.calls[0][0].workerId);
  });

  it('issues context immediately before ingress and never exposes host callbacks or upstream credentials', async () => {
    const f = fixture();
    expect(await f.invoke()).toEqual([{ ok: true }, null]);
    expect(f.issueToken).toHaveBeenCalledWith('system');
    const [url, init] = f.ingressFetch.mock.calls[0];
    expect(String(url)).toContain(`/system/${f.build.mock.calls[0][0].workerId}/run`);
    const headers = new Headers(init?.headers);
    expect(headers.get('x-fastgpt-plugin-id')).toBe('Get_Time');
    expect(headers.get('x-fastgpt-invocation-id')).toBe('invoke-1');
    expect(headers.get('x-fastgpt-invoke-token')).toBe('scoped-token');
    expect(headers.get('Authorization')).toBeNull();
    expect(String(init?.body)).not.toMatch(/upstream-private|management-only|issueToken/);
    expect(JSON.parse(String(init?.body)).payload.secrets.apiKey).toBe('business-secret');
  });

  it('preserves streaming output and releases transport accounting', async () => {
    const f = fixture();
    const [stream, error] = await f.invoke(true);
    expect(error).toBeNull();
    const chunks: unknown[] = [];
    await (stream as StreamData<unknown>).consume((chunk) => { chunks.push(chunk); });
    expect(chunks).toEqual([{ ok: true }]);
    expect((await f.driver.status(id))[0]?.inFlight).toBe(0);
  });

  it.each([undefined, { invocationId: 'i' }, { invocationId: 'i', internalInvoke: { gatewayUrl: 'https://wrong.invalid', issueToken: () => 'token' } }])('rejects missing/mismatched reverse invocation context', async (options) => {
    const f = fixture();
    const result = await f.driver.invoke({ uniqueId: id, eventName: 'run', payload: {}, returnStream: false, options });
    expect(result[1]).not.toBeNull();
    expect(f.ingressFetch).not.toHaveBeenCalled();
  });

  it('records metrics for started, completed and failed invocations', async () => {
    const f = fixture();
    await f.invoke(false);
    expect(f.metricsRecorder.recordInvocationStarted).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'Get_Time',
      runtimeMode: 'coworkerd'
    }));
    expect(f.metricsRecorder.recordInvocationCompleted).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'Get_Time',
      runtimeMode: 'coworkerd',
      durationMs: expect.any(Number)
    }));

    // Ingress error records failed metrics
    f.ingressFetch.mockResolvedValueOnce(
      Response.json({ code: 'CPU_LIMIT_EXCEEDED', reason: 'cpu limit' }, { status: 503 })
    );
    const [, err] = await f.invoke(false);
    expect(err?.code).toBe(ErrorCode.pluginInvokeCpuLimitExceeded);
    expect(f.metricsRecorder.recordInvocationFailed).toHaveBeenCalledWith(expect.objectContaining({
      pluginId: 'Get_Time',
      runtimeMode: 'coworkerd',
      failureKind: 'cpu_limit_exceeded'
    }));
  });

  it('circuit breaker trips on transport failures and fails fast with pluginRuntimeClusterUnavailable', async () => {
    const f = fixture({
      circuitBreakerOptions: { failureThreshold: 2, resetTimeoutMs: 500 }
    });

    f.ingressFetch.mockRejectedValue(new TypeError('fetch failed'));

    // First failure
    await f.invoke();
    expect((await f.driver.status(id))[0]?.circuitBreaker?.state).toBe('closed');

    // Second failure reaches threshold -> breaker trips to open
    await f.invoke();
    expect((await f.driver.status(id))[0]?.circuitBreaker?.state).toBe('open');

    // Third call fails fast without calling ingressFetch
    f.ingressFetch.mockClear();
    const [, fastFailErr] = await f.invoke();
    expect(fastFailErr?.code).toBe(ErrorCode.pluginRuntimeClusterUnavailable);
    expect(f.ingressFetch).not.toHaveBeenCalled();
    expect(f.metricsRecorder.recordInvocationFailed).toHaveBeenCalledWith(expect.objectContaining({
      failureKind: 'circuit_breaker_open'
    }));
  });

  it('allows moderation check eventName through ingress', async () => {
    const f = fixture();
    const [result, err] = await f.driver.invoke({
      uniqueId: id,
      eventName: 'check',
      payload: { input: { content: 'hello' }, systemVar: { invokeToken: 'upstream-private' } },
      returnStream: false,
      options: f.options
    });
    expect(err).toBeNull();
    expect(result).toBeDefined();
    expect(String(f.ingressFetch.mock.calls[0]?.[0])).toMatch(/\/check$/);
  });

  it('rejects unsupported events before publishing', async () => {
    const f = fixture();
    expect((await f.driver.invoke({ uniqueId: id, eventName: 'unknown', payload: {}, returnStream: false }))[1]).not.toBeNull();
    expect(f.build).not.toHaveBeenCalled();
  });

  it('does not publish when the persisted artifact cannot be read or packaged', async () => {
    const f = fixture();
    f.resolveWorkerCode.mockResolvedValueOnce(failureResult(new Error('artifact missing')));
    expect((await f.driver.register(id))[1]).not.toBeNull();
    expect(f.managementFetch).not.toHaveBeenCalled();
    f.build.mockRejectedValueOnce(new Error('archive failed'));
    expect((await f.driver.register(id))[1]).not.toBeNull();
    expect(f.managementFetch).not.toHaveBeenCalled();
  });

  it('surfaces LOAD_FAILED and never marks the failed deployment registered', async () => {
    const f = fixture();
    f.managementFetch.mockImplementation(async (url) => String(url).includes('/versions/')
      ? Response.json({ code: 'LOAD_FAILED', reason: 'trial failed' }, { status: 422 })
      : Response.json({ tenant: { name: 'system', defaultLimits: defaults.limits } }));
    expect((await f.driver.register(id))[1]?.code).toBe(ErrorCode.pluginRuntimeTrialLoadFailed);
    expect((await f.driver.status(id))[0]?.registered).toBe(false);
    expect(f.ingressFetch).not.toHaveBeenCalled();
  });

  it('waits until per-tenant deployment reports complete with confirmed > 0 and preserves format-2 sequence digits', async () => {
    let reads = 0;
    const largeSequence = '9999999999';
    const f = fixture();
    const fallback = f.managementFetch.getMockImplementation()!;
    f.managementFetch.mockImplementation(async (url, init) => {
      const parsed = new URL(String(url));
      if (parsed.pathname.includes('/versions/') && init?.method === 'PUT') {
        return Response.json({
          activated: true,
          revision: '10',
          change: { writer: WRITER_ID, sequence: largeSequence }
        });
      }
      if (parsed.pathname === '/v1/tenants/system/deployment') {
        expect(parsed.searchParams.get('writer')).toBe(WRITER_ID);
        expect(parsed.searchParams.get('sequence')).toBe(largeSequence);
        reads++;
        if (reads === 1) {
          // Unknown membership (both counts zero) must not be treated as complete
          return Response.json({ confirmed: 0, unconfirmed: 0, complete: false, confirmedNodes: [], unconfirmedNodes: [] });
        }
        if (reads === 2) {
          return Response.json({ confirmed: 1, unconfirmed: 1, complete: false, confirmedNodes: ['n1'], unconfirmedNodes: ['n2'] });
        }
        return Response.json({ confirmed: 2, unconfirmed: 0, complete: true, confirmedNodes: ['n1', 'n2'], unconfirmedNodes: [] });
      }
      return fallback(url, init);
    });
    expect((await f.driver.register(id))[1]).toBeNull();
    expect(reads).toBe(3);
    expect(f.ingressFetch).not.toHaveBeenCalled();
  });

  it('reports propagation timeout with unconfirmed nodes without marking the deployment ready or deleting possibly active code', async () => {
    const f = fixture();
    const fallback = f.managementFetch.getMockImplementation()!;
    f.managementFetch.mockImplementation(async (url, init) =>
      new URL(String(url)).pathname === '/v1/tenants/system/deployment'
        ? Response.json({ confirmed: 0, unconfirmed: 1, complete: false, confirmedNodes: [], unconfirmedNodes: ['node-1'] })
        : fallback(url, init)
    );
    const [, error] = await f.driver.register(id);
    const causeMsg = (error?.error.cause as Error)?.message ?? '';
    expect(causeMsg).toContain('Coworkerd routing propagation timed out');
    expect(causeMsg).toContain('unconfirmedNodes=node-1');
    // The API server can report the new desired state before all nodes apply it;
    // register returned a propagation timeout, so callers must not treat it as ready.
    expect((await f.driver.status(id))[0]?.registered).toBe(true);
    expect(f.calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('persists only validated configuration and applies new limits before the next invocation', async () => {
    const f = fixture();
    await f.driver.register(id);
    const updated = { ...defaults, limits: { cpuMs: 500, memoryMiB: 256 } };
    expect((await f.driver.updateConfig(id.pluginId, updated))[1]).toBeNull();
    expect(await f.driver.getConfig(id.pluginId)).toEqual([updated, null]);
    await f.invoke();
    expect(f.build).toHaveBeenCalledTimes(1);
    expect(f.calls.filter((c) => c.method === 'PATCH').map((c) => JSON.parse(String(c.body)))).toEqual([{ limits: updated.limits }]);
    expect((await f.driver.updateConfig(id.pluginId, { ...updated, tenantId: 'another' }))[1]).not.toBeNull();
    expect((await f.driver.updateConfig(id.pluginId, { ...updated, token: 'secret' } as never))[1]).not.toBeNull();
    await f.driver.resetConfig(id.pluginId);
    expect(f.configRepo.resetPluginRuntimeConfig).toHaveBeenCalledWith(id.pluginId);
    expect(await f.driver.getConfig(id.pluginId)).toEqual([defaults, null]);
  });

  it('reconstructs registration status after a host restart and distinguishes a removed Worker', async () => {
    const f = fixture();
    const status = await f.driver.status(id);
    expect(status[0]).toMatchObject({ registered: true, deployment: { tenantId: 'system', workerId: expect.stringMatching(/^fg-/), versionId: expect.stringMatching(/^v-/) }, remote: { valid: true } });
    const absent = fixture();
    absent.managementFetch.mockImplementation(async (url) => String(url).includes('/workers/')
      ? Response.json({ code: 'WORKER_NOT_FOUND', reason: 'no deployed Worker' }, { status: 404 })
      : Response.json({ tenant: { id: 'system', name: 'system', status: 'active' } }));
    expect((await absent.driver.status(id))[0]).toEqual({ registered: false, inFlight: 0 });
  });

  it('unregisters a stable address after a host restart, preserving other versions and tenant data', async () => {
    const f = fixture();
    await f.driver.unregister(id);
    const deleteCalls = f.calls.filter((c) => c.method === 'DELETE');
    expect(deleteCalls).toHaveLength(3);
    expect(deleteCalls[0]?.path).toMatch(/\/workers\/fg-[^/]+$/);
    expect(deleteCalls[1]?.path).toMatch(/\/versions\/v-/);
    expect(deleteCalls[2]?.path).toMatch(/\/workers\/fg-[^/]+$/);
    expect(f.calls.at(-1)).toMatchObject({ method: 'GET', path: '/v1/tenants/system/deployment', search: `?writer=${WRITER_ID}&sequence=3` });
    expect(f.build).not.toHaveBeenCalled();

    // When both worker and version are already 404 (WORKER_NOT_FOUND / VERSION_NOT_FOUND), unregister succeeds without polling /deployment
    const alreadyGone = fixture();
    const fallback = alreadyGone.managementFetch.getMockImplementation()!;
    alreadyGone.managementFetch.mockImplementation(async (url, init) => {
      if (init?.method === 'DELETE') {
        const path = new URL(String(url)).pathname;
        return Response.json(
          { code: path.includes('/versions/') ? 'VERSION_NOT_FOUND' : 'WORKER_NOT_FOUND', reason: 'missing' },
          { status: 404 }
        );
      }
      return fallback(url, init);
    });
    expect((await alreadyGone.driver.unregister(id))[1]).toBeNull();
    expect(alreadyGone.calls.some((c) => c.path.endsWith('/deployment'))).toBe(false);
  });

  it('shuts down without deleting remote deployments and rejects new work', async () => {
    const f = fixture();
    await f.driver.register(id);
    expect((await f.driver.shutdown(0))[1]).toBeNull();
    expect(f.calls.some((c) => c.method === 'DELETE')).toBe(false);
    expect((await f.driver.register(id))[1]).not.toBeNull();
    expect((await f.invoke())[1]).not.toBeNull();
  });

  it('aborts an active HTTP request at the shutdown deadline', async () => {
    const f = fixture();
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    f.ingressFetch.mockImplementation(async (_url, init) => {
      started();
      return new Promise((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    });
    const request = f.invoke();
    await ready;
    await f.driver.shutdown(0);
    expect((await request)[1]).not.toBeNull();
  });

  it('derives a new versionId when compiled worker code changes for the same plugin identity', async () => {
    const first = fixture();
    await first.driver.register(id);
    const firstVersionId = first.build.mock.calls[0][0].versionId;

    const second = fixture();
    second.resolveWorkerCode.mockResolvedValue(successResult('export default { fetch: () => new Response("v2") };'));
    await second.driver.register(id);
    const secondVersionId = second.build.mock.calls[0][0].versionId;

    expect(second.build.mock.calls[0][0].workerId).toBe(first.build.mock.calls[0][0].workerId);
    expect(secondVersionId).not.toBe(firstVersionId);
  });

  it('packages custom Worker limits into the initial activating upload without pre-upload tenant PATCH or post-upload worker PATCH', async () => {
    const customLimits = { cpuMs: 2000, memoryMiB: 256 };
    const f = fixture();
    f.configRepo.getPluginRuntimeConfig.mockResolvedValue(
      successResult({ tenantId: 'system', limits: customLimits })
    );

    expect((await f.driver.register(id))[1]).toBeNull();
    const buildOptions = f.build.mock.calls[0][0];
    expect(buildOptions.limits).toEqual(customLimits);
    expect(f.calls.map((c) => [c.method, c.path])).toEqual([
      ['GET', '/v1/tenants/system'],
      ['PUT', `/v1/tenants/system/workers/${buildOptions.workerId}/versions/${buildOptions.versionId}`],
      ['GET', '/v1/tenants/system/deployment']
    ]);
  });

  it('skips deployment polling when change is null and fails when change receipt is missing', async () => {
    const unchanged = fixture();
    const fallback = unchanged.managementFetch.getMockImplementation()!;
    unchanged.managementFetch.mockImplementation(async (url, init) => {
      if (new URL(String(url)).pathname.includes('/versions/') && init?.method === 'PUT') {
        return Response.json({ activated: true, revision: '4', change: null });
      }
      return fallback(url, init);
    });
    expect((await unchanged.driver.register(id))[1]).toBeNull();
    expect(unchanged.calls.some((c) => c.path.endsWith('/deployment'))).toBe(false);

    const missingReceipt = fixture();
    const fallback2 = missingReceipt.managementFetch.getMockImplementation()!;
    missingReceipt.managementFetch.mockImplementation(async (url, init) => {
      if (new URL(String(url)).pathname.includes('/versions/') && init?.method === 'PUT') {
        return Response.json({ activated: true, revision: '4' });
      }
      return fallback2(url, init);
    });
    const [, missingErr] = await missingReceipt.driver.register(id);
    expect((missingErr?.error.cause as Error)?.message).toContain('deployment change receipt');
  });

  it('retries uploadVersion once on transient 503 TRIAL_UNAVAILABLE and fails if retry also returns TRIAL_UNAVAILABLE', async () => {
    let putAttempts = 0;
    const recovering = fixture();
    const fallback = recovering.managementFetch.getMockImplementation()!;
    recovering.managementFetch.mockImplementation(async (url, init) => {
      if (new URL(String(url)).pathname.includes('/versions/') && init?.method === 'PUT') {
        putAttempts++;
        if (putAttempts === 1) {
          return Response.json({ code: 'TRIAL_UNAVAILABLE', reason: 'catalog recheck crossed trial' }, { status: 503 });
        }
      }
      return fallback(url, init);
    });
    expect((await recovering.driver.register(id))[1]).toBeNull();
    expect(putAttempts).toBe(2);

    let failedPutAttempts = 0;
    const persistent = fixture();
    const fallback2 = persistent.managementFetch.getMockImplementation()!;
    persistent.managementFetch.mockImplementation(async (url, init) => {
      if (new URL(String(url)).pathname.includes('/versions/') && init?.method === 'PUT') {
        failedPutAttempts++;
        return Response.json({ code: 'TRIAL_UNAVAILABLE', reason: 'no node available' }, { status: 503 });
      }
      return fallback2(url, init);
    });
    const [, err] = await persistent.driver.register(id);
    expect(failedPutAttempts).toBe(2);
    expect(err?.code).toBe(ErrorCode.pluginRuntimeClusterUnavailable);
  });

  it('maps setWorkerLimits 503 DEPLOYMENT_OUTCOME_UNKNOWN to cluster unavailable and records breaker failure', async () => {
    const f = fixture({ circuitBreakerOptions: { failureThreshold: 1, resetTimeoutMs: 500 } });
    await f.driver.register(id);
    await f.driver.updateConfig(id.pluginId, { ...defaults, limits: { cpuMs: 500, memoryMiB: 256 } });

    const fallback = f.managementFetch.getMockImplementation()!;
    f.managementFetch.mockImplementation(async (url, init) => {
      if (init?.method === 'PATCH' && new URL(String(url)).pathname.includes('/workers/')) {
        return Response.json({ code: 'DEPLOYMENT_OUTCOME_UNKNOWN', reason: 'store reply lost' }, { status: 503 });
      }
      return fallback(url, init);
    });

    const [, err] = await f.driver.register(id);
    expect(err?.code).toBe(ErrorCode.pluginRuntimeClusterUnavailable);
    expect((await f.driver.status(id))[0]?.circuitBreaker?.state).toBe('open');
  });

  it('maps FastGPT teamIds to deterministic collision-free Coworkerd v0.7 tenantIds', () => {
    expect(resolveCoworkerdTeamTenantId('65f1a2b3c4d5e6f7a8b9c0d1')).toBe('team-65f1a2b3c4d5e6f7a8b9c0d1');
    expect(resolveCoworkerdTeamTenantId('team-a')).toBe('team-team-a');
    expect(resolveCoworkerdTeamTenantId('system')).toBe('team-system');
    expect(resolveCoworkerdTeamTenantId('default')).toBe('team-default');

    const upper = resolveCoworkerdTeamTenantId('Team_A');
    const lower = resolveCoworkerdTeamTenantId('team_a');
    expect(upper).toMatch(/^teamx-[0-9a-f]{32}$/);
    expect(lower).toMatch(/^teamx-[0-9a-f]{32}$/);
    expect(upper).not.toBe(lower);
    expect(resolveCoworkerdTeamTenantId('a'.repeat(59))).toMatch(/^teamx-[0-9a-f]{32}$/);
    expect(resolveCoworkerdTeamTenantId('a'.repeat(58))).toBe(`team-${'a'.repeat(58)}`);
  });

  it('isolates non-system plugin invocations into per-teamId Coworkerd tenants and fails closed when teamId is missing', async () => {
    const f = fixture();
    const issueToken = vi.fn((tenantId: string) => `scoped:${tenantId}`);
    const makeOpts = (extra: Partial<PluginRuntimeInvokeOptions>): PluginRuntimeInvokeOptions => ({
      invocationId: 'inv-tenant',
      internalInvoke: { gatewayUrl, issueToken },
      ...extra
    });

    // 1. Missing or blank teamId on non-system source must fail closed without touching Coworkerd or breaker.
    const [, missingErr] = await f.invoke(false, makeOpts({ source: 'custom-org' }));
    expect(missingErr?.code).toBe(ErrorCode.pluginRuntimeTenantRequired);
    const [, blankErr] = await f.invoke(false, makeOpts({ source: 'custom-org', teamId: '   ' }));
    expect(blankErr?.code).toBe(ErrorCode.pluginRuntimeTenantRequired);
    expect(f.managementFetch).not.toHaveBeenCalled();
    expect(f.ingressFetch).not.toHaveBeenCalled();

    // 2. system source shares base tenant ('system').
    expect((await f.invoke(false, makeOpts({ source: 'system', teamId: 'team-ignored' })))[1]).toBeNull();
    expect(issueToken).toHaveBeenLastCalledWith('system');
    expect(String(f.ingressFetch.mock.calls[0][0])).toContain('/system/');

    // 3. Distinct teamIds under non-system source get separate Coworkerd tenants and physical workers.
    expect((await f.invoke(false, makeOpts({ source: 'custom-org', teamId: 'team-a' })))[1]).toBeNull();
    expect(issueToken).toHaveBeenLastCalledWith('team-team-a');
    expect(String(f.ingressFetch.mock.calls[1][0])).toContain('/team-team-a/');

    expect((await f.invoke(false, makeOpts({ source: 'custom-org', teamId: 'team-b' })))[1]).toBeNull();
    expect(issueToken).toHaveBeenLastCalledWith('team-team-b');
    expect(String(f.ingressFetch.mock.calls[2][0])).toContain('/team-team-b/');

    const upperTenant = resolveCoworkerdTeamTenantId('Team_C');
    expect((await f.invoke(false, makeOpts({ source: 'custom-org', teamId: 'Team_C' })))[1]).toBeNull();
    expect(issueToken).toHaveBeenLastCalledWith(upperTenant);
    expect(String(f.ingressFetch.mock.calls[3][0])).toContain(`/${upperTenant}/`);

    // 4. status() reports base deployment plus isolated tenantDeployments.
    const [status] = await f.driver.status(id);
    expect(status?.registered).toBe(true);
    expect(status?.tenantDeployments?.map((d) => d.tenantId).sort()).toEqual(
      ['team-team-a', 'team-team-b', upperTenant].sort()
    );

    // 5. unregister() removes base deployment and every lazily-created tenant deployment.
    f.calls.length = 0;
    expect((await f.driver.unregister(id))[1]).toBeNull();
    const deletedTenants = new Set(
      f.calls
        .filter((c) => c.method === 'DELETE' && !c.path.includes('/versions/'))
        .map((c) => c.path.split('/')[3])
    );
    expect([...deletedTenants].sort()).toEqual(['system', 'team-team-a', 'team-team-b', upperTenant].sort());
  });

  it('invokes successfully when issueToken is omitted (missing or empty invokeToken) without sending invoke token header', async () => {
    const f = fixture();
    const [result, err] = await f.driver.invoke({
      uniqueId: id,
      eventName: 'run',
      payload: { input: {}, systemVar: {} },
      returnStream: false,
      options: { invocationId: 'inv-no-token', internalInvoke: { gatewayUrl } }
    });
    expect(err).toBeNull();
    expect(result).toEqual({ ok: true });
    const headers = new Headers(f.ingressFetch.mock.calls[0][1]?.headers);
    expect(headers.get('x-fastgpt-invoke-token')).toBeNull();
    expect(headers.get('x-fastgpt-invocation-id')).toBe('inv-no-token');
  });

  it('returns pluginRuntimeConfigInvalid for invalid config schema or tenant migration attempts', async () => {
    const f = fixture();
    const [, invalidErr] = await f.driver.updateConfig(id.pluginId, {
      minPods: 0,
      maxPods: 2,
      podTimeout: 1000,
      maxConcurrentRequestsPerPod: 1
    } as never);
    expect(invalidErr?.code).toBe(ErrorCode.pluginRuntimeConfigInvalid);

    const [, tenantChangeErr] = await f.driver.updateConfig(id.pluginId, {
      ...defaults,
      tenantId: 'other-tenant'
    });
    expect(tenantChangeErr?.code).toBe(ErrorCode.pluginRuntimeConfigInvalid);

    f.configRepo.getPluginRuntimeConfig.mockResolvedValueOnce(
      successResult({ tenantId: 'other-tenant', limits: defaults.limits })
    );
    const [, resetTenantErr] = await f.driver.resetConfig(id.pluginId);
    expect(resetTenantErr?.code).toBe(ErrorCode.pluginRuntimeConfigInvalid);
  });

  it('returns structured healthy:false from globalStatus() when control plane is unreachable', async () => {
    const f = fixture();
    f.managementFetch.mockRejectedValueOnce(new TypeError('fetch failed'));
    const [status, err] = await f.driver.globalStatus();
    expect(err).toBeNull();
    expect(status).toMatchObject({
      healthy: false,
      reachableNodes: 0,
      totalNodes: 0,
      circuitBreaker: expect.objectContaining({
        state: expect.any(String),
        failureCount: expect.any(Number),
        isAvailable: expect.any(Boolean)
      })
    });
  });

  it('cleans up only the deleted non-system source tenant on partial unregister and preserves system worker', async () => {
    const storeRecords = new Map<string, Set<string>>();
    const storeKey = (u: typeof id) => `${u.pluginId}:${u.version}:${u.etag}`;
    const deploymentStore = {
      record: vi.fn(async (u: typeof id, source: string, tenantId: string) => {
        const set = storeRecords.get(storeKey(u)) ?? new Set<string>();
        set.add(`${source}\0${tenantId}`);
        storeRecords.set(storeKey(u), set);
      }),
      list: vi.fn(async (u: typeof id) =>
        [...(storeRecords.get(storeKey(u)) ?? [])].map((entry) => {
          const [source, tenantId] = entry.split('\0');
          return { source, tenantId };
        })
      ),
      removeSource: vi.fn(async (u: typeof id, source: string) => {
        const set = storeRecords.get(storeKey(u));
        if (!set) return;
        for (const item of [...set]) {
          if (item.startsWith(`${source}\0`)) set.delete(item);
        }
      }),
      clear: vi.fn(async (u: typeof id) => {
        storeRecords.delete(storeKey(u));
      })
    };

    const f = fixture({ deploymentStore });
    const issueToken = vi.fn((tenantId: string) => `scoped:${tenantId}`);
    const makeOpts = (extra: Partial<PluginRuntimeInvokeOptions>): PluginRuntimeInvokeOptions => ({
      invocationId: 'inv-partial',
      internalInvoke: { gatewayUrl, issueToken },
      ...extra
    });

    await f.invoke(false, makeOpts({ source: 'system' }));
    await f.invoke(false, makeOpts({ source: 'team:alpha', teamId: 'alpha' }));
    await f.invoke(false, makeOpts({ source: 'team:beta', teamId: 'beta' }));

    f.calls.length = 0;
    const [, unregErr] = await f.driver.unregister(id, {
      source: 'team:alpha',
      fullyDisabled: false
    });
    expect(unregErr).toBeNull();
    const deletedTenants = new Set(
      f.calls
        .filter((c) => c.method === 'DELETE' && !c.path.includes('/versions/'))
        .map((c) => c.path.split('/')[3])
    );
    expect([...deletedTenants]).toEqual(['team-alpha']);
    expect(deploymentStore.removeSource).toHaveBeenCalledWith(id, 'team:alpha');

    // Simulate restart: new driver instance with empty memory cache removes team:beta using persisted store + getWorker version discovery
    const restarted = fixture({ deploymentStore });
    const fallback = restarted.managementFetch.getMockImplementation()!;
    restarted.managementFetch.mockImplementation(async (url, init) => {
      const parsed = new URL(String(url));
      if (init?.method === 'GET' && parsed.pathname.includes('/workers/')) {
        return Response.json({
          workerId: `${parsed.pathname.split('/')[3]}/${parsed.pathname.split('/').at(-1)}`,
          activeVersion: 'v-discovered-1',
          valid: true,
          versions: [{ versionId: 'v-discovered-1', contentHash: 'h1' }, { versionId: 'v-discovered-old', contentHash: 'h2' }]
        });
      }
      return fallback(url, init);
    });

    const [, betaErr] = await restarted.driver.unregister(id, {
      source: 'team:beta',
      fullyDisabled: false
    });
    expect(betaErr).toBeNull();
    expect(restarted.calls.filter((c) => c.method === 'DELETE' && c.path.includes('/versions/')).map((c) => c.path.split('/').at(-1)).sort()).toEqual([
      'v-discovered-1',
      'v-discovered-old'
    ]);
    expect(restarted.calls.filter((c) => c.method === 'DELETE' && !c.path.includes('/versions/')).map((c) => c.path.split('/')[3])).toEqual(['team-beta', 'team-beta']);

    // Full delete clears remaining system worker and store
    restarted.calls.length = 0;
    const [, fullErr] = await restarted.driver.unregister(id, { fullyDisabled: true });
    expect(fullErr).toBeNull();
    expect(restarted.calls.filter((c) => c.method === 'DELETE' && !c.path.includes('/versions/')).map((c) => c.path.split('/')[3])).toEqual(['system', 'system']);
    expect(deploymentStore.clear).toHaveBeenCalledWith(id);
  });

  it('limits concurrent half_open recovery probes in invoke()', async () => {
    const f = fixture({ circuitBreakerOptions: { failureThreshold: 1, resetTimeoutMs: 20, halfOpenMaxCalls: 1 } });
    await f.driver.register(id);
    f.ingressFetch.mockRejectedValueOnce(new TypeError('fetch failed'));
    const [, firstErr] = await f.invoke();
    expect(firstErr).not.toBeNull();

    await new Promise((r) => setTimeout(r, 30));

    let resolveProbe!: (res: Response) => void;
    f.ingressFetch.mockImplementationOnce(
      () => new Promise<Response>((resolve) => { resolveProbe = resolve; })
    );
    const probePromise = f.invoke();
    // Wait until the first probe enters ingressFetch
    await new Promise((r) => setTimeout(r, 10));

    const [, blockedErr] = await f.invoke();
    expect(blockedErr?.code).toBe(ErrorCode.pluginRuntimeClusterUnavailable);

    resolveProbe(Response.json({ ok: true }));
    const [probeRes, probeErr] = await probePromise;
    expect(probeErr).toBeNull();
    expect(probeRes).toEqual({ ok: true });
  });

  it('releases the half_open lease when registerForTenant fails locally before reaching Coworkerd, and ignores missing reverseContext', async () => {
    const f = fixture({ circuitBreakerOptions: { failureThreshold: 1, resetTimeoutMs: 20, halfOpenMaxCalls: 1 } });
    // Register once and trip breaker on a transport error
    await f.driver.register(id);
    f.ingressFetch.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect((await f.invoke())[1]).not.toBeNull();

    await new Promise((r) => setTimeout(r, 30));

    // Missing/mismatched reverseContext must NOT close half_open or consume the probe lease
    const [, badCtxErr] = await f.driver.invoke({
      uniqueId: id,
      eventName: 'run',
      payload: {},
      returnStream: false
    });
    expect(badCtxErr).not.toBeNull();

    // Force a brand-new unregistered plugin whose resolveWorkerCode fails before any network call
    const otherId = { pluginId: 'other-plugin', version: '1.0.0', etag: 'e2' };
    f.resolveWorkerCode.mockResolvedValueOnce(failureResult(new Error('artifact missing')));
    const [, regFailErr] = await f.driver.invoke({
      uniqueId: otherId,
      eventName: 'run',
      payload: {},
      returnStream: false,
      options: f.options
    });
    expect(regFailErr).not.toBeNull();

    // The lease must have been released so the next invoke can probe and close the breaker
    const [okRes, okErr] = await f.invoke();
    expect(okErr).toBeNull();
    expect(okRes).toEqual({ ok: true });
  });
});
