import { describe, expect, it, vi } from 'vitest';

import { createError } from '@domain/value-objects/error.vo';
import type { PluginStreamMessageType } from '@domain/value-objects/plugin-stream.vo';
import { failureResult } from '@domain/value-objects/result.vo';
import { StreamData } from '@domain/value-objects/stream.vo';
import { ErrorCode } from '@infrastructure/errors/error.registry';

import { makeToolRoute } from './tool.route';

describe('tool route', () => {
  it('returns tool errors to the client without logging them as system errors', async () => {
    const stream = StreamData.create<PluginStreamMessageType>();
    stream.send({ type: 'error', data: 'Invalid URL' });
    stream.close();

    const logger = createLogger();
    const app = makeToolRoute({
      logger,
      toolManager: createToolManager(vi.fn().mockResolvedValue([stream, null]))
    });

    const response = await app.request('/tool/runStream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(createToolInput())
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('Invalid URL');
    expect(logger.error).not.toHaveBeenCalledWith('Tool Stream Error', expect.anything());
    expect(logger.debug).toHaveBeenCalledWith(
      'Tool Returned Error',
      expect.objectContaining({
        message: 'Invalid URL'
      })
    );
  });

  it('logs stream transport failures as system errors', async () => {
    const stream = StreamData.create<PluginStreamMessageType>();
    stream.fail(new Error('stream connection lost'));

    const logger = createLogger();
    const app = makeToolRoute({
      logger,
      toolManager: createToolManager(vi.fn().mockResolvedValue([stream, null]))
    });

    const response = await app.request('/tool/runStream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(createToolInput())
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('stream connection lost');
    expect(logger.error).toHaveBeenCalledWith(
      'Tool Stream Consume Error',
      expect.objectContaining({
        error: expect.any(Error)
      })
    );
  });

  it('aborts tool execution signal and closes stream when the response stream is cancelled', async () => {
    const stream = StreamData.create<PluginStreamMessageType>();
    let capturedSignal: AbortSignal | undefined;
    const onClose = vi.fn();
    stream.onClose(onClose);

    const run = vi.fn().mockImplementation(async (_input, options?: { signal?: AbortSignal }) => {
      capturedSignal = options?.signal;
      return [stream, null];
    });

    const logger = createLogger();
    const app = makeToolRoute({
      logger,
      toolManager: createToolManager(run)
    });

    const response = await app.request('/tool/runStream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(createToolInput())
    });

    expect(response.status).toBe(200);
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    await response.body?.cancel();

    expect(capturedSignal?.aborted).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('returns 499 immediately without running toolManager when request is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    const run = vi.fn();
    const logger = createLogger();
    const app = makeToolRoute({
      logger,
      toolManager: createToolManager(run)
    });

    const response = await app.request('/tool/runStream', {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(createToolInput())
    });

    expect(response.status).toBe(499);
    expect(run).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('returns 499 without logging an error if request aborts while toolManager.run is pending', async () => {
    const controller = new AbortController();
    const run = vi.fn().mockImplementation(async () => {
      controller.abort();
      return [null, { code: 'plugin.invoke.failed', error: new Error('Request aborted') }];
    });

    const logger = createLogger();
    const app = makeToolRoute({
      logger,
      toolManager: createToolManager(run)
    });

    const response = await app.request('/tool/runStream', {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(createToolInput())
    });

    expect(response.status).toBe(499);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('redacts sensitive input fields in Tool Returned Error and Tool Stream Consume Error logs', async () => {
    const returnedErrorStream = StreamData.create<PluginStreamMessageType>();
    returnedErrorStream.send({ type: 'error', data: 'Access denied' });
    returnedErrorStream.close();

    const logger = createLogger();
    const run = vi
      .fn()
      .mockResolvedValueOnce([returnedErrorStream, null])
      .mockImplementationOnce(async () => {
        const failedStream = StreamData.create<PluginStreamMessageType>();
        failedStream.fail(new Error('Pod process exited: code=null, signal=SIGTERM'));
        return [failedStream, null];
      });
    const app = makeToolRoute({
      logger,
      toolManager: createToolManager(run)
    });

    const body = JSON.stringify({
      pluginId: 'databaseConnection',
      input: {
        host: 'db.example.com',
        user: 'db_user',
        password: 'plaintext-password',
        apiKey: 'secret-api-key'
      },
      systemVar: {
        app: { id: 'app', name: 'app' },
        chat: { chatId: 'chat' },
        invokeToken: 'token',
        time: '2026-01-01T00:00:00Z'
      }
    });

    const firstRes = await app.request('/tool/runStream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body
    });
    await firstRes.text();

    const secondRes = await app.request('/tool/runStream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body
    });
    await secondRes.text();

    expect(logger.debug).toHaveBeenCalledWith(
      'Tool Returned Error',
      expect.objectContaining({
        data: expect.objectContaining({
          input: {
            host: 'db.example.com',
            user: 'db_user',
            password: '[redacted]',
            apiKey: '[redacted]'
          }
        })
      })
    );
    expect(logger.error).toHaveBeenCalledWith(
      'Tool Stream Consume Error',
      expect.objectContaining({
        data: expect.objectContaining({
          input: {
            host: 'db.example.com',
            user: 'db_user',
            password: '[redacted]',
            apiKey: '[redacted]'
          }
        })
      })
    );
  });

  it.each([undefined, ''])('accepts omitted or empty systemVar.invokeToken (%s)', async (invokeToken) => {
    const stream = StreamData.create<PluginStreamMessageType>();
    stream.send({ type: 'response', data: { ok: true } });
    stream.close();
    const run = vi.fn().mockResolvedValue([stream, null]);
    const app = makeToolRoute({
      logger: createLogger(),
      toolManager: createToolManager(run)
    });

    const systemVar: Record<string, unknown> = {
      app: { id: 'app', name: 'app' },
      chat: { chatId: 'chat' },
      time: '2026-01-01T00:00:00Z'
    };
    if (invokeToken !== undefined) {
      systemVar.invokeToken = invokeToken;
    }

    const response = await app.request('/tool/runStream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pluginId: 'getTime', input: {}, systemVar })
    });

    expect(response.status).toBe(200);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it.each([
    [ErrorCode.pluginRuntimeClusterUnavailable, 503],
    [ErrorCode.pluginInvokeMemoryLimitExceeded, 503],
    [ErrorCode.pluginInvokeCpuLimitExceeded, 504],
    [ErrorCode.pluginInvokeTimeout, 504],
    [ErrorCode.pluginRuntimeTenantRequired, 400],
    [ErrorCode.pluginInvokeFailed, 400]
  ])('maps %s to HTTP %d on /tool/runStream', async (code, expectedStatus) => {
    const app = makeToolRoute({
      logger: createLogger(),
      toolManager: createToolManager(vi.fn().mockResolvedValue(failureResult(createError(code))))
    });

    const response = await app.request('/tool/runStream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(createToolInput())
    });

    expect(response.status).toBe(expectedStatus);
    expect(await response.json()).toMatchObject({ error: { code } });
  });
});

function createToolInput() {
  return {
    pluginId: 'fetch-url',
    input: { url: 'not-a-url' },
    systemVar: {
      app: { id: 'app', name: 'app' },
      chat: { chatId: 'chat' },
      invokeToken: 'token',
      time: '2026-01-01T00:00:00Z'
    }
  };
}

function createToolManager(run: ReturnType<typeof vi.fn>) {
  return {
    run,
    list: vi.fn(),
    detail: vi.fn()
  } as never;
}

function createLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  };
}
