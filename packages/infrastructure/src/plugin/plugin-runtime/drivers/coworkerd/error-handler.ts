import { createError, RegisteredError } from '@domain/value-objects/error.vo';
import { ErrorCode } from '@infrastructure/errors/error.registry';
import type { RuntimeFailureKind } from '@infrastructure/metrics';

export type CoworkerdErrorPayload = {
  status?: number;
  code?: string;
  reason?: string;
  category?: string;
  [key: string]: unknown;
};

const COWORKERD_NOT_FOUND_ERROR_CODES: Record<string, true> = {
  NOT_FOUND: true,
  TENANT_NOT_FOUND: true,
  WORKER_NOT_FOUND: true,
  VERSION_NOT_FOUND: true,
  SECRET_NOT_FOUND: true,
  NODE_NOT_FOUND: true,
  ROUTE_NOT_FOUND: true
};

const TRANSIENT_CLUSTER_ERROR_CODES: Record<string, true> = {
  DEPLOYMENT_OUTCOME_UNKNOWN: true,
  STORAGE_UNAVAILABLE: true,
  TRIAL_UNAVAILABLE: true,
  PROCESS_MEMORY_PRESSURE: true,
  NODE_CPU_SATURATED: true,
  OVERLOADED: true,
  TENANT_UNAVAILABLE: true,
  SERVER_DRAINING: true,
  PROCESS_UNAVAILABLE: true,
  QUARANTINE_UNAVAILABLE: true,
  PLACEMENT_EXHAUSTED: true,
  PEER_UNAVAILABLE: true,
  // Coworkerd v0.7.0+ per-tenant catalog admission, storage & DO transient codes
  MISS_LIMIT: true,
  CACHE_FULL: true,
  DELETION_INCOMPLETE: true,
  SECRET_UNAVAILABLE: true,
  ASSET_UNAVAILABLE: true,
  RESULT_UNCERTAIN: true,
  WEBSOCKET_NODE_CAPACITY: true,
  DO_SHARD_WAITING: true,
  DO_VERSION_DRAINING: true,
  DO_UNAVAILABLE: true,
  DO_OWNER_EXPIRED: true,
  DO_OWNER_DRAINING: true,
  DO_RECOVERING: true
};

export function isCoworkerdNotFoundCode(code?: string): boolean {
  return typeof code === 'string' && COWORKERD_NOT_FOUND_ERROR_CODES[code.toUpperCase()] === true;
}

export function isCoworkerdNotFoundError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  if (error.code === ErrorCode.pluginRuntimePluginNotFound) return true;
  if (typeof error.code === 'string' && isCoworkerdNotFoundCode(error.code)) return true;
  const data = isRecord(error.data) ? error.data : undefined;
  if (typeof data?.status === 'number' && data.status === 404) return true;
  if (typeof data?.code === 'string' && isCoworkerdNotFoundCode(data.code)) return true;
  return false;
}

export function isPackageUnavailableLoadFailure(code?: string, category?: string): boolean {
  return code?.toUpperCase() === 'LOAD_FAILED' && category?.toLowerCase() === 'package-unavailable';
}

/**
 * Maps Coworkerd Ingress HTTP error response to a domain RegisteredError.
 * Distinguishes CPU/memory limits, trial load failure, route not found, and transport issues.
 */
export async function mapCoworkerdHttpError(response: Response): Promise<RegisteredError> {
  const status = response.status;
  let code = `HTTP_${status}`;
  let reason = response.statusText || 'Error';
  let category: string | undefined;

  try {
    const text = await response.text();
    try {
      const json = JSON.parse(text) as { code?: string; reason?: string; message?: string; category?: string };
      code = json.code ?? code;
      reason = json.reason ?? json.message ?? text;
      if (typeof json.category === 'string' && json.category) {
        category = json.category;
      }
    } catch {
      reason = text || reason;
    }
  } catch {
    // keep defaults
  }
  const normalizedCode = code.toUpperCase();
  const normalizedReason = reason.toLowerCase();

  // 1. 503 CPU Limit Exceeded
  if (
    status === 503 &&
    (normalizedCode === 'CPU_LIMIT_EXCEEDED' ||
      (normalizedCode === 'HTTP_503' && (normalizedReason.includes('cpu time') || normalizedReason.includes('cpu limit'))))
  ) {
    return createError(ErrorCode.pluginInvokeCpuLimitExceeded, {
      message: `Coworkerd CPU limit exceeded: ${reason}`,
      data: { status, code, reason }
    });
  }

  // 2. 503 Memory Limit Exceeded
  if (
    status === 503 &&
    (normalizedCode === 'MEMORY_LIMIT_EXCEEDED' ||
      (normalizedCode === 'HTTP_503' && (normalizedReason.includes('memory limit') || normalizedReason.includes('out of memory'))))
  ) {
    return createError(ErrorCode.pluginInvokeMemoryLimitExceeded, {
      message: `Coworkerd memory limit exceeded: ${reason}`,
      data: { status, code, reason }
    });
  }

  // 3. LOAD_FAILED: package-unavailable is a transient storage/cluster failure,
  // whereas evaluation/limit failures indicate an incompatible or broken Worker.
  if (normalizedCode === 'LOAD_FAILED' || (status === 422 && normalizedCode === 'HTTP_422')) {
    if (isPackageUnavailableLoadFailure(normalizedCode, category)) {
      return createError(ErrorCode.pluginRuntimeClusterUnavailable, {
        message: `Coworkerd package unavailable (${status}): ${reason}`,
        data: { status, code, reason, category }
      });
    }
    return createError(ErrorCode.pluginRuntimeTrialLoadFailed, {
      message: `Coworkerd trial load failed: ${reason}`,
      data: { status, code, reason, ...(category ? { category } : {}) }
    });
  }

  // 4. 405 Method Not Allowed / Event Not Supported (must precede 404 because runtime-shim sends 404 EVENT_NOT_SUPPORTED)
  if (status === 405 || normalizedCode === 'METHOD_NOT_ALLOWED' || normalizedCode === 'EVENT_NOT_SUPPORTED') {
    return createError(ErrorCode.pluginRuntimeEventNotSupported, {
      message: `Coworkerd method not allowed or event not supported: ${reason}`,
      data: { status, code, reason }
    });
  }

  // 5. 404 Route / Tenant / Worker / Version Not Found
  if (status === 404 || isCoworkerdNotFoundCode(normalizedCode)) {
    return createError(ErrorCode.pluginRuntimePluginNotFound, {
      message: `Coworkerd worker route not found: ${reason}`,
      data: { status, code, reason }
    });
  }

  // 6. 502 / 504 or other 503 without specific limit: Cluster Gateway / Transport Unavailability
  if (status === 502 || status === 504 || status === 503) {
    return createError(ErrorCode.pluginRuntimeClusterUnavailable, {
      message: `Coworkerd cluster gateway error (${status}): ${reason}`,
      data: { status, code, reason }
    });
  }

  // 7. General Invocation Failure (e.g. 500 EXECUTION_FAILED from worker handler)
  return createError(ErrorCode.pluginInvokeFailed, {
    message: `Coworkerd invoke failed: ${code} ${reason}`,
    data: { status, code, reason }
  });
}

/**
 * Maps Coworkerd API client errors (e.g. from /v1 management calls) to domain RegisteredError.
 */
export function mapCoworkerdApiError(error: unknown): RegisteredError {
  if (error instanceof RegisteredError) {
    return error;
  }

  if (isRecord(error)) {
    const code = typeof error.code === 'string' ? error.code.toUpperCase() : '';
    const data = isRecord(error.data) ? error.data : undefined;
    const status = typeof data?.status === 'number' ? data.status : undefined;
    const category =
      typeof error.category === 'string'
        ? error.category
        : typeof data?.category === 'string'
          ? data.category
          : undefined;
    const message = typeof error.message === 'string' ? error.message : 'Coworkerd API error';

    if (isPackageUnavailableLoadFailure(code, category)) {
      return createError(ErrorCode.pluginRuntimeClusterUnavailable, {
        message: `Coworkerd package unavailable: ${message}`,
        data: error
      });
    }

    if (code === 'LOAD_FAILED' || (status === 422 && (!code || code === 'HTTP_422'))) {
      return createError(ErrorCode.pluginRuntimeTrialLoadFailed, {
        message: `Coworkerd trial load failed: ${message}`,
        data: error
      });
    }

    if (isCoworkerdNotFoundCode(code) || status === 404) {
      return createError(ErrorCode.pluginRuntimePluginNotFound, {
        message: `Coworkerd resource not found: ${message}`,
        data: error
      });
    }

    if (
      code === 'NETWORK_ERROR' ||
      TRANSIENT_CLUSTER_ERROR_CODES[code] === true ||
      status === 502 ||
      status === 503 ||
      status === 504 ||
      isNetworkError(error.error ?? error)
    ) {
      return createError(ErrorCode.pluginRuntimeClusterUnavailable, {
        message: `Coworkerd cluster API unavailable: ${message}`,
        data: error
      });
    }
  }

  if (isNetworkError(error)) {
    return createError(ErrorCode.pluginRuntimeClusterUnavailable, {
      message: `Coworkerd cluster API unreachable: ${getErrorMessage(error)}`,
      cause: error
    });
  }

  return createError(ErrorCode.operationFailed, {
    message: getErrorMessage(error),
    cause: error
  });
}

/**
 * Maps any error or RegisteredError to a RuntimeFailureKind for telemetry metrics.
 */
export function mapErrorToFailureKind(error: unknown): RuntimeFailureKind {
  if (isRecord(error) && typeof error.code === 'string') {
    switch (error.code) {
      case ErrorCode.pluginInvokeCpuLimitExceeded:
        return 'cpu_limit_exceeded';
      case ErrorCode.pluginInvokeMemoryLimitExceeded:
        return 'memory_limit_exceeded';
      case ErrorCode.pluginRuntimeTrialLoadFailed:
        return 'trial_load_failed';
      case ErrorCode.pluginRuntimeClusterUnavailable:
        return error.telemetryKind === 'circuit_breaker_open' ? 'circuit_breaker_open' : 'cluster_unavailable';
      case ErrorCode.pluginRuntimeTenantRequired:
        return 'tenant_required';
      case ErrorCode.pluginInvokeTimeout:
        return 'queue_timeout'; // maps to timeout category
      default:
        break;
    }
  }

  if (isRecord(error)) {
    const code = typeof error.code === 'string' ? error.code.toUpperCase() : '';
    if (code === 'CPU_LIMIT_EXCEEDED') return 'cpu_limit_exceeded';
    if (code === 'MEMORY_LIMIT_EXCEEDED') return 'memory_limit_exceeded';
    if (code === 'LOAD_FAILED') return 'trial_load_failed';
  }

  return 'unknown';
}

/**
 * Determines whether an error represents a cluster-level infrastructure/transport failure.
 * Transport failures increment the circuit breaker failure count.
 * Application errors, worker handler exceptions, and resource quota limits DO NOT trip the breaker.
 */
export function isClusterTransportFailure(error: unknown, status?: number): boolean {
  if (status === 502 || status === 504) {
    return true;
  }

  if (isRecord(error) && error.code === ErrorCode.pluginRuntimeClusterUnavailable) {
    return true;
  }

  const errorCode = isRecord(error) && typeof error.code === 'string' ? error.code.toUpperCase() : '';
  const errorData = isRecord(error) && isRecord(error.data) ? error.data : undefined;
  const nestedData = errorData && isRecord(errorData.data) ? errorData.data : undefined;
  const dataCode = typeof errorData?.code === 'string' ? errorData.code.toUpperCase() : '';
  const category =
    isRecord(error) && typeof error.category === 'string'
      ? error.category
      : typeof errorData?.category === 'string'
        ? errorData.category
        : typeof nestedData?.category === 'string'
          ? nestedData.category
          : undefined;

  if (
    isPackageUnavailableLoadFailure(errorCode, category) ||
    isPackageUnavailableLoadFailure(dataCode, category)
  ) {
    return true;
  }

  if (status === 503) {
    if (
      isRecord(error) &&
      (error.code === ErrorCode.pluginInvokeCpuLimitExceeded ||
        error.code === ErrorCode.pluginInvokeMemoryLimitExceeded ||
        error.code === ErrorCode.pluginRuntimeTrialLoadFailed ||
        errorCode === 'CPU_LIMIT_EXCEEDED' ||
        errorCode === 'MEMORY_LIMIT_EXCEEDED' ||
        errorCode === 'LOAD_FAILED' ||
        dataCode === 'CPU_LIMIT_EXCEEDED' ||
        dataCode === 'MEMORY_LIMIT_EXCEEDED' ||
        dataCode === 'LOAD_FAILED')
    ) {
      return false; // Worker quota limit or non-transient load failure, cluster is healthy
    }
    return true; // Generic 503 Service Unavailable is a cluster/node issue
  }

  if (TRANSIENT_CLUSTER_ERROR_CODES[errorCode] === true || TRANSIENT_CLUSTER_ERROR_CODES[dataCode] === true) {
    return true;
  }
  if (isRecord(error) && typeof error.code === 'string') {
    if (error.code === ErrorCode.pluginRuntimeClusterUnavailable) {
      return true;
    }
    if (
      error.code === ErrorCode.pluginInvokeCpuLimitExceeded ||
      error.code === ErrorCode.pluginInvokeMemoryLimitExceeded ||
      error.code === ErrorCode.pluginRuntimeTrialLoadFailed ||
      error.code === ErrorCode.pluginRuntimePluginNotFound ||
      error.code === ErrorCode.pluginRuntimeEventNotSupported ||
      error.code === ErrorCode.pluginInvokeFailed
    ) {
      return false;
    }
  }

  if (isNetworkError(error)) {
    return true;
  }

  if (isRecord(error)) {
    if (error.code === 'NETWORK_ERROR') return true;
    if (isNetworkError(error.error)) return true;
  }

  return false;
}

function isNetworkError(error: unknown): boolean {
  if (!error) return false;
  if (error instanceof TypeError && error.message.includes('fetch failed')) return true;
  if (error instanceof Error) {
    const msg = error.message.toLowerCase();
    const code = (error as { code?: string }).code?.toUpperCase() ?? '';
    if (code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'ETIMEDOUT' || code === 'ECONNRESET') return true;
    if (msg.includes('connection refused') || msg.includes('econnrefused') || msg.includes('socket hang up') || msg.includes('network error')) {
      return true;
    }
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error ?? 'Unknown error');
}
