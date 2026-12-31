import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { readConsoleConfig } from './config';
import { createConsoleApiHandler } from './handler';

async function startTestServer(
  env: Record<string, string | undefined>,
  fetchImpl: typeof fetch
): Promise<{ server: Server; baseUrl: string }> {
  const config = readConsoleConfig(env);
  const handler = createConsoleApiHandler(config, { fetchImpl });
  const server = createServer((req, res) => {
    void handler(req, res).then((handled) => {
      if (!handled) {
        res.writeHead(404);
        res.end('not handled');
      }
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

describe('runtime-console BFF handler', () => {
  const servers: Server[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (srv) =>
          new Promise<void>((resolve) => {
            srv.close(() => resolve());
          })
      )
    );
  });

  it('never leaks credentials in /api/console/info and enforces CONSOLE_AUTH_TOKEN', async () => {
    const mockFetch = vi.fn<typeof fetch>(async () => {
      return new Response(JSON.stringify({ nodes: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    });

    const { server, baseUrl } = await startTestServer(
      {
        COWORKERD_API_SERVER_URL: 'https://coworkerd.internal:8940',
        COWORKERD_ADMIN_CREDENTIAL: 'super-secret-admin-cred',
        CONSOLE_AUTH_TOKEN: 'console-pass-123'
      },
      mockFetch
    );
    servers.push(server);

    const infoRes = await fetch(`${baseUrl}/api/console/info`);
    expect(infoRes.status).toBe(200);
    const infoText = await infoRes.text();
    expect(infoText).not.toContain('super-secret-admin-cred');
    expect(infoText).not.toContain('console-pass-123');
    expect(JSON.parse(infoText)).toMatchObject({
      coworkerdConfigured: true,
      authRequired: true,
      readOnly: false
    });

    const unauthRes = await fetch(`${baseUrl}/api/coworkerd/status`);
    expect(unauthRes.status).toBe(401);

    const authRes = await fetch(`${baseUrl}/api/coworkerd/status`, {
      headers: { Authorization: 'Bearer console-pass-123' }
    });
    expect(authRes.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledWith(
      'https://coworkerd.internal:8940/v1/status',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer super-secret-admin-cred'
        })
      })
    );
  });

  it('blocks mutations when CONSOLE_READ_ONLY=true', async () => {
    const mockFetch = vi.fn<typeof fetch>(async () => new Response('{}', { status: 200 }));
    const { server, baseUrl } = await startTestServer(
      {
        COWORKERD_API_SERVER_URL: 'http://coworkerd:8940',
        COWORKERD_ADMIN_CREDENTIAL: 'admin-token',
        CONSOLE_READ_ONLY: 'true'
      },
      mockFetch
    );
    servers.push(server);

    const patchRes = await fetch(`${baseUrl}/api/coworkerd/tenants/system/workers/w1`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ limits: { cpuMs: 1000 } })
    });
    expect(patchRes.status).toBe(403);
    expect(await patchRes.json()).toMatchObject({ code: 'READ_ONLY_MODE' });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('follows cursor pagination on /api/coworkerd/tenants?all=1 and guards tenant deletion', async () => {
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes('cursor=page2')) {
        return new Response(JSON.stringify({ tenants: [{ id: 'team-b' }], cursor: '' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (url.includes('/v1/tenants?')) {
        return new Response(JSON.stringify({ tenants: [{ id: 'system' }], cursor: 'page2' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    });

    const { server, baseUrl } = await startTestServer(
      {
        COWORKERD_API_SERVER_URL: 'http://coworkerd:8940',
        COWORKERD_ADMIN_CREDENTIAL: 'admin-token'
      },
      mockFetch
    );
    servers.push(server);

    const listRes = await fetch(`${baseUrl}/api/coworkerd/tenants?all=1`);
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toEqual({
      tenants: [{ id: 'system' }, { id: 'team-b' }],
      cursor: '',
      truncated: false
    });

    // Rejects deleting system reserved default tenant
    const delDefault = await fetch(`${baseUrl}/api/coworkerd/tenants/default`, {
      method: 'DELETE',
      headers: { 'X-Confirm-Tenant-Id': 'default' }
    });
    expect(delDefault.status).toBe(400);

    // Rejects deleting tenant without matching confirmation header
    const delMissingConfirm = await fetch(`${baseUrl}/api/coworkerd/tenants/team-b`, {
      method: 'DELETE'
    });
    expect(delMissingConfirm.status).toBe(400);
    expect(await delMissingConfirm.json()).toMatchObject({ code: 'CONFIRMATION_REQUIRED' });

    // Succeeds with confirmation header
    const delOk = await fetch(`${baseUrl}/api/coworkerd/tenants/team-b`, {
      method: 'DELETE',
      headers: { 'X-Confirm-Tenant-Id': 'team-b' }
    });
    expect(delOk.status).toBe(200);
  });

  it('relays SSE worker logs with no-buffering headers and rejects unknown API routes', async () => {
    const encoder = new TextEncoder();
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes('/logs?')) {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(
              encoder.encode('data: {"nodeId":"n0","level":"log","message":"hello"}\n\n')
            );
            controller.close();
          }
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' }
        });
      }
      throw new Error('ECONNREFUSED');
    });

    const { server, baseUrl } = await startTestServer(
      {
        COWORKERD_API_SERVER_URL: 'http://coworkerd:8940',
        COWORKERD_ADMIN_CREDENTIAL: 'admin-token'
      },
      mockFetch
    );
    servers.push(server);

    const sseRes = await fetch(
      `${baseUrl}/api/coworkerd/tenants/system/workers/fg-123/logs?follow=1&limit=50`
    );
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    expect(sseRes.headers.get('x-accel-buffering')).toBe('no');
    expect(await sseRes.text()).toContain('"message":"hello"');

    const unknownRes = await fetch(`${baseUrl}/api/plugin-server/metrics`);
    expect(unknownRes.status).toBe(404);
  });

  it('normalizes same-tenant workerId prefix and rejects cross-tenant or traversal workerIds', async () => {
    const encoder = new TextEncoder();
    const mockFetch = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.endsWith('/v1/tenants/system/workers/fg-123')) {
        return new Response(JSON.stringify({ workerId: 'system/fg-123', valid: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (url.includes('/v1/tenants/system/workers/fg-123/logs?')) {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode('data: {"level":"log","message":"ok"}\n\n'));
            controller.close();
          }
        });
        return new Response(stream, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' }
        });
      }
      return new Response(JSON.stringify({ code: 'NOT_FOUND', url }), {
        status: 404,
        headers: { 'content-type': 'application/json' }
      });
    });

    const { server, baseUrl } = await startTestServer(
      {
        COWORKERD_API_SERVER_URL: 'http://coworkerd:8940',
        COWORKERD_ADMIN_CREDENTIAL: 'admin-token'
      },
      mockFetch
    );
    servers.push(server);

    const detailRes = await fetch(`${baseUrl}/api/coworkerd/tenants/system/workers/system%2Ffg-123`);
    expect(detailRes.status).toBe(200);
    expect(await detailRes.json()).toEqual({ workerId: 'system/fg-123', valid: true });

    const logsRes = await fetch(
      `${baseUrl}/api/coworkerd/tenants/system/workers/system%2Ffg-123/logs?follow=1`
    );
    expect(logsRes.status).toBe(200);
    expect(await logsRes.text()).toContain('"message":"ok"');

    const crossTenantRes = await fetch(`${baseUrl}/api/coworkerd/tenants/system/workers/other%2Ffg-123`);
    expect(crossTenantRes.status).toBe(400);
    expect(await crossTenantRes.json()).toMatchObject({ code: 'INVALID_REQUEST', reason: 'Invalid workerId' });

    const traversalRes = await fetch(`${baseUrl}/api/coworkerd/tenants/system/workers/..%2Ffg-123`);
    expect(traversalRes.status).toBe(400);
    expect(await traversalRes.json()).toMatchObject({ code: 'INVALID_REQUEST', reason: 'Invalid workerId' });
  });

  it('blocks cross-site and simple-request CSRF POST mutations when CONSOLE_AUTH_TOKEN is unset', async () => {
    const mockFetch = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    );
    const { server, baseUrl } = await startTestServer(
      {
        COWORKERD_API_SERVER_URL: 'http://coworkerd:8940',
        COWORKERD_ADMIN_CREDENTIAL: 'admin-token'
      },
      mockFetch
    );
    servers.push(server);

    const crossSite = await fetch(`${baseUrl}/api/coworkerd/tenants`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'sec-fetch-site': 'cross-site'
      },
      body: JSON.stringify({ tenantId: 'evil' })
    });
    expect(crossSite.status).toBe(403);
    expect(await crossSite.json()).toMatchObject({ code: 'CSRF_REJECTED' });

    const badOrigin = await fetch(`${baseUrl}/api/coworkerd/tenants`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://evil.example'
      },
      body: JSON.stringify({ tenantId: 'evil' })
    });
    expect(badOrigin.status).toBe(403);
    expect(await badOrigin.json()).toMatchObject({ code: 'CSRF_REJECTED' });

    const simplePost = await fetch(`${baseUrl}/api/coworkerd/tenants`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ tenantId: 'evil' })
    });
    expect(simplePost.status).toBe(403);
    expect(await simplePost.json()).toMatchObject({ code: 'CSRF_REJECTED' });

    const nonJsonWithHeader = await fetch(`${baseUrl}/api/coworkerd/tenants`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'x-console-request': '1' },
      body: JSON.stringify({ tenantId: 'evil' })
    });
    expect(nonJsonWithHeader.status).toBe(415);
    expect(await nonJsonWithHeader.json()).toMatchObject({ code: 'UNSUPPORTED_MEDIA_TYPE' });
    expect(mockFetch).not.toHaveBeenCalled();

    const sameOriginOk = await fetch(`${baseUrl}/api/coworkerd/tenants`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: baseUrl,
        'x-console-request': '1'
      },
      body: JSON.stringify({ tenantId: 'team-ok' })
    });
    expect(sameOriginOk.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
