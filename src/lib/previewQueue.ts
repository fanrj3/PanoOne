export type PreviewQueue<T> = {
  schedule: (value: T) => void;
  dispose: () => void;
};

/**
 * 防抖 + 串行的预览请求队列：
 * - 停止输入 delayMs 后发出最新一次请求；
 * - 同一时间只保留一个在途请求，期间的新值替换待发值；
 * - 每次请求只使用调用时刻的最新值，旧值不会补发。
 */
export function createPreviewQueue<T>(options: {
  delayMs: number;
  run: (value: T) => Promise<void>;
  onError?: (reason: unknown) => void;
}): PreviewQueue<T> {
  const { delayMs, run, onError } = options;
  let timer: number | null = null;
  let hasPending = false;
  let pending: T | undefined;
  let busy = false;
  let disposed = false;

  function start() {
    if (disposed || busy || !hasPending || timer !== null) return;
    timer = window.setTimeout(() => {
      timer = null;
      if (disposed || busy || !hasPending) return;
      const value = pending as T;
      hasPending = false;
      pending = undefined;
      busy = true;
      Promise.resolve(run(value)).catch((reason) => {
        if (!disposed) onError?.(reason);
      }).finally(() => {
        busy = false;
        start();
      });
    }, delayMs);
  }

  return {
    schedule(value: T) {
      if (disposed) return;
      pending = value;
      hasPending = true;
      start();
    },
    dispose() {
      disposed = true;
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      hasPending = false;
      pending = undefined;
    },
  };
}
