import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';

import { type ConsoleConfig, getPublicConsoleInfo } from './config';

export type ConsoleHandlerDeps = {
  fetchImpl?: typeof fetch;
};

const MAX_BODY_BYTES = 256 * 1024;
const MAX_TENANT_PAGES = 20;

const TENANT_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]{1,255}$/;
const KEY_ID_RE = /^[0-9a-f]{16}$/;

function isSafeSegment(value: string): boolean {
  return SAFE_SEGMENT_RE.test(value) && value !== '.' && value !== '..';
}

function isSafeTenantId(value: string): boolean {
  return TENANT_ID_RE.test(value);
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    'Content-Type': 'application/json; charset=utf-8'
  });
  res.end(body);
}

function sendRawJson(res: ServerResponse, statusCode: number, rawBody: string): void {
  const buffer = Buffer.from(rawBody, 'utf8');
  res.writeHead(statusCode, {
    'Cache-Control': 'no-store',
    'Content-Length': buffer.byteLength,
    'Content-Type': 'application/json; charset=utf-8'
  });
  res.end(buffer);
}

function verifyBearerToken(req: IncomingMessage, expectedToken: string): boolean {
  if (!expectedToken) return true;
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    return false;
  }
  const provided = authHeader.slice('Bearer '.length).trim();
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function readRequestBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_BODY_BYTES) {
      throw new BodyTooLargeError();
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

class BodyTooLargeError extends Error {
  constructor() {
    super('Request body exceeds limit');
  }
}

type UpstreamTarget = {
  method: string;
  path: string;
  streamSse?: boolean;
  requiresTenantConfirm?: string;
};

function decodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function resolveCoworkerdTarget(
  method: string,
  pathname: string,
  searchParams: URLSearchParams
): UpstreamTarget | { errorStatus: number; code: string; reason: string } | null {
  const prefix = '/api/coworkerd';
  if (!pathname.startsWith(prefix)) return null;
  const subPath = pathname.slice(prefix.length) || '/';
  const parts = subPath.split('/').filter(Boolean);

  // /status
  if (parts.length === 1 && parts[0] === 'status' && method === 'GET') {
    return { method: 'GET', path: '/v1/status' };
  }

  // /nodes, /nodes/:nodeId
  if (parts[0] === 'nodes' && method === 'GET') {
    if (parts.length === 1) {
      return { method: 'GET', path: '/v1/nodes' };
    }
    if (parts.length === 2) {
      const nodeId = decodeSegment(parts[1]);
      if (!nodeId || !isSafeSegment(nodeId)) {
        return { errorStatus: 400, code: 'INVALID_REQUEST', reason: 'Invalid nodeId' };
      }
      return { method: 'GET', path: `/v1/nodes/${encodeURIComponent(nodeId)}` };
    }
  }

  // /usage
  if (parts.length === 1 && parts[0] === 'usage' && method === 'GET') {
    const query = buildUsageQuery(searchParams);
    return { method: 'GET', path: `/v1/usage${query ? `?${query}` : ''}` };
  }

  // /tenants...
  if (parts[0] === 'tenants') {
    // /tenants
    if (parts.length === 1) {
      if (method === 'GET') {
        const query = new URLSearchParams();
        const limit = searchParams.get('limit');
        const cursor = searchParams.get('cursor');
        if (limit) query.set('limit', limit);
        if (cursor) query.set('cursor', cursor);
        const qs = query.toString();
        return { method: 'GET', path: `/v1/tenants${qs ? `?${qs}` : ''}` };
      }
      if (method === 'POST') {
        return { method: 'POST', path: '/v1/tenants' };
      }
    }

    if (parts.length >= 2) {
      const tenantId = decodeSegment(parts[1]);
      if (!tenantId || !isSafeTenantId(tenantId)) {
        return { errorStatus: 400, code: 'INVALID_REQUEST', reason: 'Invalid tenantId' };
      }
      const encodedTenant = encodeURIComponent(tenantId);

      // /tenants/:tenantId
      if (parts.length === 2) {
        if (method === 'GET') return { method: 'GET', path: `/v1/tenants/${encodedTenant}` };
        if (method === 'PATCH') return { method: 'PATCH', path: `/v1/tenants/${encodedTenant}` };
        if (method === 'DELETE') {
          if (tenantId === 'default') {
            return {
              errorStatus: 400,
              code: 'INVALID_REQUEST',
              reason: 'System reserved tenant "default" cannot be deleted'
            };
          }
          return {
            method: 'DELETE',
            path: `/v1/tenants/${encodedTenant}`,
            requiresTenantConfirm: tenantId
          };
        }
      }

      // /tenants/:tenantId/deployment
      if (parts.length === 3 && parts[2] === 'deployment' && method === 'GET') {
        const writer = searchParams.get('writer') ?? '';
        const sequence = searchParams.get('sequence') ?? '';
        const query = new URLSearchParams({ writer, sequence });
        return {
          method: 'GET',
          path: `/v1/tenants/${encodedTenant}/deployment?${query.toString()}`
        };
      }

      // /tenants/:tenantId/usage
      if (parts.length === 3 && parts[2] === 'usage' && method === 'GET') {
        const query = buildUsageQuery(searchParams);
        return {
          method: 'GET',
          path: `/v1/tenants/${encodedTenant}/usage${query ? `?${query}` : ''}`
        };
      }

      // /tenants/:tenantId/credentials
      if (parts[2] === 'credentials') {
        if (parts.length === 3 && method === 'GET') {
          const query = new URLSearchParams();
          const limit = searchParams.get('limit');
          const cursor = searchParams.get('cursor');
          if (limit) query.set('limit', limit);
          if (cursor) query.set('cursor', cursor);
          const qs = query.toString();
          return {
            method: 'GET',
            path: `/v1/tenants/${encodedTenant}/credentials${qs ? `?${qs}` : ''}`
          };
        }
        if (parts.length === 3 && method === 'POST') {
          return { method: 'POST', path: `/v1/tenants/${encodedTenant}/credentials` };
        }
        if (parts.length === 4 && method === 'DELETE') {
          const keyId = decodeSegment(parts[3]);
          if (!keyId || !KEY_ID_RE.test(keyId)) {
            return {
              errorStatus: 400,
              code: 'INVALID_REQUEST',
              reason: 'Invalid credential keyId (expected 16 lowercase hex chars)'
            };
          }
          return {
            method: 'DELETE',
            path: `/v1/tenants/${encodedTenant}/credentials/${encodeURIComponent(keyId)}`
          };
        }
      }

      // /tenants/:tenantId/workers...
      if (parts[2] === 'workers') {
        if (parts.length === 3 && method === 'GET') {
          return { method: 'GET', path: `/v1/tenants/${encodedTenant}/workers` };
        }

        if (parts.length >= 4) {
          const rawWorkerId = decodeSegment(parts[3]);
          const tenantPrefix = `${tenantId}/`;
          const workerId =
            rawWorkerId && rawWorkerId.startsWith(tenantPrefix)
              ? rawWorkerId.slice(tenantPrefix.length)
              : rawWorkerId;
          if (!workerId || !isSafeSegment(workerId)) {
            return { errorStatus: 400, code: 'INVALID_REQUEST', reason: 'Invalid workerId' };
          }
          const encodedWorker = encodeURIComponent(workerId);

          if (parts.length === 4) {
            if (method === 'GET') {
              return {
                method: 'GET',
                path: `/v1/tenants/${encodedTenant}/workers/${encodedWorker}`
              };
            }
            if (method === 'PATCH') {
              return {
                method: 'PATCH',
                path: `/v1/tenants/${encodedTenant}/workers/${encodedWorker}`
              };
            }
            if (method === 'DELETE') {
              return {
                method: 'DELETE',
                path: `/v1/tenants/${encodedTenant}/workers/${encodedWorker}`
              };
            }
          }

          // /workers/:workerId/secrets
          if (parts.length === 5 && parts[4] === 'secrets' && method === 'GET') {
            return {
              method: 'GET',
              path: `/v1/tenants/${encodedTenant}/workers/${encodedWorker}/secrets`
            };
          }

          // /workers/:workerId/logs
          if (parts.length === 5 && parts[4] === 'logs' && method === 'GET') {
            const query = new URLSearchParams();
            const limit = searchParams.get('limit');
            const since = searchParams.get('since');
            const follow = searchParams.get('follow');
            if (limit) query.set('limit', limit);
            if (since) query.set('since', since);
            const isFollow = follow === '1' || follow === 'true';
            if (isFollow) query.set('follow', '1');
            const qs = query.toString();
            return {
              method: 'GET',
              path: `/v1/tenants/${encodedTenant}/workers/${encodedWorker}/logs${qs ? `?${qs}` : ''}`,
              streamSse: isFollow
            };
          }

          // /workers/:workerId/versions/:versionId(/activate)
          if (parts[4] === 'versions' && parts.length >= 6) {
            const versionId = decodeSegment(parts[5]);
            if (!versionId || !isSafeSegment(versionId)) {
              return { errorStatus: 400, code: 'INVALID_REQUEST', reason: 'Invalid versionId' };
            }
            const encodedVersion = encodeURIComponent(versionId);
            if (parts.length === 6 && method === 'DELETE') {
              return {
                method: 'DELETE',
                path: `/v1/tenants/${encodedTenant}/workers/${encodedWorker}/versions/${encodedVersion}`
              };
            }
            if (parts.length === 7 && parts[6] === 'activate' && method === 'POST') {
              return {
                method: 'POST',
                path: `/v1/tenants/${encodedTenant}/workers/${encodedWorker}/versions/${encodedVersion}:activate`
              };
            }
          }
        }
      }
    }
  }

  return {
    errorStatus: 404,
    code: 'NOT_FOUND',
    reason: `Unsupported coworkerd console endpoint: ${method} ${pathname}`
  };
}

function buildUsageQuery(searchParams: URLSearchParams): string {
  const query = new URLSearchParams();
  const from = searchParams.get('from');
  const to = searchParams.get('to');
  const by = searchParams.get('by') ?? 'hour';
  if (from) query.set('from', from);
  if (to) query.set('to', to);
  if (by) query.set('by', by);
  return query.toString();
}

async function fetchAllTenants(
  config: ConsoleConfig,
  fetchImpl: typeof fetch,
  res: ServerResponse
): Promise<void> {
  const allTenants: unknown[] = [];
  const seenCursors = new Set<string>();
  let cursor = '';
  let truncated = false;

  for (let page = 0; page < MAX_TENANT_PAGES; page += 1) {
    const query = new URLSearchParams({ limit: '1000' });
    if (cursor) query.set('cursor', cursor);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.upstreamTimeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(`${config.coworkerdApiUrl}/v1/tenants?${query.toString()}`, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${config.coworkerdAdminCredential}`
        },
        signal: controller.signal
      });
    } catch (error) {
      clearTimeout(timer);
      sendJson(res, 502, {
        code: 'UPSTREAM_UNREACHABLE',
        reason: error instanceof Error ? error.message : 'Failed to reach Coworkerd control plane'
      });
      return;
    } finally {
      clearTimeout(timer);
    }

    const rawText = await response.text();
    if (!response.ok) {
      sendRawJson(
        res,
        response.status,
        rawText || JSON.stringify({ code: 'UPSTREAM_ERROR', reason: `HTTP ${response.status}` })
      );
      return;
    }

    let parsed: { tenants?: unknown[]; cursor?: string };
    try {
      parsed = JSON.parse(rawText) as { tenants?: unknown[]; cursor?: string };
    } catch {
      sendJson(res, 502, {
        code: 'UPSTREAM_INVALID_JSON',
        reason: 'Coworkerd returned non-JSON tenant list response'
      });
      return;
    }

    if (Array.isArray(parsed.tenants)) {
      allTenants.push(...parsed.tenants);
    }

    const nextCursor = typeof parsed.cursor === 'string' ? parsed.cursor : '';
    if (!nextCursor || seenCursors.has(nextCursor)) {
      cursor = '';
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
    if (page === MAX_TENANT_PAGES - 1) {
      truncated = true;
    }
  }

  sendJson(res, 200, { tenants: allTenants, cursor, truncated });
}

async function relaySseLogs(
  config: ConsoleConfig,
  fetchImpl: typeof fetch,
  upstreamPath: string,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const controller = new AbortController();
  const abortUpstream = () => {
    if (!controller.signal.aborted) {
      controller.abort();
    }
  };
  req.once('close', abortUpstream);
  res.once('close', abortUpstream);

  try {
    const upstreamResponse = await fetchImpl(`${config.coworkerdApiUrl}${upstreamPath}`, {
      method: 'GET',
      headers: {
        Accept: 'text/event-stream',
        Authorization: `Bearer ${config.coworkerdAdminCredential}`
      },
      signal: controller.signal
    });

    if (!upstreamResponse.ok || !upstreamResponse.body) {
      const rawText = await upstreamResponse.text();
      sendRawJson(
        res,
        upstreamResponse.status,
        rawText || JSON.stringify({ code: 'LOGS_FAILED', reason: `HTTP ${upstreamResponse.status}` })
      );
      return;
    }

    res.writeHead(200, {
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'Content-Type': 'text/event-stream; charset=utf-8',
      'X-Accel-Buffering': 'no'
    });
    res.flushHeaders?.();

    const nodeStream = Readable.fromWeb(
      upstreamResponse.body as unknown as import('node:stream/web').ReadableStream
    );

    nodeStream.on('data', (chunk) => {
      if (!res.writableEnded) {
        res.write(chunk);
      }
    });

    await new Promise<void>((resolve) => {
      nodeStream.once('end', () => {
        if (!res.writableEnded) res.end();
        resolve();
      });
      nodeStream.once('error', () => {
        if (!res.writableEnded) res.end();
        resolve();
      });
      res.once('close', () => {
        nodeStream.destroy();
        resolve();
      });
    });
  } catch (error) {
    if (controller.signal.aborted || res.writableEnded) {
      return;
    }
    if (!res.headersSent) {
      sendJson(res, 502, {
        code: 'UPSTREAM_UNREACHABLE',
        reason: error instanceof Error ? error.message : 'Failed to connect to Coworkerd log stream'
      });
    } else {
      res.end();
    }
  } finally {
    req.off('close', abortUpstream);
    res.off('close', abortUpstream);
  }
}

export function createConsoleApiHandler(
  config: ConsoleConfig,
  deps: ConsoleHandlerDeps = {}
): (req: IncomingMessage, res: ServerResponse) => Promise<boolean> {
  const fetchImpl = deps.fetchImpl ?? fetch;

  return async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const pathname = url.pathname;
    const method = (req.method ?? 'GET').toUpperCase();

    if (pathname === '/health' && method === 'GET') {
      sendJson(res, 200, {
        status: 'ok',
        coworkerdConfigured: Boolean(config.coworkerdApiUrl && config.coworkerdAdminCredential)
      });
      return true;
    }

    if (!pathname.startsWith('/api/')) {
      return false;
    }

    // Public non-secret bootstrap metadata (never contains credentials).
    if (pathname === '/api/console/info' && method === 'GET') {
      sendJson(res, 200, getPublicConsoleInfo(config));
      return true;
    }

    // Optional console access gate
    if (!verifyBearerToken(req, config.consoleAuthToken)) {
      sendJson(res, 401, {
        code: 'CONSOLE_UNAUTHORIZED',
        reason: 'Valid console access token is required'
      });
      return true;
    }

    // Coworkerd proxy routes
    if (pathname.startsWith('/api/coworkerd')) {
      if (!config.coworkerdApiUrl || !config.coworkerdAdminCredential) {
        sendJson(res, 503, {
          code: 'COWORKERD_NOT_CONFIGURED',
          reason:
            'COWORKERD_API_SERVER_URL and COWORKERD_ADMIN_CREDENTIAL (or COWORKERD_MANAGEMENT_TOKEN) must be configured on the console server'
        });
        return true;
      }

      if (config.readOnly && method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 403, {
          code: 'READ_ONLY_MODE',
          reason: 'Console is running in read-only mode (CONSOLE_READ_ONLY=true)'
        });
        return true;
      }

      if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
        const secFetchSite = req.headers['sec-fetch-site'];
        if (typeof secFetchSite === 'string' && secFetchSite.toLowerCase() === 'cross-site') {
          sendJson(res, 403, {
            code: 'CSRF_REJECTED',
            reason: 'Cross-site mutation requests are not allowed'
          });
          return true;
        }

        const originHeader = req.headers.origin;
        if (typeof originHeader === 'string' && originHeader.trim().length > 0) {
          const requestHost = (
            req.headers['x-forwarded-host']?.toString().split(',')[0]?.trim() ||
            req.headers.host ||
            ''
          ).toLowerCase();
          let originHost = '';
          try {
            originHost = new URL(originHeader).host.toLowerCase();
          } catch {
            originHost = '';
          }
          if (!originHost || !requestHost || originHost !== requestHost) {
            sendJson(res, 403, {
              code: 'CSRF_REJECTED',
              reason: 'Cross-origin mutation requests are not allowed'
            });
            return true;
          }
        }

        if (!config.consoleAuthToken && method === 'POST') {
          const contentTypeHeader = String(req.headers['content-type'] ?? '').toLowerCase();
          const hasConsoleHeader = req.headers['x-console-request'] === '1';
          if (!hasConsoleHeader && !contentTypeHeader.includes('application/json')) {
            sendJson(res, 403, {
              code: 'CSRF_REJECTED',
              reason: 'POST mutations require application/json or X-Console-Request header'
            });
            return true;
          }
        }
      }

      // Convenience multi-page tenant listing
      if (pathname === '/api/coworkerd/tenants' && method === 'GET' && url.searchParams.get('all') === '1') {
        await fetchAllTenants(config, fetchImpl, res);
        return true;
      }

      const target = resolveCoworkerdTarget(method, pathname, url.searchParams);
      if (!target) {
        sendJson(res, 404, { code: 'NOT_FOUND', reason: 'Unknown route' });
        return true;
      }
      if ('errorStatus' in target) {
        sendJson(res, target.errorStatus, { code: target.code, reason: target.reason });
        return true;
      }

      if (target.requiresTenantConfirm) {
        const confirmHeader = req.headers['x-confirm-tenant-id'];
        if (confirmHeader !== target.requiresTenantConfirm) {
          sendJson(res, 400, {
            code: 'CONFIRMATION_REQUIRED',
            reason: `Deleting tenant "${target.requiresTenantConfirm}" requires header X-Confirm-Tenant-Id matching the tenant ID`
          });
          return true;
        }
      }

      if (target.streamSse) {
        await relaySseLogs(config, fetchImpl, target.path, req, res);
        return true;
      }

      let rawBody: string | undefined;
      if (method === 'POST' || method === 'PATCH' || method === 'PUT') {
        try {
          rawBody = await readRequestBody(req);
        } catch (error) {
          if (error instanceof BodyTooLargeError) {
            sendJson(res, 413, { code: 'PAYLOAD_TOO_LARGE', reason: error.message });
            return true;
          }
          sendJson(res, 400, { code: 'INVALID_BODY', reason: 'Failed to read request body' });
          return true;
        }
        if (rawBody !== undefined && rawBody.length > 0) {
          const reqContentType = String(req.headers['content-type'] ?? '').toLowerCase();
          if (!reqContentType.includes('application/json')) {
            sendJson(res, 415, {
              code: 'UNSUPPORTED_MEDIA_TYPE',
              reason: 'Request body must use Content-Type: application/json'
            });
            return true;
          }
        }
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), config.upstreamTimeoutMs);
      try {
        const headers: Record<string, string> = {
          Accept: 'application/json',
          Authorization: `Bearer ${config.coworkerdAdminCredential}`
        };
        if (rawBody !== undefined && rawBody.length > 0) {
          headers['Content-Type'] = 'application/json';
        }

        const upstreamResponse = await fetchImpl(`${config.coworkerdApiUrl}${target.path}`, {
          method: target.method,
          headers,
          ...(rawBody !== undefined && rawBody.length > 0 ? { body: rawBody } : {}),
          signal: controller.signal
        });

        const text = await upstreamResponse.text();
        if (!text) {
          res.writeHead(upstreamResponse.status, { 'Cache-Control': 'no-store' });
          res.end();
          return true;
        }

        const contentType = upstreamResponse.headers.get('content-type') ?? 'application/json; charset=utf-8';
        if (contentType.includes('application/json')) {
          sendRawJson(res, upstreamResponse.status, text);
        } else {
          const buf = Buffer.from(text, 'utf8');
          res.writeHead(upstreamResponse.status, {
            'Cache-Control': 'no-store',
            'Content-Length': buf.byteLength,
            'Content-Type': contentType
          });
          res.end(buf);
        }
      } catch (error) {
        const isAbort = error instanceof Error && error.name === 'AbortError';
        sendJson(res, isAbort ? 504 : 502, {
          code: isAbort ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_UNREACHABLE',
          reason:
            error instanceof Error
              ? error.message
              : 'Failed to communicate with Coworkerd control plane'
        });
      } finally {
        clearTimeout(timer);
      }
      return true;
    }

    sendJson(res, 404, { code: 'NOT_FOUND', reason: `Unknown API route: ${method} ${pathname}` });
    return true;
  };
}
