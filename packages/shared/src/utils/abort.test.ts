import { describe, expect, it, vi } from 'vitest';

import {
  bindAbortListener,
  createAbortableByteStream,
  createAbortError,
  isAbortError,
  linkAbortController,
  raceWithAbort
} from './abort';

describe('abort utils', () => {
  it('createAbortError preserves Error instances and wraps string or empty reasons as AbortError', () => {
    const existing = new Error('custom reason');
    expect(createAbortError(existing)).toBe(existing);

    const fromString = createAbortError('client disconnected');
    expect(fromString).toBeInstanceOf(Error);
    expect(fromString.name).toBe('AbortError');
    expect(fromString.message).toBe('client disconnected');

    const fallback = createAbortError();
    expect(fallback).toBeInstanceOf(Error);
    expect(fallback.name).toBe('AbortError');
    expect(fallback.message).toBe('Request aborted');

    expect(isAbortError(fallback)).toBe(true);
    expect(isAbortError(existing)).toBe(false);
    expect(isAbortError('AbortError')).toBe(false);
  });

  it('raceWithAbort resolves to null and invokes onAbort when signal aborts before or during promise', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const onPreAbort = vi.fn();
    await expect(
      raceWithAbort(Promise.reject(new Error('late error')), preAborted.signal, onPreAbort)
    ).resolves.toBeNull();
    expect(onPreAbort).toHaveBeenCalledTimes(1);

    const controller = new AbortController();
    const onAbort = vi.fn();
    let resolvePending!: (value: string) => void;
    const pending = new Promise<string>((resolve) => {
      resolvePending = resolve;
    });
    const raced = raceWithAbort(pending, controller.signal, onAbort);
    controller.abort();
    await expect(raced).resolves.toBeNull();
    expect(onAbort).toHaveBeenCalledTimes(1);
    resolvePending('late');

    const okController = new AbortController();
    const onOkAbort = vi.fn();
    await expect(raceWithAbort(Promise.resolve('done'), okController.signal, onOkAbort)).resolves.toBe(
      'done'
    );
    expect(onOkAbort).not.toHaveBeenCalled();
  });

  it('bindAbortListener invokes immediately when signal is already aborted', () => {
    const controller = new AbortController();
    controller.abort();
    const onAbort = vi.fn();

    const cleanup = bindAbortListener(controller.signal, onAbort);
    expect(onAbort).toHaveBeenCalledTimes(1);

    cleanup();
    expect(onAbort).toHaveBeenCalledTimes(1);
  });

  it('bindAbortListener invokes once on abort and supports cleanup before abort', () => {
    const controllerA = new AbortController();
    const onAbortA = vi.fn();
    bindAbortListener(controllerA.signal, onAbortA);
    controllerA.abort();
    expect(onAbortA).toHaveBeenCalledTimes(1);

    const controllerB = new AbortController();
    const onAbortB = vi.fn();
    const cleanup = bindAbortListener(controllerB.signal, onAbortB);
    cleanup();
    controllerB.abort();
    expect(onAbortB).not.toHaveBeenCalled();
  });

  it('linkAbortController forwards abort reason and unsubscribes on cleanup', () => {
    const source = new AbortController();
    const target = new AbortController();
    linkAbortController(source.signal, target);

    const reason = new Error('upstream stopped');
    source.abort(reason);
    expect(target.signal.aborted).toBe(true);
    expect(target.signal.reason).toBe(reason);

    const source2 = new AbortController();
    const target2 = new AbortController();
    const cleanup = linkAbortController(source2.signal, target2);
    cleanup();
    source2.abort();
    expect(target2.signal.aborted).toBe(false);
  });

  it('createAbortableByteStream errors cleanly without double-closing the controller', async () => {
    const controller = new AbortController();
    const onFinally = vi.fn();

    const stream = createAbortableByteStream({
      signal: controller.signal,
      start: async () => {
        throw new Error('upstream failed');
      },
      onFinally
    });

    const reader = stream.getReader();
    await expect(reader.read()).rejects.toThrow('upstream failed');
    expect(onFinally).toHaveBeenCalledTimes(1);
  });

  it('createAbortableByteStream runs onCancel and onFinally once when cancelled and start finishes', async () => {
    const controller = new AbortController();
    let releaseStart!: () => void;
    const onCancel = vi.fn();
    const onFinally = vi.fn();

    const stream = createAbortableByteStream({
      signal: controller.signal,
      start: async () => {
        await new Promise<void>((resolve) => {
          releaseStart = resolve;
        });
      },
      onCancel,
      onFinally
    });

    await stream.cancel();
    releaseStart();
    await Promise.resolve();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onFinally).toHaveBeenCalledTimes(1);
  });
});
