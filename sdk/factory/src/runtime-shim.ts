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
      let responseResolved = false;
      let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
      const pendingFrames: string[] = [];

      let resolveResponse!: (response: Response) => void;
      let rejectResponse!: (reason?: unknown) => void;
      const responsePromise = new Promise<Response>((resolve, reject) => {
        resolveResponse = resolve;
        rejectResponse = reject;
      });

      const onAbort = () => {
        if (closed) return;
        closed = true;
        cancellation.abort(request.signal.reason);
        if (!responseResolved) {
          responseResolved = true;
          rejectResponse(request.signal.reason ?? new Error('Request aborted'));
          return;
        }
        if (streamController) {
          streamController.error(request.signal.reason);
        }
      };

      const startStreamingResponse = () => {
        if (responseResolved || closed) return;
        responseResolved = true;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            while (pendingFrames.length > 0 && !closed && !signal.aborted) {
              controller.enqueue(encoder.encode(pendingFrames.shift()!));
            }
          },
          cancel(reason) {
            closed = true;
            request.signal.removeEventListener('abort', onAbort);
            cancellation.abort(reason);
          }
        });
        resolveResponse(
          new Response(body, {
            headers: { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' }
          })
        );
      };

      const send = (frame: unknown) => {
        if (closed || signal.aborted) return;
        const encoded = `${JSON.stringify(frame)}\n`;
        if (streamController) {
          streamController.enqueue(encoder.encode(encoded));
        } else {
          pendingFrames.push(encoded);
        }
      };

      request.signal.addEventListener('abort', onAbort, { once: true });
      if (request.signal.aborted) {
        onAbort();
        return responsePromise;
      }

      void (async () => {
        try {
          const result = await run((message) => {
            send({ event: 'chunk', data: { type: 'stream', data: message } });
            if (!responseResolved) {
              startStreamingResponse();
            }
          });
          send({ event: 'chunk', data: { type: 'response', data: result } });
        } catch (error) {
          const message = moderationMode
            ? getErrText(error, 'Unknown error during moderation')
            : formatSafeToolError(
                error,
                payload.secrets,
                request.headers.get('x-fastgpt-invoke-token') ?? ''
              );
          // Preserve ToolFactory/ModerationFactory business-error message shapes without leaking tool secrets.
          send({ event: 'chunk', data: { type: 'error', data: message } });
        } finally {
          request.signal.removeEventListener('abort', onAbort);
          send({ event: 'end' });
          if (!responseResolved && !closed) {
            responseResolved = true;
            closed = true;
            resolveResponse(
              new Response(pendingFrames.join(''), {
                status: 200,
                headers: { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store' }
              })
            );
          } else if (!closed && streamController) {
            closed = true;
            streamController.close();
          }
          cancellation.abort();
        }
      })();

      return responsePromise;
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

function formatSafeToolError(error: unknown, secrets: unknown, invokeToken: string): string {
  let message = getErrText(error, 'Tool execution failed');
  const sensitiveValues = new Set<string>();
  const collectSecrets = (value: unknown) => {
    if (typeof value === 'string') {
      if (value.length >= 3) {
        sensitiveValues.add(value);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        collectSecrets(item);
      }
      return;
    }
    if (isRecord(value)) {
      for (const nested of Object.values(value)) {
        collectSecrets(nested);
      }
    }
  };
  collectSecrets(secrets);
  if (invokeToken.length >= 3) {
    sensitiveValues.add(invokeToken);
  }
  const sorted = [...sensitiveValues].sort((a, b) => b.length - a.length);
  for (const secret of sorted) {
    if (message.includes(secret)) {
      message = message.split(secret).join('[REDACTED]');
    }
  }
  return message.length > 2000 ? `${message.slice(0, 2000)}...` : message;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
