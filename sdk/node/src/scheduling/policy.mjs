export const AREA_PROBE_FEEDBACK_OUTCOMES = Object.freeze({
  SUCCESS: "success",
  EMPTY: "empty",
  FAILURE: "failure",
});

export const AREA_PROBE_PRESSURE_LEVELS = Object.freeze({
  NORMAL: "normal",
  TRANSIENT: "transient",
  THROTTLE: "throttle",
});

export function createAdaptiveConcurrencyPolicy(options = {}) {
  const minConcurrency = normalizePositiveInteger(options.minConcurrency ?? 1, "minConcurrency");
  const maxConcurrency = normalizePositiveInteger(options.maxConcurrency ?? minConcurrency, "maxConcurrency");
  assert(maxConcurrency >= minConcurrency, "Adaptive policy maxConcurrency must be at least minConcurrency");
  const initialConcurrency = clampPositiveInteger(
    options.initialConcurrency ?? minConcurrency,
    minConcurrency,
    maxConcurrency,
    "initialConcurrency",
  );
  const increaseStep = normalizePositiveInteger(
    options.increaseStep ?? Math.max(1, Math.ceil(initialConcurrency * 0.25)),
    "increaseStep",
  );
  const healthyWindowSize = normalizePositiveInteger(options.healthyWindowSize ?? 32, "healthyWindowSize");
  const failureWindowSize = normalizePositiveInteger(options.failureWindowSize ?? 20, "failureWindowSize");
  const minimumFailureSamples = clampPositiveInteger(
    options.minimumFailureSamples ?? Math.min(10, failureWindowSize),
    1,
    failureWindowSize,
    "minimumFailureSamples",
  );
  const failureRateThreshold = normalizeRatio(options.failureRateThreshold ?? 0.2, "failureRateThreshold", true);
  const decreaseFactor = normalizeRatio(options.decreaseFactor ?? 0.5, "decreaseFactor", false);
  const baseBackoffMs = normalizeNonNegativeInteger(options.baseBackoffMs ?? 100, "baseBackoffMs");
  const maxBackoffMs = normalizeNonNegativeInteger(options.maxBackoffMs ?? 5_000, "maxBackoffMs");
  assert(maxBackoffMs >= baseBackoffMs, "Adaptive policy maxBackoffMs must be at least baseBackoffMs");
  const maxPressureLevel = normalizePositiveInteger(options.maxPressureLevel ?? 8, "maxPressureLevel");
  const now = options.now ?? (() => Date.now());
  assert(typeof now === "function", "Adaptive policy now must be a function");

  let targetConcurrency = initialConcurrency;
  let healthyStreak = 0;
  let samplesSinceDecrease = minimumFailureSamples;
  let totalSamples = 0;
  let totalFailures = 0;
  let increaseCount = 0;
  let decreaseCount = 0;
  let backoffCount = 0;
  let pressureLevel = 0;
  let backoffUntilMillis = 0;
  let lastBackoffMillis = 0;
  const recentFailures = [];

  const snapshot = () => {
    const timestamp = now();
    const recentFailureCount = recentFailures.reduce((count, failed) => count + Number(failed), 0);
    return Object.freeze({
      minConcurrency,
      maxConcurrency,
      initialConcurrency,
      targetConcurrency,
      healthyStreak,
      recentSampleCount: recentFailures.length,
      recentFailureCount,
      recentFailureRate: recentFailures.length ? recentFailureCount / recentFailures.length : 0,
      totalSamples,
      totalFailures,
      increaseCount,
      decreaseCount,
      backoffCount,
      pressureLevel,
      lastBackoffMillis,
      backoffUntilMillis,
      backoffRemainingMillis: Math.max(0, backoffUntilMillis - timestamp),
    });
  };

  const applyPressure = (feedback, timestamp) => {
    const nextTarget = Math.max(minConcurrency, Math.floor(targetConcurrency * decreaseFactor));
    const boundedTarget = nextTarget === targetConcurrency && targetConcurrency > minConcurrency
      ? targetConcurrency - 1
      : nextTarget;
    if (boundedTarget < targetConcurrency) {
      targetConcurrency = boundedTarget;
      decreaseCount += 1;
    }
    pressureLevel = Math.min(maxPressureLevel, pressureLevel + 1);
    const exponentialBackoff = baseBackoffMs * (2 ** Math.max(0, pressureLevel - 1));
    const requestedBackoff = normalizeOptionalBackoff(feedback.retryAfterMs);
    lastBackoffMillis = Math.min(maxBackoffMs, Math.max(exponentialBackoff, requestedBackoff));
    backoffUntilMillis = Math.max(backoffUntilMillis, timestamp + lastBackoffMillis);
    backoffCount += 1;
    healthyStreak = 0;
    samplesSinceDecrease = 0;
  };

  return Object.freeze({
    record(rawFeedback) {
      const feedback = normalizeFeedback(rawFeedback);
      const timestamp = now();
      const failed = feedback.outcome === AREA_PROBE_FEEDBACK_OUTCOMES.FAILURE;
      totalSamples += 1;
      samplesSinceDecrease += 1;
      if (failed) totalFailures += 1;
      recentFailures.push(failed);
      if (recentFailures.length > failureWindowSize) recentFailures.shift();

      if (failed) {
        healthyStreak = 0;
      } else {
        healthyStreak += 1;
      }

      const currentFailureCount = recentFailures.reduce((count, value) => count + Number(value), 0);
      const currentFailureRate = currentFailureCount / recentFailures.length;
      const explicitThrottle = feedback.pressure === AREA_PROBE_PRESSURE_LEVELS.THROTTLE;
      const sustainedFailurePressure = failed
        && targetConcurrency > minConcurrency
        && recentFailures.length >= minimumFailureSamples
        && samplesSinceDecrease >= minimumFailureSamples
        && currentFailureRate >= failureRateThreshold;

      if (explicitThrottle || sustainedFailurePressure) {
        applyPressure(feedback, timestamp);
      } else if (
        !failed
        && feedback.pressure === AREA_PROBE_PRESSURE_LEVELS.NORMAL
        && healthyStreak >= healthyWindowSize
        && timestamp >= backoffUntilMillis
      ) {
        const nextTarget = Math.min(maxConcurrency, targetConcurrency + increaseStep);
        if (nextTarget > targetConcurrency) {
          targetConcurrency = nextTarget;
          increaseCount += 1;
        }
        healthyStreak = 0;
        pressureLevel = Math.max(0, pressureLevel - 1);
      }

      return snapshot();
    },
    getSnapshot: snapshot,
    getBackoffDelayMillis() {
      return Math.max(0, backoffUntilMillis - now());
    },
  });
}

function normalizeFeedback(value) {
  if (value === undefined || value === null) {
    return { outcome: AREA_PROBE_FEEDBACK_OUTCOMES.SUCCESS, pressure: AREA_PROBE_PRESSURE_LEVELS.NORMAL };
  }
  assert(typeof value === "object", "Area probe scheduler feedback must be an object");
  const outcome = value.outcome ?? AREA_PROBE_FEEDBACK_OUTCOMES.SUCCESS;
  const pressure = value.pressure ?? (outcome === AREA_PROBE_FEEDBACK_OUTCOMES.FAILURE
    ? AREA_PROBE_PRESSURE_LEVELS.TRANSIENT
    : AREA_PROBE_PRESSURE_LEVELS.NORMAL);
  assert(Object.values(AREA_PROBE_FEEDBACK_OUTCOMES).includes(outcome), `Unsupported area probe outcome: ${outcome}`);
  assert(Object.values(AREA_PROBE_PRESSURE_LEVELS).includes(pressure), `Unsupported area probe pressure: ${pressure}`);
  return { outcome, pressure, retryAfterMs: value.retryAfterMs };
}

function normalizeOptionalBackoff(value) {
  if (value === undefined || value === null) return 0;
  return normalizeNonNegativeInteger(value, "retryAfterMs");
}

function clampPositiveInteger(value, min, max, label) {
  const normalized = normalizePositiveInteger(value, label);
  return Math.max(min, Math.min(max, normalized));
}

function normalizePositiveInteger(value, label) {
  const normalized = Number(value);
  assert(Number.isInteger(normalized) && normalized > 0, `Adaptive policy ${label} must be a positive integer`);
  return normalized;
}

function normalizeNonNegativeInteger(value, label) {
  const normalized = Number(value);
  assert(Number.isInteger(normalized) && normalized >= 0, `Adaptive policy ${label} must be a non-negative integer`);
  return normalized;
}

function normalizeRatio(value, label, inclusiveZero) {
  const normalized = Number(value);
  const validLowerBound = inclusiveZero ? normalized >= 0 : normalized > 0;
  assert(Number.isFinite(normalized) && validLowerBound && normalized <= 1, `Adaptive policy ${label} must be ${inclusiveZero ? "between 0 and 1" : "greater than 0 and at most 1"}`);
  return normalized;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
