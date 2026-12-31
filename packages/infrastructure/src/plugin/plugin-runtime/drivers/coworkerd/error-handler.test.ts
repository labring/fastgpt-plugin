import { describe, expect, it } from 'vitest';

import { ErrorCode } from '@infrastructure/errors/error.registry';

import {
  isClusterTransportFailure,
  mapCoworkerdApiError,
  mapCoworkerdHttpError,
  mapErrorToFailureKind
} from './error-handler';

describe('Coworkerd error handler', () => {
  it('maps HTTP 503 with CPU limit code to pluginInvokeCpuLimitExceeded', async () => {
    const response = new Response(JSON.stringify({ code: 'CPU_LIMIT_EXCEEDED', reason: 'exceeded 200ms CPU' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' }
    });
    const error = await mapCoworkerdHttpError(response);
    expect(error.code).toBe(ErrorCode.pluginInvokeCpuLimitExceeded);
    expect(error.httpStatus).toBe(504);
    expect(error.telemetryKind).toBe('cpu_limit_exceeded');
    expect(mapErrorToFailureKind(error)).toBe('cpu_limit_exceeded');
    expect(isClusterTransportFailure(error, 503)).toBe(false);
  });

  it('maps HTTP 503 with memory limit code to pluginInvokeMemoryLimitExceeded', async () => {
    const response = new Response(JSON.stringify({ code: 'MEMORY_LIMIT_EXCEEDED', reason: 'exceeded 128MB memory' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' }
    });
    const error = await mapCoworkerdHttpError(response);
    expect(error.code).toBe(ErrorCode.pluginInvokeMemoryLimitExceeded);
    expect(error.httpStatus).toBe(503);
    expect(error.telemetryKind).toBe('memory_limit_exceeded');
    expect(mapErrorToFailureKind(error)).toBe('memory_limit_exceeded');
    expect(isClusterTransportFailure(error, 503)).toBe(false);
  });

  it('maps generic HTTP 503 without quota code to cluster unavailable and treats as transport failure', async () => {
    const response = new Response('Service Unavailable (node restarting)', {
      status: 503
    });
    const error = await mapCoworkerdHttpError(response);
    expect(error.code).toBe(ErrorCode.pluginRuntimeClusterUnavailable);
    expect(error.httpStatus).toBe(503);
    expect(isClusterTransportFailure(error, 503)).toBe(true);
    expect(mapErrorToFailureKind(error)).toBe('cluster_unavailable');
  });

  it('maps HTTP 422 LOAD_FAILED to pluginRuntimeTrialLoadFailed', async () => {
    const response = new Response(JSON.stringify({ code: 'LOAD_FAILED', reason: 'Uncaught SyntaxError' }), {
      status: 422,
      headers: { 'Content-Type': 'application/json' }
    });
    const error = await mapCoworkerdHttpError(response);
    expect(error.code).toBe(ErrorCode.pluginRuntimeTrialLoadFailed);
    expect(error.httpStatus).toBe(422);
    expect(mapErrorToFailureKind(error)).toBe('trial_load_failed');
    expect(isClusterTransportFailure(error, 422)).toBe(false);
  });

  it('maps HTTP 404 ROUTE_NOT_FOUND to pluginRuntimePluginNotFound', async () => {
    const response = new Response(JSON.stringify({ code: 'ROUTE_NOT_FOUND', reason: 'Worker not routed' }), {
      status: 404
    });
    const error = await mapCoworkerdHttpError(response);
    expect(error.code).toBe(ErrorCode.pluginRuntimePluginNotFound);
    expect(isClusterTransportFailure(error, 404)).toBe(false);
  });

  it('maps HTTP 405 METHOD_NOT_ALLOWED to pluginRuntimeEventNotSupported', async () => {
    const response = new Response(JSON.stringify({ code: 'METHOD_NOT_ALLOWED' }), {
      status: 405
    });
    const error = await mapCoworkerdHttpError(response);
    expect(error.code).toBe(ErrorCode.pluginRuntimeEventNotSupported);
    expect(isClusterTransportFailure(error, 405)).toBe(false);
  });

  it('maps HTTP 404 EVENT_NOT_SUPPORTED to pluginRuntimeEventNotSupported instead of pluginNotFound', async () => {
    const response = new Response(JSON.stringify({ code: 'EVENT_NOT_SUPPORTED', reason: 'Unsupported event' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' }
    });
    const error = await mapCoworkerdHttpError(response);
    expect(error.code).toBe(ErrorCode.pluginRuntimeEventNotSupported);
    expect(isClusterTransportFailure(error, 404)).toBe(false);
  });

  it('does not treat plain Errors containing unreachable or draining as cluster transport failures', () => {
    expect(isClusterTransportFailure(new Error('downstream target is unreachable'))).toBe(false);
    expect(isClusterTransportFailure(new Error('upstream queue is draining'))).toBe(false);
  });

  it('maps HTTP 500 EXECUTION_FAILED to pluginInvokeFailed and does not trip circuit breaker', async () => {
    const response = new Response(JSON.stringify({ code: 'EXECUTION_FAILED', reason: 'Plugin handler threw an exception' }), {
      status: 500
    });
    const error = await mapCoworkerdHttpError(response);
    expect(error.code).toBe(ErrorCode.pluginInvokeFailed);
    expect(isClusterTransportFailure(error, 500)).toBe(false);
  });

  it('maps HTTP 502 / 504 to cluster unavailable and treats as transport failure', async () => {
    for (const status of [502, 504]) {
      const response = new Response('Gateway error', { status });
      const error = await mapCoworkerdHttpError(response);
      expect(error.code).toBe(ErrorCode.pluginRuntimeClusterUnavailable);
      expect(isClusterTransportFailure(error, status)).toBe(true);
    }
  });

  it('maps network errors to cluster unavailable and identifies them as transport failures', () => {
    const networkErr = new TypeError('fetch failed');
    const apiErr = { code: 'NETWORK_ERROR', message: 'connect ECONNREFUSED 127.0.0.1:18090', error: new Error('connect ECONNREFUSED') };
    expect(isClusterTransportFailure(networkErr)).toBe(true);
    expect(isClusterTransportFailure(apiErr)).toBe(true);
    const mapped = mapCoworkerdApiError(apiErr);
    expect(mapped.code).toBe(ErrorCode.pluginRuntimeClusterUnavailable);
  });

  it('maps API LOAD_FAILED errors to trial_load_failed', () => {
    const apiErr = { code: 'LOAD_FAILED', message: 'trial load failed', data: { status: 422 } };
    const mapped = mapCoworkerdApiError(apiErr);
    expect(mapped.code).toBe(ErrorCode.pluginRuntimeTrialLoadFailed);
    expect(mapErrorToFailureKind(mapped)).toBe('trial_load_failed');
  });

  it('treats node capacity, catalog admission, and unknown outcome 503s as cluster unavailable rather than quota violations', async () => {
    for (const payload of [
      { code: 'PROCESS_MEMORY_PRESSURE', reason: 'process memory pressure' },
      { code: 'NODE_CPU_SATURATED', reason: 'node cpu saturated' },
      { code: 'DEPLOYMENT_OUTCOME_UNKNOWN', reason: 'manifest outcome unknown' },
      { code: 'MISS_LIMIT', reason: 'cold tenant lookup rate limit reached' },
      { code: 'CACHE_FULL', reason: 'node catalog cache is full' },
      { code: 'DELETION_INCOMPLETE', reason: 'tenant deletion paused by storage' },
      { code: 'RESULT_UNCERTAIN', reason: 'downstream outcome uncertain' },
      { code: 'DO_SHARD_WAITING', reason: 'durable object shard waiting' }
    ]) {
      const response = new Response(JSON.stringify(payload), {
        status: 503,
        headers: { 'Content-Type': 'application/json' }
      });
      const error = await mapCoworkerdHttpError(response);
      expect(error.code).toBe(ErrorCode.pluginRuntimeClusterUnavailable);
      expect(isClusterTransportFailure(error, 503)).toBe(true);
      expect(isClusterTransportFailure(payload, 503)).toBe(true);
      expect(mapErrorToFailureKind(error)).toBe('cluster_unavailable');
    }
  });

  it('maps v0.7.0 resource not-found codes to pluginRuntimePluginNotFound', async () => {
    for (const code of ['TENANT_NOT_FOUND', 'WORKER_NOT_FOUND', 'VERSION_NOT_FOUND']) {
      const httpErr = await mapCoworkerdHttpError(
        new Response(JSON.stringify({ code, reason: 'missing' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' }
        })
      );
      expect(httpErr.code).toBe(ErrorCode.pluginRuntimePluginNotFound);
      expect(isClusterTransportFailure(httpErr, 404)).toBe(false);

      const apiErr = mapCoworkerdApiError({ code, message: 'missing', data: { status: 404, code } });
      expect(apiErr.code).toBe(ErrorCode.pluginRuntimePluginNotFound);
    }
  });

  it('does not misclassify 422 QUOTA_EXCEEDED / DEPLOYMENT_REFUSED or 413 PACKAGE_TOO_LARGE / MANIFEST_TOO_LARGE as trial_load_failed or cluster unavailable', async () => {
    for (const [status, code] of [
      [422, 'QUOTA_EXCEEDED'],
      [422, 'DEPLOYMENT_REFUSED'],
      [413, 'PACKAGE_TOO_LARGE'],
      [413, 'MANIFEST_TOO_LARGE']
    ] as const) {
      const response = new Response(JSON.stringify({ code, reason: `${code} limit exceeded` }), {
        status,
        headers: { 'Content-Type': 'application/json' }
      });
      const httpErr = await mapCoworkerdHttpError(response);
      expect(httpErr.code).toBe(ErrorCode.pluginInvokeFailed);
      expect(isClusterTransportFailure(httpErr, status)).toBe(false);

      const apiErr = mapCoworkerdApiError({
        code,
        message: `${code} limit exceeded`,
        data: { status }
      });
      expect(apiErr.code).toBe(ErrorCode.operationFailed);
      expect(isClusterTransportFailure(apiErr, status)).toBe(false);
    }
  });

  it('treats LOAD_FAILED with category package-unavailable as transient cluster unavailable rather than trial_load_failed', async () => {
    const response = new Response(
      JSON.stringify({ code: 'LOAD_FAILED', category: 'package-unavailable', reason: 'object store timeout' }),
      { status: 503, headers: { 'Content-Type': 'application/json' } }
    );
    const httpErr = await mapCoworkerdHttpError(response);
    expect(httpErr.code).toBe(ErrorCode.pluginRuntimeClusterUnavailable);
    expect(isClusterTransportFailure(httpErr, 503)).toBe(true);
    expect(mapErrorToFailureKind(httpErr)).toBe('cluster_unavailable');

    const apiErr = mapCoworkerdApiError({
      code: 'LOAD_FAILED',
      message: 'object store timeout',
      data: { status: 503, category: 'package-unavailable' }
    });
    expect(apiErr.code).toBe(ErrorCode.pluginRuntimeClusterUnavailable);
    expect(isClusterTransportFailure(apiErr, 503)).toBe(true);

    const evalResponse = new Response(
      JSON.stringify({ code: 'LOAD_FAILED', category: 'evaluation', reason: 'ReferenceError' }),
      { status: 503, headers: { 'Content-Type': 'application/json' } }
    );
    const evalErr = await mapCoworkerdHttpError(evalResponse);
    expect(evalErr.code).toBe(ErrorCode.pluginRuntimeTrialLoadFailed);
    expect(isClusterTransportFailure(evalErr, 503)).toBe(false);
  });

  it('maps control-plane 503 transient codes like DEPLOYMENT_OUTCOME_UNKNOWN and STORAGE_UNAVAILABLE to cluster unavailable', () => {
    for (const code of ['DEPLOYMENT_OUTCOME_UNKNOWN', 'STORAGE_UNAVAILABLE', 'TRIAL_UNAVAILABLE']) {
      const raw = { code, message: `${code} failure`, data: { status: 503, code } };
      const mapped = mapCoworkerdApiError(raw);
      expect(mapped.code).toBe(ErrorCode.pluginRuntimeClusterUnavailable);
      expect(isClusterTransportFailure(raw)).toBe(true);
      expect(isClusterTransportFailure(mapped, 503)).toBe(true);
    }
  });
});
