import type {
  CoworkerdCredentialCreateResponse,
  CoworkerdCredentialsResponse,
  CoworkerdDeploymentStatus,
  CoworkerdLogLine,
  CoworkerdLogNodeStatus,
  CoworkerdLogsResponse,
  CoworkerdMutationResponse,
  CoworkerdNodesResponse,
  CoworkerdSecretsResponse,
  CoworkerdStatusResponse,
  CoworkerdTenantDetailResponse,
  CoworkerdTenantListResponse,
  CoworkerdUsageResponse,
  CoworkerdWorkerRecord,
  CoworkerdWorkersResponse,
  PublicConsoleInfo
} from './types';

const TOKEN_STORAGE_KEY = 'fastgpt_runtime_console_token';

export class ConsoleApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, detail?: Record<string, unknown>) {
    super(message);
    this.name = 'ConsoleApiError';
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export function getSavedConsoleToken(): string {
  try {
    return window.sessionStorage.getItem(TOKEN_STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

export function saveConsoleToken(token: string): void {
  try {
    const trimmed = token.trim();
    if (trimmed) {
      window.sessionStorage.setItem(TOKEN_STORAGE_KEY, trimmed);
    } else {
      window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage errors in restricted browser contexts
  }
}

function buildAuthHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Console-Request': '1',
    ...extra
  };
  const token = getSavedConsoleToken();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

async function requestJson<T>(
  path: string,
  options: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  } = {}
): Promise<T> {
  const method = options.method ?? 'GET';
  const headers = buildAuthHeaders(options.headers);
  let serializedBody: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    serializedBody = JSON.stringify(options.body);
  }

  const response = await fetch(path, {
    method,
    cache: 'no-store',
    headers,
    ...(serializedBody !== undefined ? { body: serializedBody } : {}),
    signal: options.signal
  });

  const text = await response.text();
  let parsed: Record<string, unknown> | null = null;
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    const code =
      typeof parsed?.code === 'string'
        ? parsed.code
        : response.status === 401
          ? 'CONSOLE_UNAUTHORIZED'
          : `HTTP_${response.status}`;
    const reason =
      typeof parsed?.reason === 'string'
        ? parsed.reason
        : typeof parsed?.message === 'string'
          ? parsed.message
          : text || `Request failed with HTTP ${response.status}`;
    throw new ConsoleApiError(response.status, code, reason, parsed ?? undefined);
  }

  return (parsed ?? {}) as T;
}

export const consoleApi = {
  getInfo: () => requestJson<PublicConsoleInfo>('/api/console/info'),

  getStatus: (signal?: AbortSignal) =>
    requestJson<CoworkerdStatusResponse>('/api/coworkerd/status', { signal }),

  getNodes: (signal?: AbortSignal) =>
    requestJson<CoworkerdNodesResponse>('/api/coworkerd/nodes', { signal }),

  listTenants: (signal?: AbortSignal) =>
    requestJson<CoworkerdTenantListResponse>('/api/coworkerd/tenants?all=1', { signal }),

  createTenant: (body: Record<string, unknown>) =>
    requestJson<CoworkerdTenantDetailResponse>('/api/coworkerd/tenants', {
      method: 'POST',
      body
    }),

  getTenant: (tenantId: string, signal?: AbortSignal) =>
    requestJson<CoworkerdTenantDetailResponse>(
      `/api/coworkerd/tenants/${encodeURIComponent(tenantId)}`,
      { signal }
    ),

  updateTenant: (tenantId: string, body: Record<string, unknown>) =>
    requestJson<CoworkerdTenantDetailResponse>(
      `/api/coworkerd/tenants/${encodeURIComponent(tenantId)}`,
      { method: 'PATCH', body }
    ),

  deleteTenant: (tenantId: string) =>
    requestJson<Record<string, unknown>>(
      `/api/coworkerd/tenants/${encodeURIComponent(tenantId)}`,
      {
        method: 'DELETE',
        headers: { 'X-Confirm-Tenant-Id': tenantId }
      }
    ),

  getDeploymentStatus: (tenantId: string, writer: string, sequence: string) =>
    requestJson<CoworkerdDeploymentStatus>(
      `/api/coworkerd/tenants/${encodeURIComponent(tenantId)}/deployment?writer=${encodeURIComponent(writer)}&sequence=${encodeURIComponent(sequence)}`
    ),

  listWorkers: (tenantId: string, signal?: AbortSignal) =>
    requestJson<CoworkerdWorkersResponse>(
      `/api/coworkerd/tenants/${encodeURIComponent(tenantId)}/workers`,
      { signal }
    ),

  getWorker: (tenantId: string, workerId: string, signal?: AbortSignal) =>
    requestJson<CoworkerdWorkerRecord>(
      `/api/coworkerd/tenants/${encodeURIComponent(tenantId)}/workers/${encodeURIComponent(workerId)}`,
      { signal }
    ),

  updateWorkerLimits: (
    tenantId: string,
    workerId: string,
    limits: { cpuMs?: number | null; memoryMiB?: number | null }
  ) =>
    requestJson<CoworkerdMutationResponse>(
      `/api/coworkerd/tenants/${encodeURIComponent(tenantId)}/workers/${encodeURIComponent(workerId)}`,
      { method: 'PATCH', body: { limits } }
    ),

  deleteWorker: (tenantId: string, workerId: string) =>
    requestJson<CoworkerdMutationResponse>(
      `/api/coworkerd/tenants/${encodeURIComponent(tenantId)}/workers/${encodeURIComponent(workerId)}`,
      { method: 'DELETE' }
    ),

  activateVersion: (
    tenantId: string,
    workerId: string,
    versionId: string,
    limits?: { cpuMs?: number | null; memoryMiB?: number | null }
  ) =>
    requestJson<CoworkerdMutationResponse>(
      `/api/coworkerd/tenants/${encodeURIComponent(tenantId)}/workers/${encodeURIComponent(workerId)}/versions/${encodeURIComponent(versionId)}/activate`,
      { method: 'POST', ...(limits ? { body: { limits } } : {}) }
    ),

  deleteVersion: (tenantId: string, workerId: string, versionId: string) =>
    requestJson<Record<string, unknown>>(
      `/api/coworkerd/tenants/${encodeURIComponent(tenantId)}/workers/${encodeURIComponent(workerId)}/versions/${encodeURIComponent(versionId)}`,
      { method: 'DELETE' }
    ),

  listSecrets: (tenantId: string, workerId: string, signal?: AbortSignal) =>
    requestJson<CoworkerdSecretsResponse>(
      `/api/coworkerd/tenants/${encodeURIComponent(tenantId)}/workers/${encodeURIComponent(workerId)}/secrets`,
      { signal }
    ),

  getWorkerLogs: (
    tenantId: string,
    workerId: string,
    params: { since?: number; limit?: number },
    signal?: AbortSignal
  ) => {
    const query = new URLSearchParams();
    if (params.limit) query.set('limit', String(params.limit));
    if (params.since) query.set('since', String(Math.floor(params.since)));
    return requestJson<CoworkerdLogsResponse>(
      `/api/coworkerd/tenants/${encodeURIComponent(tenantId)}/workers/${encodeURIComponent(workerId)}/logs?${query.toString()}`,
      { signal }
    );
  },

  streamWorkerLogs: async (
    tenantId: string,
    workerId: string,
    params: { since?: number; limit?: number },
    callbacks: {
      onLine: (line: CoworkerdLogLine) => void;
      onNodes?: (nodes: CoworkerdLogNodeStatus[]) => void;
      onOpen?: () => void;
    },
    signal: AbortSignal
  ): Promise<void> => {
    const query = new URLSearchParams({ follow: '1' });
    if (params.limit) query.set('limit', String(params.limit));
    if (params.since) query.set('since', String(Math.floor(params.since)));

    const response = await fetch(
      `/api/coworkerd/tenants/${encodeURIComponent(tenantId)}/workers/${encodeURIComponent(workerId)}/logs?${query.toString()}`,
      {
        method: 'GET',
        headers: buildAuthHeaders({ Accept: 'text/event-stream' }),
        signal
      }
    );

    if (!response.ok || !response.body) {
      const text = await response.text();
      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = null;
      }
      throw new ConsoleApiError(
        response.status,
        typeof parsed?.code === 'string' ? parsed.code : `HTTP_${response.status}`,
        typeof parsed?.reason === 'string' ? parsed.reason : text || `HTTP ${response.status}`
      );
    }

    callbacks.onOpen?.();

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    let eventName = 'message';

    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        pending += decoder.decode(value, { stream: true });

        let newlineIndex = pending.indexOf('\n');
        while (newlineIndex >= 0) {
          const line = pending.slice(0, newlineIndex).replace(/\r$/, '');
          pending = pending.slice(newlineIndex + 1);

          if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            const payload = line.slice(5).trim();
            if (payload) {
              try {
                const parsed = JSON.parse(payload) as unknown;
                if (eventName === 'nodes' && Array.isArray(parsed)) {
                  callbacks.onNodes?.(parsed as CoworkerdLogNodeStatus[]);
                } else if (parsed && typeof parsed === 'object') {
                  callbacks.onLine(parsed as CoworkerdLogLine);
                }
              } catch {
                // Ignore malformed SSE payload frames
              }
            }
          } else if (line === '') {
            eventName = 'message';
          }

          newlineIndex = pending.indexOf('\n');
        }
      }
    } finally {
      reader.releaseLock();
    }
  },

  listCredentials: (tenantId: string, signal?: AbortSignal) =>
    requestJson<CoworkerdCredentialsResponse>(
      `/api/coworkerd/tenants/${encodeURIComponent(tenantId)}/credentials`,
      { signal }
    ),

  createCredential: (
    tenantId: string,
    body: { description?: string; expiresAtUnixMs?: number }
  ) =>
    requestJson<CoworkerdCredentialCreateResponse>(
      `/api/coworkerd/tenants/${encodeURIComponent(tenantId)}/credentials`,
      { method: 'POST', body }
    ),

  revokeCredential: (tenantId: string, keyId: string) =>
    requestJson<Record<string, unknown>>(
      `/api/coworkerd/tenants/${encodeURIComponent(tenantId)}/credentials/${encodeURIComponent(keyId)}`,
      { method: 'DELETE' }
    ),

  getUsage: (
    params: { tenantId?: string; from: number; to: number },
    signal?: AbortSignal
  ) => {
    const query = new URLSearchParams({
      from: String(Math.floor(params.from)),
      to: String(Math.ceil(params.to)),
      by: 'hour'
    });
    const path = params.tenantId
      ? `/api/coworkerd/tenants/${encodeURIComponent(params.tenantId)}/usage?${query.toString()}`
      : `/api/coworkerd/usage?${query.toString()}`;
    return requestJson<CoworkerdUsageResponse>(path, { signal });
  }
};
