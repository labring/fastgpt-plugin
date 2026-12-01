/**
 * 将 AbortSignal.reason 规范化为 Error（若非 Error 则构造成 name='AbortError' 的错误）。
 */
export function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }

  const error = new Error(
    typeof reason === 'string' && reason.length > 0 ? reason : 'Request aborted'
  );
  error.name = 'AbortError';
  return error;
}

/**
 * 判断错误是否为 AbortError。
 */
export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

/**
 * 构造 HTTP 499 Client Closed Request 响应（用于流启动前客户端已断开）。
 */
export function createClientClosedResponse(): Response {
  return new Response(null, { status: 499 });
}

/**
 * 绑定 AbortSignal 监听器：若已中止则立即执行一次回调，返回清理函数用于解绑监听。
 */
export function bindAbortListener(
  signal: AbortSignal | undefined,
  onAbort: () => void
): () => void {
  if (!signal) {
    return () => {};
  }

  if (signal.aborted) {
    onAbort();
    return () => {};
  }

  signal.addEventListener('abort', onAbort, { once: true });
  return () => {
    signal.removeEventListener('abort', onAbort);
  };
}

/**
 * 将上游 AbortSignal 转发到目标 AbortController，返回清理函数用于解绑监听。
 */
export function linkAbortController(
  signal: AbortSignal | undefined,
  controller: AbortController
): () => void {
  return bindAbortListener(signal, () => {
    if (!controller.signal.aborted) {
      controller.abort(signal?.reason);
    }
  });
}

/**
 * 创建支持 AbortSignal 与消费者 cancel 的字节流，统一防护重复关闭及错误后误调 close。
 */
export function createAbortableByteStream(options: {
  signal: AbortSignal;
  start: (ctx: {
    enqueue: (chunk: Uint8Array) => void;
    isClosed: () => boolean;
  }) => Promise<void>;
  onError?: (
    error: unknown,
    ctx: {
      enqueue: (chunk: Uint8Array) => void;
    }
  ) => void;
  onCancel?: () => void;
  onFinally?: () => void;
}): ReadableStream<Uint8Array> {
  let closed = false;
  let finallyCalled = false;

  const isClosed = () => closed || options.signal.aborted;
  const runFinally = () => {
    if (finallyCalled) {
      return;
    }
    finallyCalled = true;
    options.onFinally?.();
  };

  return new ReadableStream<Uint8Array>({
    start: async (controller) => {
      const enqueue = (chunk: Uint8Array) => {
        if (isClosed()) {
          return;
        }
        controller.enqueue(chunk);
      };

      const fail = (err: unknown) => {
        if (closed) {
          return;
        }
        closed = true;
        controller.error(err);
      };

      try {
        await options.start({ enqueue, isClosed });
      } catch (err) {
        if (!isClosed()) {
          if (options.onError) {
            options.onError(err, { enqueue });
          } else {
            fail(err);
          }
        }
      } finally {
        runFinally();
        if (!closed) {
          closed = true;
          controller.close();
        }
      }
    },
    cancel: () => {
      closed = true;
      runFinally();
      options.onCancel?.();
    }
  });
}
