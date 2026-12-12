import { createAdaptiveConcurrencyPolicy } from "./policy.mjs";

export const AREA_PROBE_SCHEDULER_VERSION = "p6.2-adaptive-v2";
export const AREA_PROBE_SCHEDULER_MODE = "adaptive-concurrency";
export const AREA_PROBE_SCHEDULER_MODES = Object.freeze({
  ADAPTIVE: AREA_PROBE_SCHEDULER_MODE,
  FIXED: "fixed-concurrency",
});
export const AREA_PROBE_SCHEDULER_STATES = Object.freeze({
  WARMING_UP: "warming-up",
  STEADY: "steady",
  BACKING_OFF: "backing-off",
  DRAINING: "draining",
  COMPLETED: "completed",
  CANCELLED: "cancelled",
  FAILED: "failed",
});

export function createAreaProbeScheduler(options = {}) {
  const configuredMinimum = normalizeAreaProbeConcurrency(options.minConcurrency, {
    fallback: 1,
    min: 1,
    max: options.maxConcurrency ?? 512,
  });
  const requestedConcurrency = normalizeAreaProbeConcurrency(options.concurrency, {
    fallback: options.fallbackConcurrency ?? 24,
    min: configuredMinimum,
    max: options.maxConcurrency ?? 512,
  });
  const mode = normalizeAreaProbeSchedulerMode(options.mode);
  const minConcurrency = mode === AREA_PROBE_SCHEDULER_MODES.FIXED
    ? requestedConcurrency
    : Math.min(configuredMinimum, requestedConcurrency);
  const maxConcurrency = requestedConcurrency;
  const defaultInitialConcurrency = Math.min(
    requestedConcurrency,
    options.fallbackInitialConcurrency ?? 32,
  );
  const initialConcurrency = mode === AREA_PROBE_SCHEDULER_MODES.FIXED
    ? requestedConcurrency
    : normalizeAreaProbeConcurrency(options.initialConcurrency, {
      fallback: defaultInitialConcurrency,
      min: minConcurrency,
      max: maxConcurrency,
    });
  const stopPollIntervalMs = normalizePositiveInteger(options.stopPollIntervalMs ?? 50, "stop poll interval");
  const stateSampleIntervalMs = normalizeNonNegativeInteger(options.stateSampleIntervalMs ?? 250, "state sample interval");
  const schedulerNow = options.now ?? (() => Date.now());
  const scheduleTimer = options.setTimeout ?? ((callback, delay) => setTimeout(callback, delay));
  const cancelTimer = options.clearTimeout ?? ((handle) => clearTimeout(handle));
  assert(typeof schedulerNow === "function", "Area probe scheduler now must be a function");
  assert(typeof scheduleTimer === "function", "Area probe scheduler setTimeout must be a function");
  assert(typeof cancelTimer === "function", "Area probe scheduler clearTimeout must be a function");

  return Object.freeze({
    version: AREA_PROBE_SCHEDULER_VERSION,
    mode,
    concurrency: initialConcurrency,
    initialConcurrency,
    minConcurrency,
    maxConcurrency,
    async run(runOptions) {
      const probes = runOptions?.probes;
      const execute = runOptions?.execute;
      const shouldStop = runOptions?.shouldStop ?? (() => false);
      const getStopReason = runOptions?.getStopReason ?? (() => null);
      const onState = runOptions?.onState ?? null;
      assert(Array.isArray(probes), "Area probe scheduler requires a probes array");
      assert(typeof execute === "function", "Area probe scheduler requires an execute function");
      assert(typeof shouldStop === "function", "Area probe scheduler shouldStop must be a function");
      assert(typeof getStopReason === "function", "Area probe scheduler getStopReason must be a function");
      assert(onState === null || typeof onState === "function", "Area probe scheduler onState must be a function");

      const policy = mode === AREA_PROBE_SCHEDULER_MODES.ADAPTIVE
        ? createAdaptiveConcurrencyPolicy({
          ...options.policy,
          minConcurrency,
          maxConcurrency,
          initialConcurrency,
          now: schedulerNow,
        })
        : null;
      const plannedProbes = probes.length;
      let nextIndex = 0;
      let dispatchedProbes = 0;
      let completedProbes = 0;
      let activeProbes = 0;
      let peakConcurrency = 0;
      let peakTargetConcurrency = initialConcurrency;
      let stopRequested = false;
      let fatalError = null;
      let settled = false;
      let pumpQueued = false;
      let wakeTimer = null;
      let workerSequence = 0;
      let stopReason = null;
      let lastStateSignature = "";
      let lastStateEmittedAt = Number.NEGATIVE_INFINITY;

      return await new Promise((resolve, reject) => {
        const buildSummary = () => {
          const policySnapshot = policy?.getSnapshot() ?? null;
          return Object.freeze({
            version: AREA_PROBE_SCHEDULER_VERSION,
            mode,
            concurrency: initialConcurrency,
            initialConcurrency,
            minConcurrency,
            maxConcurrency,
            finalConcurrency: policySnapshot?.targetConcurrency ?? initialConcurrency,
            plannedProbes,
            dispatchedProbes,
            completedProbes,
            skippedProbes: plannedProbes - dispatchedProbes,
            peakConcurrency,
            peakTargetConcurrency,
            stopRequested,
            stopReason,
            policy: policySnapshot,
          });
        };

        const readStopReason = () => {
          if (!stopRequested || stopReason !== null) return stopReason;
          try {
            const value = getStopReason();
            stopReason = value === undefined || value === null || value === "" ? null : String(value);
          } catch (error) {
            fatalError ??= error;
          }
          return stopReason;
        };

        const buildStateSnapshot = (stateOverride = null) => {
          const timestamp = schedulerNow();
          const policySnapshot = policy?.getSnapshot() ?? null;
          const backoffRemainingMillis = policySnapshot?.backoffRemainingMillis ?? 0;
          const currentStopReason = readStopReason();
          let state = stateOverride;
          if (!state) {
            if (fatalError) {
              state = AREA_PROBE_SCHEDULER_STATES.FAILED;
            } else if ((stopRequested || nextIndex >= plannedProbes) && activeProbes > 0) {
              state = AREA_PROBE_SCHEDULER_STATES.DRAINING;
            } else if (stopRequested && currentStopReason === "cancelled") {
              state = AREA_PROBE_SCHEDULER_STATES.CANCELLED;
            } else if (backoffRemainingMillis > 0) {
              state = AREA_PROBE_SCHEDULER_STATES.BACKING_OFF;
            } else if (mode === AREA_PROBE_SCHEDULER_MODES.ADAPTIVE && (policySnapshot?.targetConcurrency ?? initialConcurrency) < maxConcurrency) {
              state = AREA_PROBE_SCHEDULER_STATES.WARMING_UP;
            } else {
              state = AREA_PROBE_SCHEDULER_STATES.STEADY;
            }
          }
          return Object.freeze({
            version: AREA_PROBE_SCHEDULER_VERSION,
            mode,
            state,
            activeConcurrency: activeProbes,
            targetConcurrency: policySnapshot?.targetConcurrency ?? initialConcurrency,
            initialConcurrency,
            minConcurrency,
            maxConcurrency,
            recentFailureRate: policySnapshot?.recentFailureRate ?? 0,
            recentSampleCount: policySnapshot?.recentSampleCount ?? 0,
            totalFailures: policySnapshot?.totalFailures ?? 0,
            backoffRemainingMillis,
            plannedProbes,
            dispatchedProbes,
            completedProbes,
            remainingProbes: Math.max(0, plannedProbes - dispatchedProbes),
            skippedProbes: stopRequested || fatalError ? Math.max(0, plannedProbes - dispatchedProbes) : 0,
            stopRequested,
            stopReason: currentStopReason,
            updatedAtMillis: timestamp,
          });
        };

        const emitState = (force = false, stateOverride = null) => {
          if (!onState) return;
          const snapshot = buildStateSnapshot(stateOverride);
          const signature = [
            snapshot.state,
            snapshot.targetConcurrency,
            Math.round(snapshot.recentFailureRate * 10_000),
            snapshot.backoffRemainingMillis > 0,
            snapshot.stopReason ?? "",
          ].join(":");
          if (!force && signature === lastStateSignature && snapshot.updatedAtMillis - lastStateEmittedAt < stateSampleIntervalMs) return;
          lastStateSignature = signature;
          lastStateEmittedAt = snapshot.updatedAtMillis;
          try {
            onState(snapshot);
          } catch (error) {
            fatalError ??= error;
          }
        };

        const finish = () => {
          if (settled || activeProbes > 0) return;
          settled = true;
          if (wakeTimer !== null) cancelTimer(wakeTimer);
          const terminalState = fatalError
            ? AREA_PROBE_SCHEDULER_STATES.FAILED
            : readStopReason() === "cancelled"
              ? AREA_PROBE_SCHEDULER_STATES.CANCELLED
              : AREA_PROBE_SCHEDULER_STATES.COMPLETED;
          emitState(true, terminalState);
          if (fatalError) {
            reject(fatalError);
          } else {
            resolve(buildSummary());
          }
        };

        const schedulePump = (delayMillis = 0) => {
          if (settled) return;
          if (delayMillis > 0) {
            if (wakeTimer !== null) return;
            wakeTimer = scheduleTimer(() => {
              wakeTimer = null;
              schedulePump();
            }, delayMillis);
            return;
          }
          if (pumpQueued) return;
          pumpQueued = true;
          queueMicrotask(() => {
            pumpQueued = false;
            pump();
          });
        };

        const stopIsRequested = () => {
          if (stopRequested) return true;
          try {
            stopRequested = Boolean(shouldStop());
          } catch (error) {
            fatalError ??= error;
            return true;
          }
          return stopRequested;
        };

        const settleProbe = (error, feedback) => {
          activeProbes -= 1;
          completedProbes += 1;
          if (error) {
            fatalError ??= error;
          } else if (policy) {
            try {
              const policySnapshot = policy.record(feedback);
              peakTargetConcurrency = Math.max(peakTargetConcurrency, policySnapshot.targetConcurrency);
            } catch (policyError) {
              fatalError ??= policyError;
            }
          }
          schedulePump();
        };

        const dispatchProbe = (index, targetConcurrency) => {
          const workerIndex = workerSequence % maxConcurrency;
          workerSequence += 1;
          dispatchedProbes += 1;
          activeProbes += 1;
          peakConcurrency = Math.max(peakConcurrency, activeProbes);
          Promise.resolve()
            .then(() => execute(probes[index], Object.freeze({
              index,
              workerIndex,
              concurrency: targetConcurrency,
              targetConcurrency,
              minConcurrency,
              maxConcurrency,
            })))
            .then(
              (feedback) => settleProbe(null, feedback),
              (error) => settleProbe(error),
            );
        };

        const pump = () => {
          if (settled) return;
          if (fatalError || stopIsRequested() || nextIndex >= plannedProbes) {
            emitState();
            finish();
            return;
          }

          const backoffDelayMillis = policy?.getBackoffDelayMillis() ?? 0;
          if (backoffDelayMillis > 0) {
            emitState();
            schedulePump(Math.min(backoffDelayMillis, stopPollIntervalMs));
            return;
          }

          const targetConcurrency = policy?.getSnapshot().targetConcurrency ?? initialConcurrency;
          peakTargetConcurrency = Math.max(peakTargetConcurrency, targetConcurrency);
          while (activeProbes < targetConcurrency && nextIndex < plannedProbes && !fatalError) {
            if (stopIsRequested()) break;
            const index = nextIndex;
            nextIndex += 1;
            dispatchProbe(index, targetConcurrency);
          }

          emitState();
          if (fatalError || stopRequested || nextIndex >= plannedProbes) finish();
        };

        schedulePump();
      });
    },
  });
}

export function normalizeAreaProbeSchedulerMode(value) {
  const mode = String(value ?? AREA_PROBE_SCHEDULER_MODE).trim().toLowerCase();
  assert(Object.values(AREA_PROBE_SCHEDULER_MODES).includes(mode), `Unsupported area probe scheduler mode: ${value}`);
  return mode;
}

export function normalizeAreaProbeConcurrency(value, options = {}) {
  const min = normalizeBound(options.min ?? 1, "min");
  const max = normalizeBound(options.max ?? 512, "max");
  assert(max >= min, "Area probe scheduler max concurrency must be at least min concurrency");
  const fallbackValue = Number(options.fallback ?? 24);
  const fallback = Number.isFinite(fallbackValue) ? Math.trunc(fallbackValue) : 24;
  const requested = Number(value);
  const normalized = Number.isFinite(requested) ? Math.trunc(requested) : fallback;
  return Math.max(min, Math.min(max, normalized));
}

function normalizeBound(value, label) {
  const number = Number(value);
  assert(Number.isInteger(number) && number > 0, `Area probe scheduler ${label} concurrency must be a positive integer`);
  return number;
}

function normalizePositiveInteger(value, label) {
  const number = Number(value);
  assert(Number.isInteger(number) && number > 0, `Area probe scheduler ${label} must be a positive integer`);
  return number;
}

function normalizeNonNegativeInteger(value, label) {
  const number = Number(value);
  assert(Number.isInteger(number) && number >= 0, `Area probe scheduler ${label} must be a non-negative integer`);
  return number;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
