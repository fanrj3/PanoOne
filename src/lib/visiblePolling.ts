export interface PollingClock {
  setTimeout(callback: () => void, delayMs: number): number;
  clearTimeout(timerId: number): void;
}

export interface PollingVisibilitySource {
  readonly visibilityState: DocumentVisibilityState;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

export interface VisiblePollingOptions {
  intervalMs: number;
  task: () => Promise<boolean | void> | boolean | void;
  onError?: (error: unknown) => void;
  clock?: PollingClock;
  visibility?: PollingVisibilitySource;
}

export function startVisiblePolling({
  intervalMs,
  task,
  onError,
  clock = window,
  visibility = document,
}: VisiblePollingOptions): () => void {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new RangeError("Polling interval must be a positive finite number.");
  }

  let stopped = false;
  let inFlight = false;
  let runWhenIdle = false;
  let timerId: number | null = null;

  const clearTimer = () => {
    if (timerId === null) return;
    clock.clearTimeout(timerId);
    timerId = null;
  };

  const stop = () => {
    if (stopped) return;
    stopped = true;
    runWhenIdle = false;
    clearTimer();
    visibility.removeEventListener("visibilitychange", handleVisibilityChange);
  };

  const schedule = () => {
    if (stopped || inFlight || timerId !== null || visibility.visibilityState !== "visible") return;
    timerId = clock.setTimeout(() => {
      timerId = null;
      void run();
    }, intervalMs);
  };

  const run = async () => {
    if (stopped || inFlight || visibility.visibilityState !== "visible") return;
    inFlight = true;
    let shouldContinue = true;
    try {
      shouldContinue = (await task()) !== false;
    } catch (error) {
      if (!stopped) onError?.(error);
    } finally {
      inFlight = false;
      if (!shouldContinue) {
        stop();
      } else if (runWhenIdle && visibility.visibilityState === "visible") {
        runWhenIdle = false;
        void run();
      } else {
        schedule();
      }
    }
  };

  function handleVisibilityChange() {
    clearTimer();
    if (visibility.visibilityState !== "visible") {
      runWhenIdle = false;
      return;
    }
    if (inFlight) {
      runWhenIdle = true;
      return;
    }
    void run();
  }

  visibility.addEventListener("visibilitychange", handleVisibilityChange);
  void run();
  return stop;
}
