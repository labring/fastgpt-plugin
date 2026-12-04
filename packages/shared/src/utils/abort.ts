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
 * 将 Promise 与 AbortSignal 竞态：若信号中止则立即返回 null 并触发可选 onAbort 回调，同时吞掉原 Promise 后续 rejection。
 */
export function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  onAbort?: () => void
): Promise<T | null> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    void promise.catch(() => {});
    onAbort?.();
    return Promise.resolve(null);
  }

  return new Promise<T | null>((resolve, reject) => {
    let settled = false;
    let cleanupAbort: () => void = () => {};
    const finish = (cb: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupAbort();
      cb();
    };

    cleanupAbort = bindAbortListener(signal, () => {
      void promise.catch(() => {});
      onAbort?.();
      finish(() => resolve(null));
    });

    if (settled) {
      return;
    }

    promise.then(
      (value) => finish(() => resolve(value)),
      (error) =>
        finish(() => {
          if (signal.aborted) {
            resolve(null);
            return;
          }
          reject(error);
        })
    );
  });
}

/**
 * 统一管理反向调用期间的 AbortController 生命周期：
 * - 创建控制器并通过 `register` 绑定外部中止源（如 session 或 IPC channel），返回立即清理函数；
 * - 若调用返回流式对象，可通过 `transferCleanup(stream)` 将清理延迟到流结束；
 * - 发生异常时主动中止控制器，未转移清理权时在 `finally` 中释放绑定。
 */
export async function withAbortLifecycle<T>(options: {
  register: (abortController: AbortController) => () => void;
  onTransferCleanup: (
    stream: unknown,
    abortController: AbortController,
    cleanup: () => void
  ) => void;
  run: (context: {
    abortController: AbortController;
    transferCleanup: (stream: unknown) => void;
  }) => Promise<T>;
}): Promise<T> {
  const abortController = new AbortController();
  const cleanup = options.register(abortController);
  let cleanupTransferred = false;
  const transferCleanup = (stream: unknown) => {
    options.onTransferCleanup(stream, abortController, cleanup);
    cleanupTransferred = true;
  };

  try {
    return await options.run({ abortController, transferCleanup });
  } catch (error) {
    abortController.abort();
    throw error;
  } finally {
    if (!cleanupTransferred) {
      cleanup();
    }
  }
}
