import { ToolContract } from '@interface-adapter/contracts/route/tool.contract';

import { type PluginStreamMessageType } from '@domain/value-objects/plugin-stream.vo';
import { makeToolDetailUC, type ToolDetailUCDeps } from '@usecase/tool/tool-detail.uc';
import { makeToolListUC, type ToolListUCDeps } from '@usecase/tool/tool-list.uc';
import { makeToolRunUC, type ToolRunUCDeps } from '@usecase/tool/tool-run.uc';
import { ErrorCode } from '@infrastructure/errors/error.registry';
import { createRoute } from '@infrastructure/hono/utils/response';
import { createOpenAPIHono, R } from '@infrastructure/hono/utils/response';
import { getErrText } from '@shared/utils/err';

export type ToolRouteDeps = ToolRunUCDeps & ToolListUCDeps & ToolDetailUCDeps;

// PlugininstallUC
export const makeToolRoute = (deps: ToolRouteDeps) => {
  const route = createOpenAPIHono();

  route.openapi(
    createRoute({
      ...ToolContract.Get.meta,
      request: {
        query: ToolContract.Get.request
      },
      responses: {
        200: {
          description: 'HTTP 200 response',
          content: {
            'application/json': {
              schema: ToolContract.Get.response[200]
            }
          }
        },
        404: {
          description: 'HTTP 404 response',
          content: {
            'application/json': {
              schema: ToolContract.Get.response[404]
            }
          }
        }
      }
    }),
    async (c) => {
      const toolDetailUC = makeToolDetailUC(deps);
      const query = c.req.valid('query');
      const [result, err] = await toolDetailUC(query);

      if (err) {
        return R.fail(c, 404, err.error);
      }

      return R.success(c, result);
    }
  );

  route.openapi(
    createRoute({
      ...ToolContract.List.meta,
      request: {
        query: ToolContract.List.request
      },
      responses: {
        200: {
          description: 'HTTP 200 response',
          content: {
            'application/json': {
              schema: ToolContract.List.response[200]
            }
          }
        },
        500: {
          description: 'HTTP 500 response',
          content: {
            'application/json': {
              schema: ToolContract.List.response[500]
            }
          }
        }
      }
    }),
    async (c) => {
      const toolListUC = makeToolListUC(deps);
      const query = c.req.valid('query');
      const [result, err] = await toolListUC(query);

      if (err) {
        return R.fail(c, 500, err.error);
      }

      return R.success(c, result);
    }
  );

  route.openapi(
    createRoute({
      ...ToolContract.RunStream.meta,
      request: {
        body: {
          content: {
            'application/json': {
              schema: ToolContract.RunStream.request
            }
          }
        }
      },
      responses: {
        200: {
          description: 'HTTP 200 response',
          content: {
            'text/event-stream': {
              schema: ToolContract.RunStream.response[200]
            }
          }
        },
        400: {
          description: 'HTTP 400 response',
          content: {
            'application/json': {
              schema: ToolContract.RunStream.response[400]
            }
          }
        }
      }
    }),
    async (c) => {
      const encoder = new TextEncoder();
      const body = c.req.valid('json');
      const abortController = new AbortController();
      const requestSignal = c.req.raw.signal;
      let streamClosed = false;

      const onRequestAbort = () => {
        if (!abortController.signal.aborted) {
          abortController.abort(requestSignal?.reason);
        }
      };

      if (requestSignal?.aborted) {
        onRequestAbort();
      } else {
        requestSignal?.addEventListener('abort', onRequestAbort, { once: true });
      }

      const cleanupAbortListener = () => {
        requestSignal?.removeEventListener('abort', onRequestAbort);
      };

      const uc = makeToolRunUC(deps);
      const [result, err] = await uc(body, { signal: abortController.signal });
      if (err) {
        cleanupAbortListener();
        return R.fail(c, 400, err.error);
      }

      const onStreamAbort = () => {
        result.close();
      };
      if (abortController.signal.aborted) {
        onStreamAbort();
      } else {
        abortController.signal.addEventListener('abort', onStreamAbort, { once: true });
      }

      const cleanupAll = () => {
        cleanupAbortListener();
        abortController.signal.removeEventListener('abort', onStreamAbort);
      };

      const stream = new ReadableStream<Uint8Array>({
        start: async (controller) => {
          const safeEnqueue = (chunk: Uint8Array) => {
            if (streamClosed || abortController.signal.aborted) {
              return;
            }
            controller.enqueue(chunk);
          };

          try {
            await result.consume(async (message) => {
              if (streamClosed || abortController.signal.aborted) {
                return;
              }
              if (message.type === 'error') {
                deps.logger.debug('Tool Returned Error', {
                  message: message.data,
                  data: {
                    pluginId: body.pluginId,
                    source: body.source ?? 'system',
                    ...(body.version ? { version: body.version } : {}),
                    ...(body.childId ? { childId: body.childId } : {}),
                    input: body.input
                  }
                });
              }
              safeEnqueue(encoder.encode(`${JSON.stringify(message)}\n\n`));
            });
          } catch (streamErr) {
            if (!streamClosed && !abortController.signal.aborted) {
              const errorMessage: PluginStreamMessageType = {
                type: 'error',
                data: getErrText(streamErr, 'Tool stream failed')
              };
              deps.logger.error('Tool Stream Consume Error', {
                code: ErrorCode.pluginInvokeFailed,
                error: streamErr,
                data: {
                  pluginId: body.pluginId,
                  source: body.source ?? 'system',
                  ...(body.version ? { version: body.version } : {}),
                  ...(body.childId ? { childId: body.childId } : {}),
                  input: body.input
                }
              });
              safeEnqueue(encoder.encode(`${JSON.stringify(errorMessage)}\n\n`));
            }
          } finally {
            cleanupAll();
            if (!streamClosed) {
              streamClosed = true;
              controller.close();
            }
          }
        },
        cancel: () => {
          streamClosed = true;
          cleanupAll();
          if (!abortController.signal.aborted) {
            abortController.abort();
          }
          result.close();
        }
      });

      return new Response(stream, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive'
        }
      });
    }
  );

  return route;
};
