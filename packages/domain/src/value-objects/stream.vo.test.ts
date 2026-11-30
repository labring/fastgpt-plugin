import { describe, expect, it, vi } from 'vitest';

import { StreamData } from './stream.vo';

describe('StreamData', () => {
  it('tracks isClosed and invokes onClose once when closed', () => {
    const stream = StreamData.create<string>();
    const onClose = vi.fn();

    expect(stream.isClosed).toBe(false);
    stream.onClose(onClose);

    stream.close();
    expect(stream.isClosed).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);

    stream.close();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('invokes onClose immediately if registered after close and supports unsubscribe before close', () => {
    const stream = StreamData.create<string>();
    const unsubscribed = vi.fn();
    const unsub = stream.onClose(unsubscribed);
    unsub();

    stream.close();
    expect(unsubscribed).not.toHaveBeenCalled();

    const lateListener = vi.fn();
    stream.onClose(lateListener);
    expect(lateListener).toHaveBeenCalledTimes(1);
  });

  it('fires onError before onClose when fail() is called', async () => {
    const stream = StreamData.create<string>();
    const events: string[] = [];

    stream.onError((err) => {
      events.push(`error:${err.message}`);
    });
    stream.onClose(() => {
      events.push('close');
    });

    stream.fail(new Error('boom'));
    expect(stream.isClosed).toBe(true);

    await vi.waitFor(() => {
      expect(events).toEqual(['error:boom', 'close']);
    });
  });

  it('keeps onError before onClose when onClose is registered immediately after fail()', async () => {
    const stream = StreamData.create<string>();
    const events: string[] = [];

    stream.onError((err) => {
      events.push(`error:${err.message}`);
    });

    stream.fail(new Error('boom'));
    stream.onClose(() => {
      events.push('close');
    });

    expect(events).toEqual([]);
    await vi.waitFor(() => {
      expect(events).toEqual(['error:boom', 'close']);
    });

    const lateListener = vi.fn();
    stream.onClose(lateListener);
    expect(lateListener).toHaveBeenCalledTimes(1);
  });
});
