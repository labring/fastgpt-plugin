import { afterEach, describe, expect, it } from 'vitest';
import z from 'zod';

import { InvokeMethodEnum } from '@domain/ports/invoke.port';
import type { PluginStreamMessageType } from '@domain/value-objects/plugin-stream.vo';
import { failureResult } from '@domain/value-objects/result.vo';
import { PluginChannelHostMethod } from '@infrastructure/plugin/plugin-runtime/ports/channel';

import {
  createLocalDebugRuntime,
  setCurrentLocalDebugRuntime
} from '../../../apps/cli/src/debug/runtime';

import {
  createToolHandler,
  defineTool,
  defineToolSet,
  type InputSchemaMetaType,
  type OutputSchemaMetaType,
  type SecretSchemaMetaType,
  ToolMessageContentPartSchema,
  type ToolMessageContentPartType
} from './index';

describe('ToolFactory streaming', () => {
  const previousRuntimeMode = process.env.RUNTIME_MODE;

  afterEach(() => {
    setCurrentLocalDebugRuntime(undefined);
    if (previousRuntimeMode === undefined) {
      delete process.env.RUNTIME_MODE;
    } else {
      process.env.RUNTIME_MODE = previousRuntimeMode;
    }
  });

  it('returns the output stream before the handler completes', async () => {
    const runtime = createLocalDebugRuntime();
    setCurrentLocalDebugRuntime(runtime);
    process.env.RUNTIME_MODE = 'dev';

    let finishHandler!: () => void;
    const handlerCanFinish = new Promise<void>((resolve) => {
      finishHandler = resolve;
    });

    defineTool({
      manifest: {
        pluginId: 'stream-test',
        name: { en: 'Stream Test', 'zh-CN': '流式测试' },
        description: { en: 'Stream Test', 'zh-CN': '流式测试' },
        version: '0.0.1',
        versionDescription: { en: 'Test version', 'zh-CN': '测试版本' },
        tags: ['tools']
      },
      handler: createToolHandler({
        inputSchema: z.object({}),
        outputSchema: z.object({
          ok: z.boolean()
        }),
        handler: async (_input, ctx) => {
          ctx.streamResponse({
            type: 'answer',
            content: 'first chunk'
          });
          await handlerCanFinish;

          return {
            ok: true
          };
        }
      })
    });

    await runtime.waitUntilReady();

    const responsePromise = runtime.invokePlugin<
      {
        input: Record<string, unknown>;
        systemVar: Record<string, unknown>;
      },
      void,
      never,
      PluginStreamMessageType
    >('run', {
      input: {},
      systemVar: {}
    });

    const timedOut = Symbol('timedOut');
    const responseOrTimeout = await Promise.race([responsePromise, delay(50).then(() => timedOut)]);

    try {
      expect(responseOrTimeout).not.toBe(timedOut);
      const response = responseOrTimeout as Awaited<typeof responsePromise>;
      expect(response.output).toBeDefined();

      const messages: PluginStreamMessageType[] = [];
      await response.output!.stream.consume(async (chunk) => {
        messages.push(chunk);
        if (messages.length === 1) {
          finishHandler();
        }
      });

      expect(messages).toEqual([
        {
          type: 'stream',
          data: {
            type: 'answer',
            content: 'first chunk'
          }
        },
        {
          type: 'response',
          data: {
            ok: true
          }
        }
      ]);
    } finally {
      finishHandler();
    }
  });

  it('passes AbortSignal on ctx.signal and aborts it on host.cancel', async () => {
    const runtime = createLocalDebugRuntime();
    setCurrentLocalDebugRuntime(runtime);
    process.env.RUNTIME_MODE = 'dev';

    let capturedSignal: AbortSignal | undefined;
    let abortedObserved = false;

    defineTool({
      manifest: {
        pluginId: 'abort-signal-test',
        name: { en: 'Abort Signal Test', 'zh-CN': '取消信号测试' },
        description: { en: 'Abort Signal Test', 'zh-CN': '取消信号测试' },
        version: '0.0.1',
        versionDescription: { en: 'Test version', 'zh-CN': '测试版本' },
        tags: ['tools']
      },
      handler: createToolHandler({
        inputSchema: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        handler: async (_input, ctx) => {
          capturedSignal = ctx.signal;
          ctx.streamResponse({ type: 'answer', content: 'chunk-0' });

          await new Promise<void>((resolve) => {
            if (ctx.signal?.aborted) {
              abortedObserved = true;
              resolve();
              return;
            }
            ctx.signal?.addEventListener(
              'abort',
              () => {
                abortedObserved = true;
                resolve();
              },
              { once: true }
            );
          });

          // Calling streamResponse after abort must be a safe no-op.
          ctx.streamResponse({ type: 'answer', content: 'late-chunk' });
          return { ok: false };
        }
      })
    });

    await runtime.waitUntilReady();

    const response = await runtime.invokePlugin<
      {
        input: Record<string, unknown>;
        systemVar: Record<string, unknown>;
      },
      void,
      never,
      PluginStreamMessageType
    >(
      'run',
      {
        input: {},
        systemVar: {}
      },
      { id: 'req-abort-signal-test' }
    );

    const messages: PluginStreamMessageType[] = [];
    await response.output!.stream.consume(async (chunk) => {
      messages.push(chunk);
      if (messages.length === 1) {
        await runtime.hostChannel.notify(PluginChannelHostMethod.cancel, {
          requestId: 'req-abort-signal-test',
          reason: 'client_aborted'
        });
      }
    });

    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(true);
    expect(abortedObserved).toBe(true);
    expect(messages).toEqual([
      {
        type: 'stream',
        data: {
          type: 'answer',
          content: 'chunk-0'
        }
      }
    ]);
  });

  it('keeps reverse invocation errors in the tool stream error event', async () => {
    const runtime = createLocalDebugRuntime();
    setCurrentLocalDebugRuntime(runtime);
    process.env.RUNTIME_MODE = 'dev';

    defineTool({
      manifest: {
        pluginId: 'invoke-error-test',
        name: { en: 'Invoke Error Test', 'zh-CN': '反向调用错误测试' },
        description: { en: 'Invoke Error Test', 'zh-CN': '反向调用错误测试' },
        version: '0.0.1',
        versionDescription: { en: 'Test version', 'zh-CN': '测试版本' },
        tags: ['tools']
      },
      handler: createToolHandler({
        inputSchema: z.object({}),
        outputSchema: z.object({
          ok: z.boolean()
        }),
        handler: async (_input, ctx) => {
          const [, err] = await ctx.invoke.userInfo();

          if (err) {
            throw err;
          }

          return {
            ok: true
          };
        }
      })
    });

    runtime.setHostRequestHandler(({ method, args }) => {
      expect(method).toBe(InvokeMethodEnum.userInfo);
      expect(args).toEqual({});

      return failureResult(
        {
          en: 'Host user info failed',
          'zh-CN': '宿主用户信息失败'
        },
        new Error('upstream user info unavailable')
      );
    });

    await runtime.waitUntilReady();

    const response = await runtime.invokePlugin<
      {
        input: Record<string, unknown>;
        systemVar: Record<string, unknown>;
      },
      void,
      never,
      PluginStreamMessageType
    >('run', {
      input: {},
      systemVar: {}
    });

    const messages: PluginStreamMessageType[] = [];
    await response.output!.stream.consume((chunk) => {
      messages.push(chunk);
    });

    expect(messages).toEqual([
      {
        type: 'error',
        data: '获取用户信息失败: 宿主用户信息失败: upstream user info unavailable'
      }
    ]);
  });

  it('keeps uploadFile reverse invocation errors when handlers rethrow err', async () => {
    const runtime = createLocalDebugRuntime();
    setCurrentLocalDebugRuntime(runtime);
    process.env.RUNTIME_MODE = 'dev';

    defineTool({
      manifest: {
        pluginId: 'upload-invoke-error-test',
        name: { en: 'Upload Invoke Error Test', 'zh-CN': '上传反向调用错误测试' },
        description: { en: 'Upload Invoke Error Test', 'zh-CN': '上传反向调用错误测试' },
        version: '0.0.1',
        versionDescription: { en: 'Test version', 'zh-CN': '测试版本' },
        tags: ['tools']
      },
      handler: createToolHandler({
        inputSchema: z.object({}),
        outputSchema: z.object({
          accessURL: z.string()
        }),
        handler: async (_input, ctx) => {
          const [result, err] = await ctx.invoke.uploadFile({
            fileName: 'result.txt',
            contentType: 'text/plain',
            file: Buffer.from('hello', 'utf-8')
          });

          if (err) {
            throw err;
          }
          if (!result) {
            throw new Error('Failed to upload file');
          }

          return {
            accessURL: result.accessURL
          };
        }
      })
    });

    runtime.setHostRequestHandler(({ method }) => {
      expect(method).toBe(InvokeMethodEnum.uploadFile);

      return failureResult(
        {
          en: 'Host upload failed',
          'zh-CN': '宿主上传失败'
        },
        new Error('storage quota exceeded')
      );
    });

    await runtime.waitUntilReady();

    const response = await runtime.invokePlugin<
      {
        input: Record<string, unknown>;
        systemVar: Record<string, unknown>;
      },
      void,
      never,
      PluginStreamMessageType
    >('run', {
      input: {},
      systemVar: {}
    });

    const messages: PluginStreamMessageType[] = [];
    await response.output!.stream.consume((chunk) => {
      messages.push(chunk);
    });

    expect(messages).toEqual([
      {
        type: 'error',
        data: '上传文件失败: 宿主上传失败: storage quota exceeded'
      }
    ]);
  });

  it('consumes StreamData-like output across duplicated package instances', async () => {
    const runtime = createLocalDebugRuntime();
    setCurrentLocalDebugRuntime(runtime);
    process.env.RUNTIME_MODE = 'dev';

    const streamLike = createStreamDataLike<PluginStreamMessageType>();

    runtime.pluginChannel.setRequestHandler(() =>
      runtime.pluginChannel.createReply(undefined, {
        output: streamLike
      })
    );

    const response = await runtime.invokePlugin<
      {
        input: Record<string, unknown>;
        systemVar: Record<string, unknown>;
      },
      void,
      never,
      PluginStreamMessageType
    >('run', {
      input: {},
      systemVar: {}
    });

    streamLike.write({
      type: 'response',
      data: {
        ok: true
      }
    });
    streamLike.end();

    const messages: PluginStreamMessageType[] = [];
    await response.output!.stream.consume((chunk) => {
      messages.push(chunk);
    });

    expect(messages).toEqual([
      {
        type: 'response',
        data: {
          ok: true
        }
      }
    ]);
  });
});

describe('ToolFactory response content parts', () => {
  const previousRuntimeMode = process.env.RUNTIME_MODE;

  afterEach(() => {
    setCurrentLocalDebugRuntime(undefined);
    if (previousRuntimeMode === undefined) {
      delete process.env.RUNTIME_MODE;
    } else {
      process.env.RUNTIME_MODE = previousRuntimeMode;
    }
  });

  it('streams structured content parts in the response data', async () => {
    const runtime = createLocalDebugRuntime();
    setCurrentLocalDebugRuntime(runtime);
    process.env.RUNTIME_MODE = 'dev';

    defineTool({
      manifest: {
        pluginId: 'content-parts-test',
        name: { en: 'Content Parts Test', 'zh-CN': '内容部分测试' },
        description: { en: 'Content Parts Test', 'zh-CN': '内容部分测试' },
        version: '0.0.1',
        versionDescription: { en: 'Test version', 'zh-CN': '测试版本' },
        tags: ['tools']
      },
      handler: createToolHandler({
        inputSchema: z.object({}),
        outputSchema: z.object({
          content: z.array(ToolMessageContentPartSchema)
        }),
        handler: async () => {
          const content: ToolMessageContentPartType[] = [
            { type: 'text', text: 'generated image' },
            { type: 'image_url', image_url: { url: 'https://example.com/a.png' } }
          ];

          return { content };
        }
      })
    });

    await runtime.waitUntilReady();

    const response = await runtime.invokePlugin<
      {
        input: Record<string, unknown>;
        systemVar: Record<string, unknown>;
      },
      void,
      never,
      PluginStreamMessageType
    >('run', {
      input: {},
      systemVar: {}
    });

    const messages: PluginStreamMessageType[] = [];
    await response.output!.stream.consume((chunk) => {
      messages.push(chunk);
    });

    expect(messages).toEqual([
      {
        type: 'response',
        data: {
          content: [
            { type: 'text', text: 'generated image' },
            { type: 'image_url', image_url: { url: 'https://example.com/a.png' } }
          ]
        }
      }
    ]);
  });

  it('passes legacy string content through the response data', async () => {
    const runtime = createLocalDebugRuntime();
    setCurrentLocalDebugRuntime(runtime);
    process.env.RUNTIME_MODE = 'dev';

    defineTool({
      manifest: {
        pluginId: 'legacy-string-content-test',
        name: { en: 'Legacy String Content Test', 'zh-CN': '旧字符串内容测试' },
        description: { en: 'Legacy String Content Test', 'zh-CN': '旧字符串内容测试' },
        version: '0.0.1',
        versionDescription: { en: 'Test version', 'zh-CN': '测试版本' },
        tags: ['tools']
      },
      handler: createToolHandler({
        inputSchema: z.object({}),
        outputSchema: z.object({
          content: z.string(),
          title: z.string()
        }),
        handler: async () => ({
          content: 'ordinary document text',
          title: 'Result'
        })
      })
    });

    await runtime.waitUntilReady();

    const response = await runtime.invokePlugin<
      {
        input: Record<string, unknown>;
        systemVar: Record<string, unknown>;
      },
      void,
      never,
      PluginStreamMessageType
    >('run', {
      input: {},
      systemVar: {}
    });

    const messages: PluginStreamMessageType[] = [];
    await response.output!.stream.consume((chunk) => {
      messages.push(chunk);
    });

    expect(messages).toEqual([
      {
        type: 'response',
        data: {
          content: 'ordinary document text',
          title: 'Result'
        }
      }
    ]);
  });

  it('accepts an empty content array', async () => {
    const runtime = createLocalDebugRuntime();
    setCurrentLocalDebugRuntime(runtime);
    process.env.RUNTIME_MODE = 'dev';

    defineTool({
      manifest: {
        pluginId: 'empty-content-test',
        name: { en: 'Empty Content Test', 'zh-CN': '空内容测试' },
        description: { en: 'Empty Content Test', 'zh-CN': '空内容测试' },
        version: '0.0.1',
        versionDescription: { en: 'Test version', 'zh-CN': '测试版本' },
        tags: ['tools']
      },
      handler: createToolHandler({
        inputSchema: z.object({}),
        outputSchema: z.object({
          content: z.array(ToolMessageContentPartSchema)
        }),
        handler: async () => ({
          content: []
        })
      })
    });

    await runtime.waitUntilReady();

    const response = await runtime.invokePlugin<
      {
        input: Record<string, unknown>;
        systemVar: Record<string, unknown>;
      },
      void,
      never,
      PluginStreamMessageType
    >('run', {
      input: {},
      systemVar: {}
    });

    const messages: PluginStreamMessageType[] = [];
    await response.output!.stream.consume((chunk) => {
      messages.push(chunk);
    });

    expect(messages).toEqual([
      {
        type: 'response',
        data: {
          content: []
        }
      }
    ]);
  });

  it('keeps unknown fields alongside valid content parts', async () => {
    const runtime = createLocalDebugRuntime();
    setCurrentLocalDebugRuntime(runtime);
    process.env.RUNTIME_MODE = 'dev';

    defineTool({
      manifest: {
        pluginId: 'extra-fields-test',
        name: { en: 'Extra Fields Test', 'zh-CN': '附加字段测试' },
        description: { en: 'Extra Fields Test', 'zh-CN': '附加字段测试' },
        version: '0.0.1',
        versionDescription: { en: 'Test version', 'zh-CN': '测试版本' },
        tags: ['tools']
      },
      handler: createToolHandler({
        inputSchema: z.object({}),
        outputSchema: z.object({
          content: z.array(ToolMessageContentPartSchema),
          count: z.number(),
          summary: z.string()
        }),
        handler: async () => {
          const content: ToolMessageContentPartType[] = [{ type: 'text', text: 'see below' }];

          return { content, count: 3, summary: 'done' };
        }
      })
    });

    await runtime.waitUntilReady();

    const response = await runtime.invokePlugin<
      {
        input: Record<string, unknown>;
        systemVar: Record<string, unknown>;
      },
      void,
      never,
      PluginStreamMessageType
    >('run', {
      input: {},
      systemVar: {}
    });

    const messages: PluginStreamMessageType[] = [];
    await response.output!.stream.consume((chunk) => {
      messages.push(chunk);
    });

    expect(messages).toEqual([
      {
        type: 'response',
        data: {
          content: [{ type: 'text', text: 'see below' }],
          count: 3,
          summary: 'done'
        }
      }
    ]);
  });

  it('passes malformed content parts through without wire validation', async () => {
    const runtime = createLocalDebugRuntime();
    setCurrentLocalDebugRuntime(runtime);
    process.env.RUNTIME_MODE = 'dev';

    defineTool({
      manifest: {
        pluginId: 'malformed-parts-test',
        name: { en: 'Malformed Parts Test', 'zh-CN': '非法部分透传测试' },
        description: { en: 'Malformed Parts Test', 'zh-CN': '非法部分透传测试' },
        version: '0.0.1',
        versionDescription: { en: 'Test version', 'zh-CN': '测试版本' },
        tags: ['tools']
      },
      handler: createToolHandler({
        inputSchema: z.object({}),
        outputSchema: z.object({
          content: z.array(ToolMessageContentPartSchema)
        }),
        handler: async () =>
          ({
            content: [
              {
                type: 'image_url',
                image_url: { url: 'https://example.com/a.png', detail: 'ultra' }
              }
            ]
          }) as unknown as {
            content: ToolMessageContentPartType[];
          }
      })
    });

    await runtime.waitUntilReady();

    const response = await runtime.invokePlugin<
      {
        input: Record<string, unknown>;
        systemVar: Record<string, unknown>;
      },
      void,
      never,
      PluginStreamMessageType
    >('run', {
      input: {},
      systemVar: {}
    });

    const messages: PluginStreamMessageType[] = [];
    await response.output!.stream.consume((chunk) => {
      messages.push(chunk);
    });

    expect(messages).toEqual([
      {
        type: 'response',
        data: {
          content: [
            {
              type: 'image_url',
              image_url: { url: 'https://example.com/a.png', detail: 'ultra' }
            }
          ]
        }
      }
    ]);
  });

  it('passes legacy object and array content through the response data', async () => {
    const runtime = createLocalDebugRuntime();
    setCurrentLocalDebugRuntime(runtime);
    process.env.RUNTIME_MODE = 'dev';

    defineTool({
      manifest: {
        pluginId: 'legacy-structured-content-test',
        name: { en: 'Legacy Structured Content Test', 'zh-CN': '旧结构化内容测试' },
        description: { en: 'Legacy Structured Content Test', 'zh-CN': '旧结构化内容测试' },
        version: '0.0.1',
        versionDescription: { en: 'Test version', 'zh-CN': '测试版本' },
        tags: ['tools']
      },
      handler: createToolHandler({
        inputSchema: z.object({}),
        outputSchema: z.object({
          content: z.unknown(),
          items: z.unknown()
        }),
        handler: async () => ({
          content: { text: 'business payload' },
          items: [1, 'two', { three: true }]
        })
      })
    });

    await runtime.waitUntilReady();

    const response = await runtime.invokePlugin<
      {
        input: Record<string, unknown>;
        systemVar: Record<string, unknown>;
      },
      void,
      never,
      PluginStreamMessageType
    >('run', {
      input: {},
      systemVar: {}
    });

    const messages: PluginStreamMessageType[] = [];
    await response.output!.stream.consume((chunk) => {
      messages.push(chunk);
    });

    expect(messages).toEqual([
      {
        type: 'response',
        data: {
          content: { text: 'business payload' },
          items: [1, 'two', { three: true }]
        }
      }
    ]);
  });
});

describe('ToolFactory schema metadata', () => {
  it('keeps sdk schema metadata in generated JSON Schema', () => {
    const secretSchema = z.object({
      apiKey: z.string().meta({
        title: 'API Key',
        isSecret: true
      } satisfies SecretSchemaMetaType)
    });

    const handler = createToolHandler({
      inputSchema: z.object({
        query: z.string().meta({
          title: 'Query',
          toolDescription: 'Search query',
          isToolParam: true
        } satisfies InputSchemaMetaType)
      }),
      outputSchema: z.object({
        answer: z.string().meta({
          title: 'Answer'
        } satisfies OutputSchemaMetaType)
      }),
      secretSchema,
      handler: async (input) => ({
        answer: input.query
      })
    });

    const inputSchema = z.toJSONSchema(handler.inputSchema) as JsonSchemaObject;
    const outputSchema = z.toJSONSchema(handler.outputSchema) as JsonSchemaObject;
    const secretJsonSchema = z.toJSONSchema(secretSchema) as JsonSchemaObject;

    expect(inputSchema.properties?.query).toMatchObject({
      title: 'Query',
      toolDescription: 'Search query',
      isToolParam: true
    });
    expect(outputSchema.properties?.answer).toMatchObject({
      title: 'Answer'
    });
    expect(secretJsonSchema.properties?.apiKey).toMatchObject({
      title: 'API Key',
      isSecret: true
    });
  });
});

describe('ToolFactory lifecycle hooks and systemVar sanitization', () => {
  const previousRuntimeMode = process.env.RUNTIME_MODE;

  afterEach(() => {
    setCurrentLocalDebugRuntime(undefined);
    if (previousRuntimeMode === undefined) {
      delete process.env.RUNTIME_MODE;
    } else {
      process.env.RUNTIME_MODE = previousRuntimeMode;
    }
  });

  it('injects strongly typed Readonly appState into defineTool and runs shutdown on host.shutdown', async () => {
    const runtime = createLocalDebugRuntime();
    setCurrentLocalDebugRuntime(runtime);
    process.env.RUNTIME_MODE = 'dev';

    let startupCount = 0;
    const shutdownSeen: string[] = [];
    let capturedSystemVar: Record<string, unknown> | undefined;

    defineTool({
      manifest: {
        pluginId: 'lifecycle-tool',
        name: { en: 'Lifecycle Tool', 'zh-CN': '生命周期工具' },
        description: { en: 'Lifecycle Tool', 'zh-CN': '生命周期工具' },
        version: '0.0.1',
        versionDescription: { en: 'Test', 'zh-CN': '测试' },
        tags: ['tools']
      },
      startup: async () => {
        startupCount += 1;
        return {
          prefix: 'warm',
          version: 2
        };
      },
      shutdown: async (appState) => {
        const prefix: string = appState.prefix;
        shutdownSeen.push(`${prefix}:${appState.version}`);
      },
      handler: {
        inputSchema: z.object({ text: z.string() }),
        outputSchema: z.object({ value: z.string() }),
        handler: async (input, ctx) => {
          const prefix: string = ctx.appState.prefix;
          capturedSystemVar = ctx.systemVar as unknown as Record<string, unknown>;
          return {
            value: `${prefix}:${ctx.appState.version}:${input.text}`
          };
        }
      }
    });

    await runtime.waitUntilReady();

    for (const text of ['one', 'two']) {
      const response = await runtime.invokePlugin<
        { input: Record<string, unknown>; systemVar: Record<string, unknown> },
        void,
        never,
        PluginStreamMessageType
      >('run', {
        input: { text },
        systemVar: {
          app: { id: 'app-1', name: 'App' },
          chat: { chatId: 'chat-1', usageId: 'chat-usage-1' },
          invokeToken: 'secret-token',
          teamId: 'team-1',
          time: '2026-01-01T00:00:00.000Z',
          usageId: 'root-usage-1'
        }
      });

      const messages: PluginStreamMessageType[] = [];
      await response.output!.stream.consume((chunk) => {
        messages.push(chunk);
      });

      expect(messages).toEqual([
        {
          type: 'response',
          data: { value: `warm:2:${text}` }
        }
      ]);
    }

    expect(startupCount).toBe(1);
    expect(capturedSystemVar).toEqual({
      app: { id: 'app-1', name: 'App' },
      chat: { chatId: 'chat-1', usageId: 'chat-usage-1' },
      time: '2026-01-01T00:00:00.000Z',
      usageId: 'root-usage-1'
    });
    expect(capturedSystemVar).not.toHaveProperty('invokeToken');
    expect(capturedSystemVar).not.toHaveProperty('teamId');

    const shutdownRes = await runtime.hostChannel.request(PluginChannelHostMethod.shutdown, {
      reason: 'test-end'
    });
    expect(shutdownRes.result).toEqual({ accepted: true });
    expect(shutdownSeen).toEqual(['warm:2']);
  });

  it('shares a single startup appState across defineToolSet children', async () => {
    const runtime = createLocalDebugRuntime();
    setCurrentLocalDebugRuntime(runtime);
    process.env.RUNTIME_MODE = 'dev';

    let startupCount = 0;

    defineToolSet({
      manifest: {
        pluginId: 'lifecycle-toolset',
        name: { en: 'Lifecycle ToolSet', 'zh-CN': '生命周期工具集' },
        description: { en: 'Lifecycle ToolSet', 'zh-CN': '生命周期工具集' },
        version: '0.0.1',
        versionDescription: { en: 'Test', 'zh-CN': '测试' },
        tags: ['tools']
      },
      startup: async () => {
        startupCount += 1;
        return { sharedKey: 'toolset-state' };
      },
      children: (createHandler) => [
        {
          id: 'alpha',
          name: { en: 'Alpha', 'zh-CN': 'Alpha' },
          description: { en: 'Alpha', 'zh-CN': 'Alpha' },
          handler: createHandler({
            inputSchema: z.object({}),
            outputSchema: z.object({ key: z.string() }),
            handler: async (_input, ctx) => ({
              key: `alpha:${ctx.appState.sharedKey}`
            })
          })
        },
        {
          id: 'beta',
          name: { en: 'Beta', 'zh-CN': 'Beta' },
          description: { en: 'Beta', 'zh-CN': 'Beta' },
          handler: createHandler({
            inputSchema: z.object({}),
            outputSchema: z.object({ key: z.string() }),
            handler: async (_input, ctx) => ({
              key: `beta:${ctx.appState.sharedKey}`
            })
          })
        }
      ]
    });

    await runtime.waitUntilReady();

    for (const childId of ['alpha', 'beta']) {
      const response = await runtime.invokePlugin<
        { input: Record<string, unknown>; systemVar: Record<string, unknown>; childId: string },
        void,
        never,
        PluginStreamMessageType
      >('run', {
        childId,
        input: {},
        systemVar: {}
      });

      const messages: PluginStreamMessageType[] = [];
      await response.output!.stream.consume((chunk) => {
        messages.push(chunk);
      });

      expect(messages).toEqual([
        {
          type: 'response',
          data: { key: `${childId}:toolset-state` }
        }
      ]);
    }

    expect(startupCount).toBe(1);
  });
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function createStreamDataLike<T>() {
  const chunks: T[] = [];
  let closed = false;
  let notify: (() => void) | undefined;

  return {
    write(chunk: T): void {
      chunks.push(chunk);
      notify?.();
    },
    end(): void {
      closed = true;
      notify?.();
    },
    consume: async (consumer: (chunk: T) => void | Promise<void>): Promise<void> => {
      for await (const chunk of streamLikeValues()) {
        await consumer(chunk);
      }
    },
    [Symbol.asyncIterator](): AsyncIterator<T> {
      return streamLikeValues()[Symbol.asyncIterator]();
    },
    values: streamLikeValues
  };

  async function* streamLikeValues(): AsyncGenerator<T, void, void> {
    let index = 0;
    while (true) {
      while (index < chunks.length) {
        yield chunks[index++]!;
      }
      if (closed) {
        return;
      }
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
      notify = undefined;
    }
  }
}

type JsonSchemaObject = {
  properties?: Record<string, unknown>;
};
