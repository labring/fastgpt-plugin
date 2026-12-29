import { describe, expect, it, vi } from 'vitest';
import z from 'zod';

import { CoworkerdIngressInvoker } from '@infrastructure/plugin/plugin-runtime/drivers/coworkerd/ingress-invoker';

import { HttpInvokeClient } from './http-invoke.client';
import { createToolHandler, defineModeration, defineModerationManifest, defineTool, defineToolSet } from './index';
import { createWorkerRuntime, generateWorkerEntry } from './runtime-shim';

const manifest = {
  pluginId: 'worker-test',
  version: '1.0.0',
  name: { en: 'Test', 'zh-CN': '测试' },
  description: { en: 'Test', 'zh-CN': '测试' },
  versionDescription: { en: 'Test', 'zh-CN': '测试' },
  tags: ['tools'] as ['tools']
};
const options = { invokeGatewayUrl: 'https://host.internal/invoke' };
const userInfo = { username: 'alice', orgs: [], groups: [] };

function request(input: unknown = {}, stream = false, extra: Record<string, unknown> = {}) {
  return new Request('https://worker/system/test/run', {
    method: 'POST',
    headers: {
      Accept: stream ? 'application/x-ndjson' : 'application/json',
      'x-fastgpt-invoke-token': 'scoped-token',
      'x-fastgpt-invocation-id': 'invoke-1'
    },
    body: JSON.stringify({ payload: { input, systemVar: {}, ...extra } })
  });
}

function fixture() {
  return defineTool({
    manifest,
    handler: createToolHandler({
      inputSchema: z.object({ name: z.string().trim() }),
      outputSchema: z.object({ greeting: z.string() }),
      secretSchema: z.object({ prefix: z.string() }),
      handler: async (input, ctx) => {
        ctx.streamResponse({ type: 'answer', content: input.name });
        return { greeting: `${ctx.secrets?.prefix} ${input.name}` };
      }
    })
  });
}

describe('Worker runtime shim', () => {
  it('runs a real SDK factory with input, secret and output schema transformations', async () => {
    const runtime = createWorkerRuntime(fixture(), options);
    const response = await runtime.fetch(request({ name: '  Alice  ' }, false, { secrets: { prefix: 'Hi' } }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ greeting: 'Hi Alice' });
  });

  it('round-trips streaming messages through the ingress invoker before the handler completes', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const tool = defineTool({
      manifest,
      handler: createToolHandler({
        inputSchema: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        handler: async (_, ctx) => {
          ctx.streamResponse({ type: 'answer', content: 'first' });
          await gate;
          return { ok: true };
        }
      })
    });
    const runtime = createWorkerRuntime(tool, options);
    const invoker = new CoworkerdIngressInvoker({
      ingressUrl: 'https://worker',
      requestTimeoutMs: 1000,
      fetch: async (url, init) => runtime.fetch(new Request(String(url), init))
    });
    const [stream, error] = await invoker.invoke<unknown, true>({
      tenantId: 'system', workerId: 'test', eventName: 'run',
      payload: { input: {}, systemVar: {} }, returnStream: true
    });
    expect(error).toBeNull();
    const messages: unknown[] = [];
    await stream!.consume((message) => { messages.push(message); finish(); });
    expect(messages).toEqual([
      { type: 'stream', data: { type: 'answer', content: 'first' } },
      { type: 'response', data: { ok: true } }
    ]);
  });

  it('selects a toolset child', async () => {
    const tool = defineToolSet({
      manifest,
      children: [{
        id: 'child', name: manifest.name, description: manifest.description,
        handler: createToolHandler({
          inputSchema: z.object({}), outputSchema: z.object({ ok: z.boolean() }),
          handler: async () => ({ ok: true })
        })
      }]
    });
    const runtime = createWorkerRuntime(tool, options);
    expect(await (await runtime.fetch(request({}, false, { childId: 'child' }))).json()).toEqual({ ok: true });
    expect((await runtime.fetch(request({}, false, { childId: 'missing' }))).status).toBe(404);
  });

  it.each([false, true])('reports validation errors without exposing secrets (stream=%s)', async (stream) => {
    const runtime = createWorkerRuntime(fixture(), options);
    const response = await runtime.fetch(request({ name: 123 }, stream, { secrets: { prefix: 'SECRET' } }));
    const text = await response.text();
    expect(text).not.toContain('SECRET');
    expect(text).not.toContain('greeting');
    if (stream) {
      const frames = text.trim().split('\n').map((line) => JSON.parse(line));
      expect(frames).toHaveLength(2);
      expect(frames[0].event).toBe('chunk');
      expect(frames[0].data.type).toBe('error');
      expect(typeof frames[0].data.data).toBe('string');
      expect(frames[0].data.data.length).toBeGreaterThan(0);
      expect(frames[1]).toEqual({ event: 'end' });
    } else expect(response.status).toBe(500);
  });

  it('surfaces sanitized tool errors in NDJSON stream and redacts secrets and invoke tokens', async () => {
    const tool = defineTool({
      manifest,
      handler: createToolHandler({
        inputSchema: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        secretSchema: z.object({ apiKey: z.string(), nested: z.object({ password: z.string() }) }),
        handler: async (_input, ctx) => {
          throw new Error(
            `EGRESS_DENIED: upstream auth failed with key=${ctx.secrets?.apiKey} pass=${ctx.secrets?.nested.password} tok=scoped-token`
          );
        }
      })
    });
    const runtime = createWorkerRuntime(tool, options);
    const response = await runtime.fetch(
      request({}, true, { secrets: { apiKey: 'super-secret-key', nested: { password: 'db-password-999' } } })
    );
    expect(response.status).toBe(200);
    const frames = (await response.text()).trim().split('\n').map((line) => JSON.parse(line));
    expect(frames).toEqual([
      {
        event: 'chunk',
        data: {
          type: 'error',
          data: 'EGRESS_DENIED: upstream auth failed with key=[REDACTED] pass=[REDACTED] tok=[REDACTED]'
        }
      },
      { event: 'end' }
    ]);
  });

  it('defers NDJSON response resolution until handler finishes when no stream chunk is emitted', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const tool = defineTool({
      manifest,
      handler: createToolHandler({
        inputSchema: z.object({}),
        outputSchema: z.object({ done: z.boolean() }),
        handler: async () => {
          await gate;
          return { done: true };
        }
      })
    });
    const runtime = createWorkerRuntime(tool, options);
    let resolved = false;
    const responsePromise = runtime.fetch(request({}, true)).then((res) => {
      resolved = true;
      return res;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(resolved).toBe(false);
    finish();
    const response = await responsePromise;
    expect(resolved).toBe(true);
    expect(response.status).toBe(200);
    expect((await response.text()).trim().split('\n').map((line) => JSON.parse(line))).toEqual([
      { event: 'chunk', data: { type: 'response', data: { done: true } } },
      { event: 'end' }
    ]);
  });

  it('rejects invalid HTTP requests before calling a handler', async () => {
    const runtime = createWorkerRuntime(fixture(), options);
    expect((await runtime.fetch(new Request('https://worker/run'))).status).toBe(405);
    expect((await runtime.fetch(new Request('https://worker/other', { method: 'POST' }))).status).toBe(404);
    expect((await runtime.fetch(new Request('https://worker/run', { method: 'POST', body: 'bad json' }))).status).toBe(400);
    expect((await runtime.fetch(request(null))).status).toBe(400);
  });

  it('keeps concurrent reverse-invoke tokens separate and expires clients after execution', async () => {
    const hostFetch = vi.fn<typeof fetch>(async (_url, init) => {
      await Promise.resolve();
      return Response.json([{ ...userInfo, username: new Headers(init?.headers).get('Authorization') }, null]);
    });
    const clients: Array<Pick<HttpInvokeClient, 'userInfo'>> = [];
    const tool = defineTool({
      manifest,
      handler: createToolHandler({
        inputSchema: z.object({}), outputSchema: z.object({ username: z.string() }),
        handler: async (_, ctx) => {
          clients.push(ctx.invoke);
          const [user, error] = await ctx.invoke.userInfo();
          if (error) throw error.error;
          return { username: user.username };
        }
      })
    });
    const runtime = createWorkerRuntime(tool, { ...options, fetch: hostFetch });
    const a = request();
    const b = request();
    a.headers.set('x-fastgpt-invoke-token', 'A');
    b.headers.set('x-fastgpt-invoke-token', 'B');
    const results = await Promise.all([runtime.fetch(a), runtime.fetch(b)]);
    expect(await Promise.all(results.map((response) => response.json()))).toEqual([
      { username: 'Bearer A' }, { username: 'Bearer B' }
    ]);
    for (const [, init] of hostFetch.mock.calls) expect(init?.signal?.aborted).toBe(true);
    expect(clients).toHaveLength(2);
    expect((await clients[0].userInfo())[1]).not.toBeNull();
    expect(hostFetch).toHaveBeenCalledTimes(2);
  });

  it('uses the logical plugin ID for reverse scope when the physical Worker is version-addressed', async () => {
    const hostFetch = vi.fn<typeof fetch>(async () => Response.json([userInfo, null]));
    const tool = defineTool({ manifest, handler: createToolHandler({
      inputSchema: z.object({}), outputSchema: z.object({ ok: z.boolean() }),
      handler: async (_, ctx) => { await ctx.invoke.userInfo(); return { ok: true }; }
    }) });
    const req = new Request('https://worker/system/fg-immutablehash/run', {
      method: 'POST', headers: { 'x-fastgpt-plugin-id': encodeURIComponent('Logical_Plugin'), 'x-fastgpt-invoke-token': 'scoped', 'x-fastgpt-invocation-id': 'i' },
      body: JSON.stringify({ payload: { input: {}, systemVar: {} } })
    });
    expect((await createWorkerRuntime(tool, { ...options, fetch: hostFetch }).fetch(req)).status).toBe(200);
    expect(new Headers(hostFetch.mock.calls[0][1]?.headers).get('x-fastgpt-plugin-id')).toBe('Logical_Plugin');
    expect(new Headers(hostFetch.mock.calls[0][1]?.headers).get('x-fastgpt-tenant-id')).toBe('system');
  });

  it('cancels pending reverse calls when the output consumer disconnects after streaming starts', async () => {
    let started!: () => void;
    const hostStarted = new Promise<void>((resolve) => { started = resolve; });
    let hostSignal: AbortSignal | null | undefined;
    const hostFetch: typeof fetch = async (_url, init) => {
      hostSignal = init?.signal;
      started();
      return new Promise((_resolve, reject) => {
        hostSignal?.addEventListener('abort', () => reject(hostSignal?.reason), { once: true });
      });
    };
    const tool = defineTool({
      manifest,
      handler: createToolHandler({
        inputSchema: z.object({}), outputSchema: z.object({ ok: z.boolean() }),
        handler: async (_, ctx) => {
          ctx.streamResponse({ type: 'answer', content: 'starting' });
          await ctx.invoke.userInfo();
          return { ok: true };
        }
      })
    });
    const runtime = createWorkerRuntime(tool, { ...options, fetch: hostFetch });
    const response = await runtime.fetch(request({}, true));
    await hostStarted;
    await response.body!.cancel();
    expect(hostSignal?.aborted).toBe(true);
  });

  it('rejects fetch and aborts pending reverse calls when request aborts before any stream chunk', async () => {
    let started!: () => void;
    const hostStarted = new Promise<void>((resolve) => { started = resolve; });
    let hostSignal: AbortSignal | null | undefined;
    const hostFetch: typeof fetch = async (_url, init) => {
      hostSignal = init?.signal;
      started();
      return new Promise((_resolve, reject) => {
        hostSignal?.addEventListener('abort', () => reject(hostSignal?.reason), { once: true });
      });
    };
    const tool = defineTool({
      manifest,
      handler: createToolHandler({
        inputSchema: z.object({}), outputSchema: z.object({ ok: z.boolean() }),
        handler: async (_, ctx) => {
          await ctx.invoke.userInfo();
          return { ok: true };
        }
      })
    });
    const cancellation = new AbortController();
    const req = new Request(request({}, true), { signal: cancellation.signal });
    const responsePromise = createWorkerRuntime(tool, { ...options, fetch: hostFetch }).fetch(req);
    await hostStarted;
    cancellation.abort(new Error('caller cancelled'));
    await expect(responsePromise).rejects.toThrow('caller cancelled');
    expect(hostSignal?.aborted).toBe(true);
  });

  it('fails the response stream promptly on request abort even if a handler is still waiting', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const tool = defineTool({
      manifest,
      handler: createToolHandler({
        inputSchema: z.object({}), outputSchema: z.object({ ok: z.boolean() }),
        handler: async (_input, ctx) => {
          ctx.streamResponse({ type: 'answer', content: 'started' });
          await gate;
          return { ok: true };
        }
      })
    });
    const cancellation = new AbortController();
    const req = new Request(request({}, true), { signal: cancellation.signal });
    const response = await createWorkerRuntime(tool, options).fetch(req);
    const result = response.text();
    cancellation.abort(new Error('caller cancelled'));
    try {
      await expect(result).rejects.toThrow('caller cancelled');
    } finally {
      finish();
    }
  });

  it('runs startup lazily once per isolate, shares ctx.appState across children, strips systemVar, and runs shutdown once', async () => {
    let startupCalls = 0;
    const shutdownStates: Array<{ token: string; count: number }> = [];
    const seenSystemVars: Array<Record<string, unknown>> = [];

    const tool = defineToolSet({
      manifest,
      startup: async () => {
        startupCalls++;
        await Promise.resolve();
        return { token: 'boot-token', count: startupCalls };
      },
      shutdown: async (appState) => {
        shutdownStates.push({ ...appState });
      },
      children: (createHandler) => [
        {
          id: 'inspect',
          name: manifest.name,
          description: manifest.description,
          handler: createHandler({
            inputSchema: z.object({}),
            outputSchema: z.object({ token: z.string(), count: z.number() }),
            handler: async (_input, ctx) => {
              seenSystemVars.push(ctx.systemVar as unknown as Record<string, unknown>);
              return { token: ctx.appState.token, count: ctx.appState.count };
            }
          })
        },
        {
          id: 'echo',
          name: manifest.name,
          description: manifest.description,
          handler: createHandler({
            inputSchema: z.object({}),
            outputSchema: z.object({ token: z.string(), count: z.number() }),
            handler: async (_input, ctx) => ({ token: ctx.appState.token, count: ctx.appState.count })
          })
        }
      ]
    });

    const runtime = createWorkerRuntime(tool, options);
    // Must not invoke startup during module evaluation / trial load.
    expect(startupCalls).toBe(0);

    const req1 = request({}, false, {
      childId: 'inspect',
      systemVar: {
        invokeToken: 'secret-token',
        teamId: 'team-secret',
        time: '2026-12-21T00:00:00Z'
      }
    });
    const req2 = request({}, false, { childId: 'echo' });

    const [res1, res2] = await Promise.all([runtime.fetch(req1), runtime.fetch(req2)]);
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(await res1.json()).toEqual({ token: 'boot-token', count: 1 });
    expect(await res2.json()).toEqual({ token: 'boot-token', count: 1 });
    expect(startupCalls).toBe(1);

    expect(seenSystemVars[0]).toEqual({ time: '2026-12-21T00:00:00Z' });
    expect(seenSystemVars[0]).not.toHaveProperty('invokeToken');
    expect(seenSystemVars[0]).not.toHaveProperty('teamId');

    await runtime.shutdown();
    await runtime.shutdown();
    expect(shutdownStates).toEqual([{ token: 'boot-token', count: 1 }]);
  });

  it('returns HTTP 500 PLUGIN_STARTUP_FAILED when startup throws and allows subsequent retry', async () => {
    let attempts = 0;
    const tool = defineTool({
      manifest,
      startup: async () => {
        attempts++;
        if (attempts === 1) {
          throw new Error('boom-startup');
        }
        return { ready: true };
      },
      handler: {
        inputSchema: z.object({}),
        outputSchema: z.object({ ready: z.boolean() }),
        handler: async (_input, ctx) => ({ ready: ctx.appState.ready })
      }
    });

    const runtime = createWorkerRuntime(tool, options);
    const failed = await runtime.fetch(request({}, true));
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({
      code: 'PLUGIN_STARTUP_FAILED',
      reason: 'boom-startup'
    });

    const recovered = await runtime.fetch(request({}, false));
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toEqual({ ready: true });
    expect(attempts).toBe(2);
  });

  it('supports moderation check over /check with lifecycle hooks, secret handling, systemVar stripping, and derived keywords', async () => {
    let startupCalls = 0;
    const seenSystemVars: Array<Record<string, unknown>> = [];
    const seenSecrets: Array<Record<string, unknown>> = [];
    const mod = defineModeration({
      manifest: defineModerationManifest({
        pluginId: 'worker-mod',
        version: '1.0.0',
        name: { en: 'Worker Mod', 'zh-CN': 'Worker 审查' },
        description: { en: 'Test moderation', 'zh-CN': '测试审查' },
        versionDescription: { en: 'Initial', 'zh-CN': '初始' },
        meta: { provider: 'mock-mod' }
      }),
      startup: async () => {
        startupCalls++;
        return { blocked: ['bad-word'], count: startupCalls };
      },
      provider: {
        name: 'mock-mod',
        check: async (input, ctx) => {
          seenSystemVars.push(ctx.systemVar as unknown as Record<string, unknown>);
          seenSecrets.push(ctx.secrets);
          if (input.content === 'provider-error') {
            return ctx.moderationError('upstream timeout');
          }
          const matched = ctx.appState.blocked.filter((w) => input.content.includes(w));
          if (matched.length > 0) {
            return {
              verdict: 'block',
              hits: [{ label: 'abuse', providerLabel: 'Abuse', keywords: matched }]
            };
          }
          return { verdict: 'pass', hits: [] };
        }
      }
    });

    const runtime = createWorkerRuntime(mod, options);
    // Rejects /run on a moderation worker
    expect((await runtime.fetch(request({ content: 'hello' }, false))).status).toBe(404);

    const checkReq = (content: string, stream = true) =>
      new Request('https://worker/system/worker-mod/check', {
        method: 'POST',
        headers: {
          Accept: stream ? 'application/x-ndjson' : 'application/json',
          'Content-Type': 'application/json',
          'x-fastgpt-invoke-token': 'scoped',
          'x-fastgpt-invocation-id': 'invoke-mod-1'
        },
        body: JSON.stringify({
          payload: {
            input: { content },
            secrets: { customKey: 'keep-me' },
            systemVar: { invokeToken: 'secret', teamId: 't1', time: '2026-12-21T00:00:00.000Z' }
          }
        })
      });

    const blockedText = await (await runtime.fetch(checkReq('contains bad-word', true))).text();
    const blockedFrames = blockedText.trim().split('\n').map((line) => JSON.parse(line));
    expect(blockedFrames).toEqual([
      {
        event: 'chunk',
        data: {
          type: 'response',
          data: {
            verdict: 'block',
            keywords: ['bad-word'],
            hits: [{ label: 'abuse', providerLabel: 'Abuse', keywords: ['bad-word'] }],
            provider: 'mock-mod'
          }
        }
      },
      { event: 'end' }
    ]);

    const errRes = await runtime.fetch(checkReq('provider-error', false));
    expect(errRes.status).toBe(200);
    expect(await errRes.json()).toEqual({
      verdict: 'error',
      keywords: [],
      hits: [],
      provider: 'mock-mod',
      errorMessage: 'upstream timeout'
    });

    expect(startupCalls).toBe(1);
    expect(seenSecrets).toEqual([{ customKey: 'keep-me' }, { customKey: 'keep-me' }]);
    for (const sv of seenSystemVars) {
      expect('invokeToken' in sv).toBe(false);
      expect('teamId' in sv).toBe(false);
    }
  });

  it('generates a default-exported Worker entry with safely quoted module paths', () => {
    const entry = generateWorkerEntry('./plugin".mjs', options);
    expect(entry).toContain('import plugin from "./plugin\\".mjs"');
    expect(entry).toContain('export default createWorkerRuntime(plugin,');
    expect(entry).toContain('@fastgpt-plugin/sdk-factory/runtime-shim');
  });
});

describe('HTTP reverse-invoke client', () => {
  it('uploads byte arrays and streams without Node imports', async () => {
    const bodies: number[][] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      bodies.push([...new Uint8Array(await new Response(init?.body).arrayBuffer())]);
      expect(new Headers(init?.headers).get('x-fastgpt-file-name')).toBe(encodeURIComponent('文件.txt'));
      return Response.json([{ accessURL: 'https://files/test' }, null]);
    };
    const client = new HttpInvokeClient({
      ...options, gatewayUrl: options.invokeGatewayUrl,
      token: 't', tenantId: 'system', pluginId: 'test', invocationId: 'invoke-1', signal: new AbortController().signal, fetch: mockFetch
    });
    expect((await client.uploadFile({ file: Buffer.from([1, 2]), fileName: '文件.txt' }))[1]).toBeNull();
    const { Readable } = await import('node:stream');
    expect((await client.uploadFile({ file: Readable.from([Buffer.from([3, 4])]), fileName: '文件.txt' }))[1]).toBeNull();
    expect(bodies).toEqual([[1, 2], [3, 4]]);
  });

  it('uses workerd-compatible manual redirects and refuses to follow them with credentials', async () => {
    const hostFetch = vi.fn<typeof fetch>(async (_url, init) => {
      if (init?.redirect === 'error') throw new TypeError('workerd does not implement redirect: error');
      expect(init?.redirect).toBe('manual');
      return new Response(null, { status: 302, headers: { Location: 'https://untrusted.invalid' } });
    });
    const client = new HttpInvokeClient({
      gatewayUrl: options.invokeGatewayUrl, token: 'scoped', tenantId: 'system', pluginId: 'test', invocationId: 'i',
      signal: new AbortController().signal, fetch: hostFetch
    });
    expect((await client.userInfo())[1]).not.toBeNull();
    expect(hostFetch).toHaveBeenCalledTimes(1);
    expect(hostFetch.mock.calls[0][1]?.redirect).toBe('manual');
  });

  it.each([
    () => new Response('denied', { status: 403 }),
    () => Response.json({ unexpected: true }),
    () => Response.json([null, { code: 'DENIED', message: 'sensitive' }])
  ])('returns Result failures for rejected or malformed host responses', async (response) => {
    const client = new HttpInvokeClient({
      gatewayUrl: options.invokeGatewayUrl, token: 't', tenantId: 'system', pluginId: 'test', invocationId: 'invoke-1',
      signal: new AbortController().signal, fetch: async () => response()
    });
    const [result, error] = await client.userInfo();
    expect(result).toBeNull();
    expect(error?.reason.en).toBe('Host reverse invocation failed');
  });
});
