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
