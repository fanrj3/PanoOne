import { performance } from "node:perf_hooks";
import {
  AREA_PROBE_SCHEDULER_MODES,
  AREA_PROBE_SCHEDULER_VERSION,
  createAreaProbeScheduler,
} from "../../service-runtime/area-probe-scheduler.js";
import { createBenchmarkReport } from "./benchmark-report.mjs";

export const AREA_SCHEDULER_BENCHMARK_VERSION = "p6.2-v1";

export const DEFAULT_AREA_SCHEDULER_BENCHMARK_CONFIG = Object.freeze({
  probeCount: 8_192,
  rounds: 3,
  latencyMillis: 2,
  conservativeConcurrency: 8,
  adaptiveInitialConcurrency: 8,
  adaptiveMinConcurrency: 4,
  adaptiveMaxConcurrency: 64,
  healthyWindowSize: 32,
  failureWindowSize: 20,
  minimumFailureSamples: 10,
  failureRateThreshold: 0.2,
  minimumSpeedupRatio: 1.5,
  maximumErrorRate: 0.02,
  warmupProbeCount: 256,
});

export const DEFAULT_AREA_SCHEDULER_BENCHMARK_PROFILES = Object.freeze([
  Object.freeze({ id: "healthy", failureEvery: 0 }),
  Object.freeze({ id: "controlled-errors", failureEvery: 100 }),
]);

export async function runAreaSchedulerBenchmarkSuite(options = {}) {
  const config = normalizeConfig(options.config);
  const profiles = normalizeProfiles(options.profiles ?? DEFAULT_AREA_SCHEDULER_BENCHMARK_PROFILES);
  const now = options.performanceNow ?? (() => performance.now());
  const delay = options.delay ?? defaultDelay;
  assert(typeof now === "function", "Area scheduler benchmark performanceNow must be a function");
  assert(typeof delay === "function", "Area scheduler benchmark delay must be a function");

  await warmScheduler(config, delay);
  const benchmarks = [];
  for (const profile of profiles) {
    benchmarks.push(await runProfileComparison({ config, profile, now, delay }));
  }

  return createBenchmarkReport(benchmarks, {
    reportType: "area-scheduler-throughput-comparison",
    benchmarkVersion: AREA_SCHEDULER_BENCHMARK_VERSION,
    schedulerVersion: AREA_PROBE_SCHEDULER_VERSION,
    mode: "deterministic-mock",
    configuration: config,
    profiles,
    limitations: [
      "Local mocked latency; this is not a live Google/API throughput claim.",
      "Compare ratios on the same machine and load profile, not absolute requests per second across machines.",
      "The deterministic failure script validates equal error input; it does not model every production failure burst.",
    ],
  });
}

async function warmScheduler(config, delay) {
  const probeCount = Math.min(config.warmupProbeCount, config.probeCount);
  if (probeCount <= 0) return;
  await runTrial({
    config: { ...config, probeCount, latencyMillis: 0 },
    profile: { id: "warmup", failureEvery: 0 },
    mode: AREA_PROBE_SCHEDULER_MODES.FIXED,
    now: () => performance.now(),
    delay,
    round: -1,
  });
  await runTrial({
    config: { ...config, probeCount, latencyMillis: 0 },
    profile: { id: "warmup", failureEvery: 0 },
    mode: AREA_PROBE_SCHEDULER_MODES.ADAPTIVE,
    now: () => performance.now(),
    delay,
    round: -1,
  });
}

async function runProfileComparison({ config, profile, now, delay }) {
  const fixedRuns = [];
  const adaptiveRuns = [];
  for (let round = 0; round < config.rounds; round += 1) {
    const order = round % 2 === 0
      ? [AREA_PROBE_SCHEDULER_MODES.FIXED, AREA_PROBE_SCHEDULER_MODES.ADAPTIVE]
      : [AREA_PROBE_SCHEDULER_MODES.ADAPTIVE, AREA_PROBE_SCHEDULER_MODES.FIXED];
    for (const mode of order) {
      const trial = await runTrial({ config, profile, mode, now, delay, round });
      (mode === AREA_PROBE_SCHEDULER_MODES.FIXED ? fixedRuns : adaptiveRuns).push(trial);
    }
  }

  const fixed = summarizeRuns(fixedRuns);
  const adaptive = summarizeRuns(adaptiveRuns);
  const speedupRatio = fixed.requestsPerSecond > 0 ? adaptive.requestsPerSecond / fixed.requestsPerSecond : 0;
  const sameWork = fixed.completedProbes === config.probeCount
    && adaptive.completedProbes === config.probeCount
    && fixed.failureCount === adaptive.failureCount;
  const withinErrorBudget = adaptive.errorRate <= config.maximumErrorRate
    && adaptive.errorRate <= fixed.errorRate + Number.EPSILON;
  const materiallyFaster = speedupRatio >= config.minimumSpeedupRatio;
  const scaledConcurrency = adaptive.peakConcurrency > fixed.peakConcurrency;

  return {
    name: `area-scheduler-${profile.id}`,
    type: "area-scheduler",
    mode: "deterministic-mock",
    profile: profile.id,
    probeCount: config.probeCount,
    rounds: config.rounds,
    simulatedLatencyMillis: config.latencyMillis,
    durationMillis: adaptive.durationMillis,
    throughput: {
      conservativeRequestsPerSecond: roundMetric(fixed.requestsPerSecond),
      adaptiveRequestsPerSecond: roundMetric(adaptive.requestsPerSecond),
      speedupRatio: roundMetric(speedupRatio, 3),
    },
    conservative: fixed,
    adaptive,
    quality: {
      sameCompletedProbeCount: fixed.completedProbes === adaptive.completedProbes,
      sameFailureCount: fixed.failureCount === adaptive.failureCount,
      conservativeErrorRate: fixed.errorRate,
      adaptiveErrorRate: adaptive.errorRate,
      configuredErrorBudget: config.maximumErrorRate,
    },
    thresholds: {
      minimumSpeedupRatio: config.minimumSpeedupRatio,
      maximumErrorRate: config.maximumErrorRate,
    },
    checks: {
      sameWork,
      withinErrorBudget,
      materiallyFaster,
      scaledConcurrency,
    },
    passed: sameWork && withinErrorBudget && materiallyFaster && scaledConcurrency,
  };
}

async function runTrial({ config, profile, mode, now, delay, round }) {
  const concurrency = mode === AREA_PROBE_SCHEDULER_MODES.FIXED
    ? config.conservativeConcurrency
    : config.adaptiveMaxConcurrency;
  const scheduler = createAreaProbeScheduler({
    mode,
    concurrency,
    initialConcurrency: config.adaptiveInitialConcurrency,
    minConcurrency: mode === AREA_PROBE_SCHEDULER_MODES.FIXED
      ? config.conservativeConcurrency
      : config.adaptiveMinConcurrency,
    maxConcurrency: config.adaptiveMaxConcurrency,
    policy: {
      healthyWindowSize: config.healthyWindowSize,
      failureWindowSize: config.failureWindowSize,
      minimumFailureSamples: config.minimumFailureSamples,
      failureRateThreshold: config.failureRateThreshold,
    },
  });
  const probes = Array.from({ length: config.probeCount }, (_, index) => index);
  let failureCount = 0;
  const started = now();
  const summary = await scheduler.run({
    probes,
    async execute(probe) {
      await delay(config.latencyMillis);
      const failed = profile.failureEvery > 0 && (probe + 1) % profile.failureEvery === 0;
      if (failed) failureCount += 1;
      return failed
        ? { outcome: "failure", pressure: "transient" }
        : { outcome: "success", pressure: "normal" };
    },
  });
  const durationMillis = Math.max(0.001, now() - started);
  const errorRate = summary.completedProbes > 0 ? failureCount / summary.completedProbes : 0;
  return Object.freeze({
    round,
    mode,
    durationMillis: roundMetric(durationMillis, 3),
    requestsPerSecond: roundMetric(summary.completedProbes / (durationMillis / 1_000)),
    completedProbes: summary.completedProbes,
    failureCount,
    errorRate: roundMetric(errorRate, 6),
    peakConcurrency: summary.peakConcurrency,
    peakTargetConcurrency: summary.peakTargetConcurrency,
    finalConcurrency: summary.finalConcurrency,
  });
}

function summarizeRuns(runs) {
  assert(runs.length > 0, "Area scheduler benchmark requires at least one run");
  const representative = runs[0];
  assert(runs.every((run) => run.completedProbes === representative.completedProbes), "Area scheduler benchmark rounds must complete the same probe count");
  assert(runs.every((run) => run.failureCount === representative.failureCount), "Area scheduler benchmark rounds must observe the same deterministic failures");
  assert(runs.every((run) => run.errorRate === representative.errorRate), "Area scheduler benchmark rounds must preserve the same error rate");
  const durationMillis = median(runs.map((run) => run.durationMillis));
  const requestsPerSecond = median(runs.map((run) => run.requestsPerSecond));
  return {
    mode: representative.mode,
    durationMillis: roundMetric(durationMillis, 3),
    requestsPerSecond: roundMetric(requestsPerSecond),
    completedProbes: representative.completedProbes,
    failureCount: representative.failureCount,
    errorRate: representative.errorRate,
    peakConcurrency: Math.max(...runs.map((run) => run.peakConcurrency)),
    peakTargetConcurrency: Math.max(...runs.map((run) => run.peakTargetConcurrency)),
    finalConcurrency: median(runs.map((run) => run.finalConcurrency)),
    runs,
  };
}

function normalizeConfig(value = {}) {
  const config = { ...DEFAULT_AREA_SCHEDULER_BENCHMARK_CONFIG, ...value };
  for (const key of [
    "probeCount",
    "rounds",
    "conservativeConcurrency",
    "adaptiveInitialConcurrency",
    "adaptiveMinConcurrency",
    "adaptiveMaxConcurrency",
    "healthyWindowSize",
    "failureWindowSize",
    "minimumFailureSamples",
    "warmupProbeCount",
  ]) {
    config[key] = positiveInteger(config[key], key);
  }
  config.latencyMillis = nonNegativeNumber(config.latencyMillis, "latencyMillis");
  config.failureRateThreshold = ratio(config.failureRateThreshold, "failureRateThreshold");
  config.maximumErrorRate = ratio(config.maximumErrorRate, "maximumErrorRate");
  config.minimumSpeedupRatio = positiveNumber(config.minimumSpeedupRatio, "minimumSpeedupRatio");
  assert(config.adaptiveMinConcurrency <= config.adaptiveInitialConcurrency, "adaptiveMinConcurrency must not exceed adaptiveInitialConcurrency");
  assert(config.adaptiveInitialConcurrency <= config.adaptiveMaxConcurrency, "adaptiveInitialConcurrency must not exceed adaptiveMaxConcurrency");
  assert(config.conservativeConcurrency <= config.adaptiveMaxConcurrency, "conservativeConcurrency must not exceed adaptiveMaxConcurrency");
  assert(config.minimumFailureSamples <= config.failureWindowSize, "minimumFailureSamples must not exceed failureWindowSize");
  return Object.freeze(config);
}

function normalizeProfiles(profiles) {
  assert(Array.isArray(profiles) && profiles.length > 0, "Area scheduler benchmark requires profiles");
  const ids = new Set();
  return Object.freeze(profiles.map((profile) => {
    assert(profile && typeof profile === "object", "Area scheduler benchmark profile must be an object");
    const id = String(profile.id ?? "").trim();
    assert(id && !ids.has(id), `Area scheduler benchmark profile id must be unique: ${id}`);
    ids.add(id);
    const failureEvery = Number(profile.failureEvery ?? 0);
    assert(Number.isInteger(failureEvery) && failureEvery >= 0, `${id}.failureEvery must be a non-negative integer`);
    return Object.freeze({ id, failureEvery });
  }));
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function roundMetric(value, digits = 2) {
  return Number(Number(value).toFixed(digits));
}

function defaultDelay(milliseconds) {
  return milliseconds > 0
    ? new Promise((resolve) => setTimeout(resolve, milliseconds))
    : Promise.resolve();
}

function positiveInteger(value, label) {
  const number = Number(value);
  assert(Number.isInteger(number) && number > 0, `${label} must be a positive integer`);
  return number;
}

function nonNegativeNumber(value, label) {
  const number = Number(value);
  assert(Number.isFinite(number) && number >= 0, `${label} must be a non-negative number`);
  return number;
}

function positiveNumber(value, label) {
  const number = Number(value);
  assert(Number.isFinite(number) && number > 0, `${label} must be a positive number`);
  return number;
}

function ratio(value, label) {
  const number = Number(value);
  assert(Number.isFinite(number) && number >= 0 && number <= 1, `${label} must be between 0 and 1`);
  return number;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
