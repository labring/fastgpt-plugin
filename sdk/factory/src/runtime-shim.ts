import type { PluginStreamAnswerType } from '@domain/value-objects/plugin-stream.vo';
import type { PluginRuntimeSystemVarType } from '@domain/value-objects/system-var.vo';
import { getErrText } from '@shared/utils/err';

import { HttpInvokeClient } from './http-invoke.client';
import type { DefinedModerationFactory } from './moderation-definition';
import type { DefinedToolFactory } from './tool-definition';

export type WorkerRuntimeOptions = {
  /** Trusted deployment configuration; never taken from an invocation payload. */
  invokeGatewayUrl: string;
  fetch?: typeof fetch;
};

type WorkerToolPlugin = Pick<DefinedToolFactory, 'getToolHandler' | 'getSecretSchema'> &
  Partial<Pick<DefinedToolFactory, 'getLifecycle' | 'getPluginType'>>;

type WorkerModerationPlugin = Pick<
  DefinedModerationFactory,
  | 'getPluginType'
  | 'getProvider'
  | 'getSecretSchema'
  | 'getCheckInputSchema'
  | 'getResultSchema'
> &
  Partial<Pick<DefinedModerationFactory, 'getLifecycle' | 'hasSecretSchema'>>;

function isModerationPlugin(
  plugin: WorkerToolPlugin | WorkerModerationPlugin
): plugin is WorkerModerationPlugin {
  return plugin.getPluginType?.() === 'moderation';
}

/** Adapts portable tool or moderation factories without loading IPC or Node stream implementations. */
export function createWorkerRuntime(
  plugin: WorkerToolPlugin | WorkerModerationPlugin,
  options: WorkerRuntimeOptions
) {
  let appState: unknown = undefined;
  let startupCompleted = false;
  let startupPromise: Promise<unknown> | undefined;
  let shutdownPromise: Promise<void> | undefined;
  const moderationMode = isModerationPlugin(plugin);
  const expectedEvent = moderationMode ? 'check' : 'run';

  const ensureStarted = async (): Promise<unknown> => {
    if (startupCompleted) {
      return appState;
    }
    if (!startupPromise) {
      const startup = plugin.getLifecycle?.().startup;
      startupPromise = Promise.resolve()
        .then(() => (startup ? startup() : undefined))
        .then((state) => {
          appState = state;
          startupCompleted = true;
          return state;
        })
        .catch((error) => {
          startupPromise = undefined;
          throw error;
        });
    }
    return startupPromise;
  };

  return {
    async shutdown(): Promise<void> {
      if (shutdownPromise) {
        return shutdownPromise;
      }
      shutdownPromise = (async () => {
        const shutdown = plugin.getLifecycle?.().shutdown;
        if (!startupCompleted || !shutdown) {
          return;
        }
        await shutdown(appState as never);
      })();
      return shutdownPromise;
    },

    async fetch(request: Request): Promise<Response> {
      if (request.method !== 'POST') {
        return Response.json({ code: 'METHOD_NOT_ALLOWED' }, { status: 405, headers: { Allow: 'POST' } });
      }
      if (!new URL(request.url).pathname.endsWith(`/${expectedEvent}`)) {
        return Response.json({ code: 'EVENT_NOT_SUPPORTED' }, { status: 404 });
      }

      let payload: Record<string, unknown>;
      let identity: { tenantId: string; pluginId: string };
      try {
        identity = resolveWorkerIdentity(request.url, expectedEvent);
        const logicalPluginId = request.headers.get('x-fastgpt-plugin-id');
        if (logicalPluginId) identity.pluginId = decodeURIComponent(logicalPluginId);
        const body: unknown = await request.json();
        if (!isRecord(body) || !isRecord(body.payload)) throw new Error('Invalid request payload');
        payload = body.payload;
        if (!moderationMode && payload.childId !== undefined && typeof payload.childId !== 'string') {
          throw new Error('Invalid childId');
        }
        if (!isRecord(payload.input) || !isRecord(payload.systemVar)) {
          throw new Error('Invalid plugin input or system variables');
        }
      } catch {
        return Response.json({ code: 'INVALID_REQUEST' }, { status: 400 });
      }

      const handler = moderationMode
        ? undefined
        : payload.childId === undefined
          ? plugin.getToolHandler()
          : plugin.getToolHandler(payload.childId as string);
      if (!moderationMode && !handler) {
        return Response.json({ code: 'TOOL_NOT_FOUND' }, { status: 404 });
      }

      let resolvedAppState: unknown;
      try {
        resolvedAppState = await ensureStarted();
      } catch (error) {
        return Response.json(
          {
            code: 'PLUGIN_STARTUP_FAILED',
            reason: getErrText(error, 'Plugin startup failed')
          },
          { status: 500 }
        );
      }

      const { tenantId, pluginId } = identity;
      const runtimeSystemVar = stripControlPlaneSystemVar(payload.systemVar);
      const cancellation = new AbortController();
      const signal = AbortSignal.any([request.signal, cancellation.signal]);
      const invoke = new HttpInvokeClient({
        gatewayUrl: options.invokeGatewayUrl,
        token: request.headers.get('x-fastgpt-invoke-token') ?? '',
        invocationId: request.headers.get('x-fastgpt-invocation-id') ?? '',
        tenantId,
        pluginId,
        signal,
        fetch: options.fetch
      });
      const run = async (streamResponse: (message: PluginStreamAnswerType) => void) => {
        signal.throwIfAborted();
        if (moderationMode) {
          const provider = plugin.getProvider();
          const input = await plugin.getCheckInputSchema().parseAsync(payload.input);
          const secrets = plugin.hasSecretSchema?.()
            ? ((await plugin.getSecretSchema().parseAsync(payload.secrets ?? {})) as Record<
                string,
                unknown
              >)
            : isRecord(payload.secrets)
              ? payload.secrets
              : {};
          const raw = await provider.check(input, {
            secrets,
            systemVar: runtimeSystemVar,
            invoke,
            appState: resolvedAppState,
            moderationError: (message) => ({
              verdict: 'error',
              hits: [],
              errorMessage: message
            })
          });
          signal.throwIfAborted();
          const keywords = [...new Set(raw.hits.flatMap((hit) => hit.keywords ?? []))];
          return plugin.getResultSchema().parseAsync({
            ...raw,
            keywords,
            provider: provider.name
          });
        }

        const input = await handler!.inputSchema.parseAsync(payload.input);
        const secrets = await plugin.getSecretSchema().parseAsync(payload.secrets ?? {});
        const result = await handler!.handler(input, {
          systemVar: runtimeSystemVar,
          secrets,
          invoke,
          streamResponse,
          signal,
          appState: resolvedAppState
        });
        signal.throwIfAborted();
        return handler!.outputSchema.parseAsync(result);
      };

      if (request.headers.get('Accept') !== 'application/x-ndjson') {
        try {
          return Response.json(await run(() => {}));
        } catch {
          return Response.json({ code: 'EXECUTION_FAILED' }, { status: 500 });
        } finally {
          cancellation.abort();
        }
      }

      const encoder = new TextEncoder();
      let closed = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const onAbort = () => {
            if (!closed) {
              closed = true;
              controller.error(request.signal.reason);
            }
          };
          request.signal.addEventListener('abort', onAbort, { once: true });
          if (request.signal.aborted) onAbort();
          const send = (frame: unknown) => {
            if (!closed && !signal.aborted) {
              controller.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`));
            }
          };
          void (async () => {
            try {
              const result = await run((message) => {
                send({ event: 'chunk', data: { type: 'stream', data: message } });
              });
              send({ event: 'chunk', data: { type: 'response', data: result } });
            } catch (error) {
              const message = moderationMode
                ? getErrText(error, 'Unknown error during moderation')
                : 'Tool execution failed';
              // Preserve ToolFactory/ModerationFactory business-error message shapes without leaking tool secrets.
              send({ event: 'chunk', data: { type: 'error', data: message } });
            } finally {
              request.signal.removeEventListener('abort', onAbort);
              send({ event: 'end' });
              if (!closed) {
                closed = true;
                controller.close();
              }
              cancellation.abort();
            }
          })();
        },
        cancel(reason) {
          closed = true;
          cancellation.abort(reason);
        }
      });
      return new Response(body, {
        headers: { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' }
      });
    }
  };
}

/** Produces the ES module entry used by the build pipeline in the next task. */
export function generateWorkerEntry(pluginModule: string, options: WorkerRuntimeOptions): string {
  return [
    `import plugin from ${JSON.stringify(pluginModule)};`,
    'import { createWorkerRuntime } from "@fastgpt-plugin/sdk-factory/runtime-shim";',
    `export default createWorkerRuntime(plugin, ${JSON.stringify({ invokeGatewayUrl: options.invokeGatewayUrl })});`,
    ''
  ].join('\n');
}

function resolveWorkerIdentity(
  requestUrl: string,
  eventName: 'run' | 'check'
): { tenantId: string; pluginId: string } {
  const segments = new URL(requestUrl).pathname.split('/').filter(Boolean);
  const eventIndex = segments.lastIndexOf(eventName);
  const tenantId = segments[eventIndex - 2];
  const pluginId = segments[eventIndex - 1];
  if (eventIndex < 2 || !tenantId || !pluginId) {
    throw new Error('Worker request path must include tenant and plugin identity');
  }
  return { tenantId: decodeURIComponent(tenantId), pluginId: decodeURIComponent(pluginId) };
}

function stripControlPlaneSystemVar(
  systemVar: Record<string, unknown>
): PluginRuntimeSystemVarType {
  const copy: Record<string, unknown> = { ...systemVar };
  delete copy.invokeToken;
  delete copy.teamId;
  return copy as PluginRuntimeSystemVarType;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
