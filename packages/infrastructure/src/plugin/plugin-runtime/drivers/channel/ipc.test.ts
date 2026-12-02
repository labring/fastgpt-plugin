import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { createError, createReasonError, RegisteredError } from '@domain/value-objects/error.vo';
import { StreamData } from '@domain/value-objects/stream.vo';
import { ErrorCode } from '@infrastructure/errors/error.registry';

import { PluginChannelClientMethod, PluginChannelHostMethod } from '../../ports/channel';

import { PluginIpcRuntimeChannel } from './ipc';

class FakeEndpoint extends EventEmitter {
  peer?: FakeEndpoint;

  send(message: unknown, callback?: (error: Error | null) => void): boolean {
    queueMicrotask(() => {
      this.peer?.emit('message', message);
      callback?.(null);
    });
    return true;
  }
}

function createChannelPair() {
  const hostEndpoint = new FakeEndpoint();
  const clientEndpoint = new FakeEndpoint();
  hostEndpoint.peer = clientEndpoint;
  clientEndpoint.peer = hostEndpoint;

  return {
    host: new PluginIpcRuntimeChannel('host', hostEndpoint as never),
    client: new PluginIpcRuntimeChannel('client', clientEndpoint as never),
    hostEndpoint,
    clientEndpoint
  };
}

describe('PluginIpcRuntimeChannel validation', () => {
  it('rejects invalid protocol envelopes before dispatch', async () => {
    const { host, hostEndpoint } = createChannelPair();
    const requestHandler = vi.fn();
    const errorHandler = vi.fn();
    host.setRequestHandler(requestHandler);
    host.onError(errorHandler);

    hostEndpoint.emit('message', {
      protocol: '2.0',
      id: 'invalid-request',
      method: 'client.request',
      params: {
        method: 'userInfo',
        args: {}
      }
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(requestHandler).not.toHaveBeenCalled();
    expect(errorHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'INVALID_MESSAGE',
        message: 'Invalid IPC channel message'
      })
    );

    await host.close();
  });

  it('rejects methods sent in the wrong direction', async () => {
    const { host, hostEndpoint } = createChannelPair();
    const requestHandler = vi.fn();
    const errorHandler = vi.fn();
    host.setRequestHandler(requestHandler);
    host.onError(errorHandler);

    hostEndpoint.emit('message', {
      protocol: '1.0',
      id: 'wrong-direction',
      method: PluginChannelHostMethod.request,
      params: {
        eventName: 'run',
        payload: {}
      }
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(requestHandler).not.toHaveBeenCalled();
    expect(errorHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'INVALID_MESSAGE',
        message: 'Invalid IPC channel message'
      })
    );

    await host.close();
  });

  it('rejects invalid method params before dispatch', async () => {
    const { host, hostEndpoint } = createChannelPair();
    const notificationHandler = vi.fn();
    const errorHandler = vi.fn();
    host.setNotificationHandler(notificationHandler);
    host.onError(errorHandler);

    hostEndpoint.emit('message', {
      protocol: '1.0',
      method: PluginChannelClientMethod.stdio,
      params: {
        stream: 'stdout',
        chunk: 42
      }
    });
    await new Promise((resolve) => setImmediate(resolve));

    expect(notificationHandler).not.toHaveBeenCalled();
    expect(errorHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'INVALID_PARAMS',
        message: 'Invalid IPC channel message params'
      })
    );

    await host.close();
  });

  it('rejects cyclic error causes without throwing from the IPC listener', async () => {
    const { host, hostEndpoint } = createChannelPair();
    const errorHandler = vi.fn();
    host.onError(errorHandler);
    const cyclicError: Record<string, unknown> = {
      code: 'CYCLIC_ERROR',
      message: 'cyclic error'
    };
    cyclicError.cause = cyclicError;

    expect(() =>
      hostEndpoint.emit('message', {
        protocol: '1.0',
        id: 'cyclic-error',
        error: cyclicError
      })
    ).not.toThrow();
    await new Promise((resolve) => setImmediate(resolve));

    expect(errorHandler).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'INVALID_MESSAGE',
        message: 'Invalid IPC channel message'
      })
    );

    await host.close();
  });
});

describe('PluginIpcRuntimeChannel errors', () => {
  it('round-trips registered errors with cause through request failures', async () => {
    const { host, client } = createChannelPair();
    const cause = Object.assign(new Error('Request timeout: run'), {
      code: 'REQUEST_TIMEOUT',
      data: { timeoutMs: 1000 }
    });

    client.setRequestHandler(() => {
      throw createError(ErrorCode.pluginInvokeTimeout, {
        cause,
        data: { method: 'run' }
      });
    });

    await expect(
      host.request(PluginChannelHostMethod.request, {
        eventName: 'run',
        payload: {}
      })
    ).rejects.toMatchObject({
      code: ErrorCode.pluginInvokeTimeout,
      data: { method: 'run' },
      cause: expect.objectContaining({
        message: 'Request timeout: run',
        code: 'REQUEST_TIMEOUT'
      })
    });

    try {
      await host.request(PluginChannelHostMethod.request, {
        eventName: 'run',
        payload: {}
      });
    } catch (error) {
      expect(error).toBeInstanceOf(RegisteredError);
      expect((error as Error).cause).toBeInstanceOf(Error);
    }

    await host.close();
    await client.close();
  });

  it('round-trips legacy reason errors through request failures', async () => {
    const { host, client } = createChannelPair();
    const reason = {
      en: 'Plugin not found',
      'zh-CN': '插件未找到'
    };

    client.setRequestHandler(() => {
      throw createReasonError(reason);
    });

    await expect(
      host.request(PluginChannelHostMethod.request, {
        eventName: 'run',
        payload: {}
      })
    ).rejects.toMatchObject({
      message: reason.en,
      reason
    });

    await host.close();
    await client.close();
  });

  it('round-trips nested errors inside successful request results', async () => {
    const { host, client } = createChannelPair();
    const reason = {
      en: 'Host user info failed',
      'zh-CN': '宿主用户信息失败'
    };

    client.setRequestHandler(() => [
      null,
      {
        reason,
        error: createReasonError(reason, {
          cause: new Error('upstream user info unavailable')
        })
      }
    ]);

    const response = await host.request(PluginChannelHostMethod.request, {
      eventName: 'run',
      payload: {}
    });
    const result = response.result as [null, { reason: typeof reason; error: Error }];
    const [, failure] = result;

    expect(failure.reason).toEqual(reason);
    expect(failure.error).toBeInstanceOf(Error);
    expect(failure.error).toMatchObject({
      message: reason.en,
      reason,
      cause: expect.objectContaining({
        message: 'upstream user info unavailable'
      })
    });

    await host.close();
    await client.close();
  });

  it('drops late stream chunks without emitting channel errors when host closes an incoming stream early', async () => {
    const { host, client } = createChannelPair();
    const channelErrors: Error[] = [];
    host.onError((error) => {
      channelErrors.push(error);
    });

    const outputStream = StreamData.create<string>();
    client.setRequestHandler(() =>
      client.createReply(undefined, {
        output: outputStream
      })
    );

    const response = await host.request(PluginChannelHostMethod.request, {
      eventName: 'run',
      payload: {},
      returnStream: true
    });
    expect(response.output).toBeDefined();

    // Host aborts and closes the incoming stream early before the child stops emitting chunks.
    response.output!.stream.close();

    outputStream.write('late-chunk-1');
    outputStream.write('late-chunk-2');
    outputStream.end();

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(channelErrors).toEqual([]);

    await host.close();
    await client.close();
  });

  it('delivers host.cancel notifications from host to client', async () => {
    const { host, client } = createChannelPair();
    const received: Array<{ requestId: string | number; reason?: string }> = [];

    client.setNotificationHandler((notification) => {
      if (notification.method === PluginChannelHostMethod.cancel) {
        received.push(notification.params);
      }
    });

    await host.notify(PluginChannelHostMethod.cancel, {
      requestId: 'req-ipc-cancel',
      reason: 'client_aborted'
    });

    await vi.waitFor(() => {
      expect(received).toEqual([
        {
          requestId: 'req-ipc-cancel',
          reason: 'client_aborted'
        }
      ]);
    });

    await host.close();
    await client.close();
  });
});
