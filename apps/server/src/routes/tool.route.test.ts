import { describe, expect, it, vi } from 'vitest';

import type { PluginStreamMessageType } from '@domain/value-objects/plugin-stream.vo';
import { StreamData } from '@domain/value-objects/stream.vo';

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
