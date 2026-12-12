export const COLLECTION_RETRY_DELAYS = Object.freeze([30_000, 60_000, 120_000, 240_000, 300_000]);
export const COLLECTION_STALL_MILLIS = 15 * 60_000;

export function collectionProgress(state, timestamp) {
  Object.assign(state, { consecutiveFailures: 0, recoveryAttempt: false, lastProgressAtMillis: timestamp, nextRetryAtMillis: null, status: "running" });
}

export function collectionFailure(state, timestamp, retryAfterMillis = 0, options = {}) {
  state.consecutiveFailures = (state.consecutiveFailures ?? 0) + (state.recoveryAttempt ? 1 : 0);
  state.recoveryAttempt = true;
  const deadline = (state.lastProgressAtMillis ?? timestamp) + (options.stallMillis ?? COLLECTION_STALL_MILLIS);
  if (state.consecutiveFailures >= 5 || timestamp >= deadline) {
    Object.assign(state, { status: "failed", nextRetryAtMillis: null });
    return false;
  }
  const configuredDelay = options.retryBaseMillis === undefined
    ? COLLECTION_RETRY_DELAYS[state.consecutiveFailures]
    : Math.min(options.retryBaseMillis * (2 ** state.consecutiveFailures), options.retryBaseMillis * 10);
  const delay = Math.max(configuredDelay, retryAfterMillis);
  Object.assign(state, { status: "waiting", nextRetryAtMillis: Math.min(timestamp + delay, deadline) });
  return true;
}
