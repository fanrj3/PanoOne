// Consolidated verification check: check-area-benchmarks.
// Merged from: check-area-strategy-runner.mjs, check-area-strategy-baselines.mjs, check-area-scheduler-benchmark.mjs, check-area-validation-datasets.mjs, check-area-baseline-comparison.mjs, check-live-area-baseline-runner.mjs, check-benchmark-reports.mjs.
// Each contract keeps its original assertions; the shared runner stops at the
// first failing contract and names the module it came from.
import fs, { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CURRENT_BASELINE_AREA_IDS, CURRENT_BASELINE_CONCURRENCY, CURRENT_BASELINE_OUTPUT_DIR, CURRENT_BASELINE_STRATEGY_IDS, RECORDED_AREA_BASELINE_SUITE_ID, createAreaBaselineBehaviorFingerprint, normalizeBehaviorSource, recordCurrentAreaStrategyBaselines, validateRecordedAreaBaselineSuite } from "../benchmarks/record-area-strategy-baselines.mjs";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { AREA_VALIDATION_DATASET_VERSION, AREA_VALIDATION_MANIFEST_VERSION, areaValidationDatasetIds, buildAreaValidationManifest, buildMockedAreaValidationDatasets, loadRecordedAreaValidationSuite, serializeAreaValidationDataset, validateAreaValidationDataset } from "../benchmarks/area-validation-datasets.mjs";
import { recordAreaValidationDatasets } from "../benchmarks/record-area-validation-datasets.mjs";
import { createDeterministicAreaTransport } from "../benchmarks/area-strategy-runner.mjs";
import { LIVE_AREA_BASELINE_CONFIRM_ENV, LIVE_AREA_BASELINE_CONFIRM_VALUE, LIVE_AREA_BASELINE_ENABLE_ENV, LIVE_AREA_BASELINE_MODE, LIVE_AREA_BASELINE_OUTPUT_ENV, LIVE_AREA_BASELINE_RUNNER_VERSION, classifyLiveAreaRequest, createLiveAreaProgressReporter, createLiveAreaTransport, formatLiveAreaBaselineHelp, parseLiveAreaBaselineArgs, resolveLiveAreaBaselineCredential, resolveLiveAreaBaselineGate, runLiveAreaBaselineCase, runLiveAreaBaselineCli, validateLiveAreaBaselineReport, writeLiveAreaBaselineReport } from "../benchmarks/live-area-baseline-runner.mjs";

const CONSOLIDATED_CHECKS = [];

async function check_area_strategy_runner() {
  // check-area-strategy-runner.mjs

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertThrows(fn, message) {
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  assert(threw, message);
}

const repoRoot = process.cwd();
const tempOutputRoot = fs.mkdtempSync(path.join(os.tmpdir(), "panoon-area-strategy-runner-"));
process.env.PANOON_BENCH_OUTPUT_DIR = tempOutputRoot;

try {
  const {
    AREA_STRATEGY_RUNNER_MODE,
    AREA_STRATEGY_RUNNER_VERSION,
    buildDeterministicSeedPoints,
    categorizeAreaErrors,
    formatAreaStrategyRunnerHelp,
    formatAreaStrategyRunnerList,
    parseAreaStrategyRunnerArgs,
    runAreaStrategyCase,
    runAreaStrategyCli,
  } = await import("../benchmarks/area-strategy-runner.mjs");
  const { findAreaBaselineSpec } = await import("../benchmarks/area-baseline-areas.mjs");
  const { validateAreaStrategyParityReport } = await import("../benchmarks/area-strategy-contract.mjs");

  const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  assert(packageJson.scripts?.["compare:area-strategy"] === "node scripts/benchmarks/run-area-strategy-comparison.mjs", "package.json must expose compare:area-strategy");
  assert(packageJson.scripts?.["test:area-benchmarks"] === "node --test scripts/tests/area-baseline-archive.test.mjs", "package.json must expose test:area-benchmarks");
  assert(packageJson.scripts?.test?.includes("npm run test:area-benchmarks"), "npm test must include test:area-benchmarks");
  assert(AREA_STRATEGY_RUNNER_VERSION === "p6.1", "Area strategy runner version must be p6.1");
  assert(AREA_STRATEGY_RUNNER_MODE === "deterministic-mock", "Area strategy runner must default to deterministic mock mode");

  const parsed = parseAreaStrategyRunnerArgs([
    "--area", "melbourne-small",
    "--strategy", "fast-geophoto",
    "--probe-limit", "12",
    "--concurrency", "4",
    "--output", "runner-smoke.json",
  ]);
  assert(parsed.command === "run", "Valid args must select the run command");
  assert(parsed.areaId === "melbourne-small" && parsed.strategyId === "fast-geophoto", "CLI must preserve selected area and strategy");
  assert(parsed.probeLimit === 12 && parsed.concurrency === 4, "CLI must parse bounded numeric options");
  assert(parseAreaStrategyRunnerArgs(["--help"]).command === "help", "--help must not require run options");
  assert(parseAreaStrategyRunnerArgs(["--list"]).command === "list", "--list must not require run options");
  assert(formatAreaStrategyRunnerHelp().includes("npm run compare:area-strategy"), "Help must include the runnable npm command");
  assert(formatAreaStrategyRunnerHelp().includes("--allow-optional-strategy"), "Help must explain optional strategy gating");
  assert(formatAreaStrategyRunnerList().includes("melbourne-small"), "List output must include Melbourne");
  assert(formatAreaStrategyRunnerList().includes("new-york-medium"), "List output must include New York");

  assertThrows(() => parseAreaStrategyRunnerArgs(["--strategy", "fast-geophoto"]), "Missing --area must be rejected");
  assertThrows(() => parseAreaStrategyRunnerArgs(["--area", "melbourne-small"]), "Missing --strategy must be rejected");
  assertThrows(
    () => parseAreaStrategyRunnerArgs(["--area", "melbourne-small", "--strategy", "fast-geophoto", "--strategy", "hybrid"]),
    "Multiple strategies must be rejected",
  );
  assertThrows(
    () => parseAreaStrategyRunnerArgs(["--area", "unknown-area", "--strategy", "fast-geophoto"]),
    "Unknown areas must be rejected",
  );
  assertThrows(
    () => parseAreaStrategyRunnerArgs(["--area", "melbourne-small", "--strategy", "progressive-frontier"]),
    "Planned strategies must be rejected",
  );
  assertThrows(
    () => parseAreaStrategyRunnerArgs(["--area", "melbourne-small", "--strategy", "official-metadata"]),
    "Optional strategies must require explicit permission",
  );
  assertThrows(
    () => parseAreaStrategyRunnerArgs(["--area", "melbourne-small", "--strategy", "fast-geophoto", "--probe-limit", "0"]),
    "Invalid probe limits must be rejected",
  );

  const melbourne = findAreaBaselineSpec("melbourne-small");
  const seeds = buildDeterministicSeedPoints(melbourne.boundsCoordinates, 12);
  assert(seeds.length === 12, "Probe subset builder must return the requested count");
  assert(new Set(seeds.map((point) => `${point.lat},${point.lng}`)).size === 12, "Probe subset points must be unique");

  const expectedRequests = {
    "fast-geophoto": 12,
    "dense-rpc-grid": 12,
    hybrid: 12,
    "official-metadata": 12,
  };
  for (const strategyId of Object.keys(expectedRequests)) {
    const clock = deterministicClock();
    const report = await runAreaStrategyCase({
      areaId: "melbourne-small",
      strategyId,
      allowOptionalStrategy: strategyId === "official-metadata",
      probeLimit: 12,
      concurrency: 4,
      now: clock.now,
      performanceNow: clock.performanceNow,
    });
    validateAreaStrategyParityReport(report);
    assert(report.strategies.length === 1, `${strategyId} report must contain exactly one strategy`);
    const strategyCase = report.strategies[0];
    assert(strategyCase.strategyId === strategyId, `${strategyId} report must preserve strategy ID`);
    assert(strategyCase.probes.planned === 12 && strategyCase.probes.checked === 12, `${strategyId} must execute the requested probe subset`);
    assert(strategyCase.probes.failed === 0, `${strategyId} deterministic run must have no failed probes`);
    assert(strategyCase.panoids.unique > 0, `${strategyId} deterministic run must produce PanoIDs`);
    assert(strategyCase.panoids.successResults >= strategyCase.panoids.unique, `${strategyId} accepted observations must cover unique PanoIDs`);
    assert(strategyCase.execution.requestCount === expectedRequests[strategyId], `${strategyId} must report actual deterministic request count`);
    assert(report.service.mode === "deterministic-mock", `${strategyId} report must identify deterministic mode`);
    assert(report.service.strategyVersion === "p2.2", `${strategyId} report must preserve collector strategy version`);
    assert(strategyCase.execution.schedulerVersion === "p6.2-adaptive-v2", `${strategyId} report must preserve scheduler version`);
    assert(strategyCase.execution.schedulerMode === "adaptive-concurrency", `${strategyId} report must preserve scheduler mode`);
    assert(strategyCase.execution.schedulerConcurrency.initial === 4, `${strategyId} report must preserve initial concurrency`);
    assert(strategyCase.execution.schedulerConcurrency.min === 4, `${strategyId} report must preserve minimum concurrency`);
    assert(strategyCase.execution.schedulerConcurrency.max === 4, `${strategyId} report must preserve maximum concurrency`);
  }

  const failedClock = deterministicClock();
  const failedReport = await runAreaStrategyCase({
    areaId: "melbourne-small",
    strategyId: "fast-geophoto",
    probeLimit: 2,
    concurrency: 1,
    now: failedClock.now,
    performanceNow: failedClock.performanceNow,
    collector: async (body, options) => {
      options.onPlan({ progress: { totalLocations: 2 } });
      return {
        checkedLocations: 2,
        successResults: [],
        uniquePanoIds: [],
        errorResults: [{ message: "request timeout" }, { message: "HTTP 503" }],
        observationMetrics: {
          candidateObservations: 0,
          acceptedObservations: 0,
          duplicateObservations: 0,
          filteredObservations: 0,
          probesWithCandidates: 0,
          failedProbes: 2,
        },
        input: { boundsCoordinates: body.boundsCoordinates },
        coverage: {
          strategyVersion: "p2.2",
          executionStrategy: "failure-fixture",
          schedulerVersion: "p6.2-adaptive-v2",
          schedulerMode: "adaptive-concurrency",
        },
      };
    },
  });
  validateAreaStrategyParityReport(failedReport);
  assert(failedReport.strategies[0].state === "failed", "An all-failed strategy run must not be reported as completed");
  assert(failedReport.strategies[0].errorsByCategory.timeout === 1, "Failed reports must preserve timeout categories");
  assert(failedReport.strategies[0].errorsByCategory["http-5xx"] === 1, "Failed reports must preserve HTTP 5xx categories");

  const categorized = categorizeAreaErrors([
    { message: "request timeout" },
    { message: "HTTP 429" },
    { message: "HTTP 503" },
    { message: "quota exceeded" },
    { message: "unexpected JSON" },
    { message: "cancelled" },
  ], 8);
  assert(categorized.timeout === 1, "Timeout errors must have a stable category");
  assert(categorized["http-429"] === 1, "HTTP 429 errors must have a stable category");
  assert(categorized["http-5xx"] === 1, "HTTP 5xx errors must have a stable category");
  assert(categorized.quota === 1 && categorized.parse === 1 && categorized.cancelled === 1, "Known error families must be categorized");
  assert(categorized.unknown === 2, "Unmaterialized failed probes must remain visible as unknown");

  const outputPath = path.join(tempOutputRoot, "cli-report.json");
  const logs = [];
  const clock = deterministicClock();
  const cliResult = await runAreaStrategyCli([
    "--area", "melbourne-small",
    "--strategy", "fast-geophoto",
    "--probe-limit", "8",
    "--concurrency", "2",
    "--output", outputPath,
  ], {
    logger: { log: (value) => logs.push(String(value)) },
    runCase: (options) => runAreaStrategyCase({ ...options, now: clock.now, performanceNow: clock.performanceNow }),
  });
  assert(cliResult.command === "run", "CLI must complete the run command");
  assert(fs.existsSync(outputPath), "CLI must write the requested report path");
  const savedReport = JSON.parse(fs.readFileSync(outputPath, "utf8"));
  validateAreaStrategyParityReport(savedReport);
  assert(savedReport.strategies.length === 1, "Saved report must contain one strategy case");
  assert(logs.some((line) => line.includes("area strategy report ok")), "CLI must print the saved report path");

  const docs = fs.readFileSync(path.join(repoRoot, "docs", "area", "area-strategy-runner.md"), "utf8");
  for (const phrase of [
    "npm run compare:area-strategy",
    "--area melbourne-small",
    "--strategy fast-geophoto",
    "--probe-limit",
    "--allow-optional-strategy",
    "deterministic-mock",
    "does not call live Google APIs",
    "exactly one strategy",
    "benchmark-results/",
  ]) {
    assert(docs.includes(phrase), `area strategy runner docs must mention ${phrase}`);
  }

  const runnerSource = fs.readFileSync(path.join(repoRoot, "scripts", "benchmarks", "area-strategy-runner.mjs"), "utf8");
  assert(runnerSource.includes("collectAreaMetadata"), "Runner must execute the existing collector");
  assert(runnerSource.includes("createDeterministicAreaTransport"), "Runner must use an explicit deterministic transport");
  assert(!runnerSource.includes("GOOGLE_MAPS_API_KEY"), "Runner must not read live Google credentials");

  console.log("area strategy runner ok: single-strategy deterministic reports for four implemented baseline strategies");
} finally {
  fs.rmSync(tempOutputRoot, { recursive: true, force: true });
}

function deterministicClock() {
  let wallClock = Date.UTC(2026, 6, 10, 0, 0, 0);
  let monotonic = 0;
  return {
    now() {
      wallClock += 1;
      return wallClock;
    },
    performanceNow() {
      monotonic += 25;
      return monotonic;
    },
  };
}
}
CONSOLIDATED_CHECKS.push("check-area-strategy-runner.mjs", check_area_strategy_runner);

async function check_area_strategy_baselines() {
  // check-area-strategy-baselines.mjs

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertThrows(fn, message) {
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  assert(threw, message);
}

const repoRoot = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "panoon-recorded-area-baselines-"));

try {
  const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  assert(packageJson.scripts?.["record:area-strategy-baselines"] === "node scripts/benchmarks/record-area-strategy-baselines.mjs", "package.json must expose record:area-strategy-baselines");
  assert(packageJson.scripts?.["test:area-benchmarks"] === "node --test scripts/tests/area-baseline-archive.test.mjs", "package.json must expose test:area-benchmarks");
  assert(packageJson.scripts?.test?.includes("npm run test:area-benchmarks"), "npm test must include test:area-benchmarks");
  const releaseNeutralA = normalizeBehaviorSource("package.json", '{"name":"panoon","version":"0.2.4","scripts":{"test":"node test.js"}}\n');
  const releaseNeutralB = normalizeBehaviorSource("package.json", '{"name":"panoon","version":"0.2.5","scripts":{"test":"node test.js"}}\n');
  assert(releaseNeutralA === releaseNeutralB, "Pure package version bumps must not invalidate Area behavior baselines");
  const fingerprint = createAreaBaselineBehaviorFingerprint();
  assert(fingerprint.algorithm === "sha256-normalized-lf-version-neutral-v2", "Area behavior fingerprint must advertise version-neutral package hashing");

  const canonical = validateRecordedAreaBaselineSuite(CURRENT_BASELINE_OUTPUT_DIR, { requireCanonical: true });
  assert(canonical.manifest.suiteId === RECORDED_AREA_BASELINE_SUITE_ID, "Canonical suite ID must be stable");
  assert(canonical.manifest.selection.concurrency === CURRENT_BASELINE_CONCURRENCY, "Canonical concurrency must be stable");
  assert(canonical.manifest.selection.fullGrid === true && canonical.manifest.selection.probeLimit === null, "Canonical reports must use full planned grids");
  assert(canonical.reports.length === CURRENT_BASELINE_AREA_IDS.length * CURRENT_BASELINE_STRATEGY_IDS.length, "Canonical suite must cover the complete area/strategy matrix");
  assert(canonical.reports.every((report) => report.strategies.length === 1), "Each canonical file must contain one strategy case");
  assert(canonical.reports.every((report) => report.strategies[0].probes.planned === report.strategies[0].probes.checked), "Deterministic canonical runs must check every planned probe");
  assert(canonical.reports.every((report) => report.strategies[0].panoids.unique > 0), "Canonical runs must produce deterministic PanoIDs");
  const melbournePlans = canonical.reports.filter((report) => report.area.id === "melbourne-small").map((report) => report.strategies[0].probes.planned);
  const newYorkPlans = canonical.reports.filter((report) => report.area.id === "new-york-medium").map((report) => report.strategies[0].probes.planned);
  assert(Math.min(...newYorkPlans) > Math.max(...melbournePlans), "New York baseline must exercise a larger probe plan than Melbourne");

  for (const areaId of CURRENT_BASELINE_AREA_IDS) {
    const areaReports = canonical.reports.filter((report) => report.area.id === areaId);
    const cases = new Map(areaReports.map((report) => [report.strategies[0].strategyId, report.strategies[0]]));
    for (const strategyId of CURRENT_BASELINE_STRATEGY_IDS) {
      assert(cases.has(strategyId), `${areaId} canonical suite must include ${strategyId}`);
    }
    const fastGeoPhotoCase = cases.get("fast-geophoto");
    const hybridCase = cases.get("hybrid");
    const rpcCase = cases.get("dense-rpc-grid");
    assert(rpcCase.execution.requestCount === rpcCase.probes.checked, `${areaId} RPC request count must match checked probes`);
    for (const [label, coverageCase] of [["GeoPhoto", fastGeoPhotoCase], ["hybrid", hybridCase]]) {
      assert(coverageCase.execution.requestsByKind.coverage === coverageCase.execution.requestCount, `${areaId} ${label} path must use the coverage tile transport`);
      assert(coverageCase.execution.requestCount >= 1 && coverageCase.execution.requestCount <= coverageCase.probes.checked, `${areaId} ${label} tile requests must stay within checked probes`);
    }
  }

  const summary = fs.readFileSync(canonical.summaryPath, "utf8");
  for (const phrase of [
    "P6.1 Current Strategy Baselines",
    "deterministic local collector baselines",
    "not live Google/API speed or coverage claims",
    "npm run record:area-strategy-baselines",
    "npm run test:area-benchmarks",
  ]) {
    assert(summary.includes(phrase), `Canonical baseline summary must mention ${phrase}`);
  }

  const reportTamperDir = path.join(tempRoot, "report-tamper");
  fs.cpSync(CURRENT_BASELINE_OUTPUT_DIR, reportTamperDir, { recursive: true });
  const reportToTamper = path.join(reportTamperDir, canonical.manifest.reports[0].file);
  fs.appendFileSync(reportToTamper, " ");
  assertThrows(
    () => validateRecordedAreaBaselineSuite(reportTamperDir, { requireCanonical: true }),
    "Report content tampering must be rejected",
  );

  const fingerprintTamperDir = path.join(tempRoot, "fingerprint-tamper");
  fs.cpSync(CURRENT_BASELINE_OUTPUT_DIR, fingerprintTamperDir, { recursive: true });
  const tamperedManifestPath = path.join(fingerprintTamperDir, "manifest.json");
  const tamperedManifest = JSON.parse(fs.readFileSync(tamperedManifestPath, "utf8"));
  tamperedManifest.behaviorFingerprint.combinedSha256 = "0".repeat(64);
  fs.writeFileSync(tamperedManifestPath, `${JSON.stringify(tamperedManifest, null, 2)}\n`);
  assertThrows(
    () => validateRecordedAreaBaselineSuite(fingerprintTamperDir, { requireCanonical: true }),
    "Stale behavior fingerprints must be rejected",
  );

  const generatedSmokeDir = path.join(tempRoot, "generated-smoke");
  const smoke = await recordCurrentAreaStrategyBaselines({
    outputDir: generatedSmokeDir,
    areaIds: ["melbourne-small"],
    strategyIds: ["fast-geophoto"],
    concurrency: 2,
    probeLimit: 8,
    generatedAtMillis: Date.UTC(2026, 6, 10, 0, 0, 0),
  });
  const validatedSmoke = validateRecordedAreaBaselineSuite(generatedSmokeDir);
  assert(smoke.manifest.profile === "custom-verification", "Bounded generated smoke must not claim canonical profile");
  assert(validatedSmoke.reports.length === 1, "Generated smoke must contain the selected single report");
  assert(validatedSmoke.reports[0].strategies[0].probes.checked === 8, "Generated smoke must honor probeLimit");

  const docs = fs.readFileSync(path.join(repoRoot, "docs", "area", "area-strategy-runner.md"), "utf8");
  for (const phrase of [
    "baselines/area-strategy/p6.1/",
    "npm run record:area-strategy-baselines",
    "npm run test:area-benchmarks",
    "six full-grid reports",
    "behavior fingerprint",
  ]) {
    assert(docs.includes(phrase), `Area strategy runner docs must mention ${phrase}`);
  }

  console.log(`recorded area strategy baselines ok: ${canonical.reports.length} canonical reports`);
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true });
}
}
CONSOLIDATED_CHECKS.push("check-area-strategy-baselines.mjs", check_area_strategy_baselines);

async function check_area_scheduler_benchmark() {
  // check-area-scheduler-benchmark.mjs

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const repoRoot = process.cwd();
const tempOutputRoot = fs.mkdtempSync(path.join(os.tmpdir(), "panoon-area-scheduler-benchmark-"));
process.env.PANOON_BENCH_OUTPUT_DIR = tempOutputRoot;

try {
  const {
    assertBenchmarksPassed,
    validateBenchmarkReport,
    writeBenchmarkReport,
  } = await import("../benchmarks/benchmark-report.mjs");
  const {
    AREA_SCHEDULER_BENCHMARK_VERSION,
    runAreaSchedulerBenchmarkSuite,
  } = await import("../benchmarks/area-scheduler-benchmark.mjs");

  const report = await runAreaSchedulerBenchmarkSuite({
    config: {
      probeCount: 64,
      rounds: 2,
      latencyMillis: 2,
      conservativeConcurrency: 2,
      adaptiveInitialConcurrency: 2,
      adaptiveMinConcurrency: 1,
      adaptiveMaxConcurrency: 16,
      healthyWindowSize: 4,
      minimumSpeedupRatio: 1.3,
      maximumErrorRate: 0.02,
      warmupProbeCount: 16,
    },
    profiles: [
      { id: "healthy", failureEvery: 0 },
      { id: "controlled-errors", failureEvery: 50 },
    ],
  });

  validateBenchmarkReport(report);
  assertBenchmarksPassed(report, "Area scheduler benchmark contract");
  assert(report.reportType === "area-scheduler-throughput-comparison", "Scheduler benchmark report type must be stable");
  assert(report.benchmarkVersion === AREA_SCHEDULER_BENCHMARK_VERSION, "Scheduler benchmark version must be stable");
  assert(report.mode === "deterministic-mock", "Scheduler benchmark must remain mocked by default");
  assert(report.benchmarks.length === 2, "Scheduler benchmark must cover healthy and controlled-error profiles");

  for (const benchmark of report.benchmarks) {
    assert(benchmark.conservative.mode === "fixed-concurrency", `${benchmark.name} must use a fixed conservative baseline`);
    assert(benchmark.adaptive.mode === "adaptive-concurrency", `${benchmark.name} must use adaptive scheduling`);
    assert(benchmark.conservative.runs.length === 2 && benchmark.adaptive.runs.length === 2, `${benchmark.name} must preserve every measured round`);
    assert(benchmark.conservative.completedProbes === 64, `${benchmark.name} conservative run must complete every probe`);
    assert(benchmark.adaptive.completedProbes === 64, `${benchmark.name} adaptive run must complete every probe`);
    assert(benchmark.quality.sameCompletedProbeCount, `${benchmark.name} must compare the same completed work`);
    assert(benchmark.quality.sameFailureCount, `${benchmark.name} must compare the same deterministic failures`);
    assert(benchmark.quality.adaptiveErrorRate <= 0.02, `${benchmark.name} must remain inside the error budget`);
    assert(benchmark.throughput.speedupRatio >= 1.3, `${benchmark.name} must show material adaptive throughput improvement`);
    assert(benchmark.adaptive.peakConcurrency > benchmark.conservative.peakConcurrency, `${benchmark.name} must demonstrate adaptive scaling`);
  }

  const outputPath = writeBenchmarkReport("area-scheduler-contract", report);
  assert(fs.existsSync(outputPath), "Scheduler benchmark must write a JSON report");
  const saved = JSON.parse(fs.readFileSync(outputPath, "utf8"));
  validateBenchmarkReport(saved);
  assert(saved.benchmarks.every((benchmark) => benchmark.passed), "Saved scheduler benchmark must preserve pass state");

  const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  assert(packageJson.scripts?.["bench:area-scheduler"] === "node scripts/benchmarks/benchmark-area-scheduler.mjs", "package.json must expose bench:area-scheduler");
  assert(packageJson.scripts?.["test:area-benchmarks"] === "node --test scripts/tests/area-baseline-archive.test.mjs", "package.json must expose test:area-benchmarks");
  assert(packageJson.scripts?.["record:area-scheduler-baseline"] === "node scripts/benchmarks/record-area-scheduler-baseline.mjs", "package.json must expose record:area-scheduler-baseline");
  assert(packageJson.scripts?.test?.includes("npm run test:area-benchmarks"), "npm test must include the lightweight scheduler benchmark contract");

  const docs = fs.readFileSync(path.join(repoRoot, "docs", "benchmarks", "area-scheduler-benchmark.md"), "utf8");
  for (const phrase of [
    "npm run bench:area-scheduler",
    "8,192",
    "fixed-concurrency",
    "adaptive-concurrency",
    "1.5x",
    "2%",
    "deterministic",
    "mocked",
  ]) {
    assert(docs.includes(phrase), `Area scheduler benchmark docs must mention ${phrase}`);
  }

  const baselinePath = path.join(repoRoot, "baselines", "area-scheduler", "p6.2", "adaptive-vs-conservative.json");
  assert(fs.existsSync(baselinePath), "Recorded area scheduler baseline must exist");
  const baseline = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
  validateBenchmarkReport(baseline);
  assert(baseline.reportType === "area-scheduler-throughput-comparison", "Recorded scheduler baseline report type must be stable");
  assert(baseline.benchmarkVersion === AREA_SCHEDULER_BENCHMARK_VERSION, "Recorded scheduler baseline version must match the runner");
  assert(baseline.schedulerVersion === report.schedulerVersion, "Recorded scheduler baseline must use the current scheduler version");
  assert(baseline.configuration?.probeCount === 8_192 && baseline.configuration?.rounds === 3, "Recorded scheduler baseline must use the formal workload");
  assert(baseline.benchmarks?.length === 2 && baseline.benchmarks.every((benchmark) => benchmark.passed), "Recorded scheduler baseline must contain two passing profiles");
  for (const benchmark of baseline.benchmarks) {
    assert(benchmark.conservative?.runs?.length === 3 && benchmark.adaptive?.runs?.length === 3, `${benchmark.name} recorded baseline must preserve three rounds per mode`);
    assert(benchmark.conservative.completedProbes === benchmark.adaptive.completedProbes, `${benchmark.name} recorded baseline must compare equal completed work`);
    assert(benchmark.conservative.failureCount === benchmark.adaptive.failureCount, `${benchmark.name} recorded baseline must compare equal deterministic failures`);
    assert(benchmark.adaptive.errorRate <= benchmark.thresholds.maximumErrorRate, `${benchmark.name} recorded baseline must remain within its error budget`);
    assert(benchmark.adaptive.errorRate <= benchmark.conservative.errorRate + Number.EPSILON, `${benchmark.name} recorded adaptive error rate must not exceed conservative`);
    assert(benchmark.throughput.speedupRatio >= benchmark.thresholds.minimumSpeedupRatio, `${benchmark.name} recorded baseline must meet its speedup threshold`);
    assert(benchmark.adaptive.peakConcurrency > benchmark.conservative.peakConcurrency, `${benchmark.name} recorded baseline must prove adaptive scaling`);
  }

  console.log("area scheduler benchmark contract ok");
} finally {
  fs.rmSync(tempOutputRoot, { recursive: true, force: true });
}
}
CONSOLIDATED_CHECKS.push("check-area-scheduler-benchmark.mjs", check_area_scheduler_benchmark);

async function check_area_validation_datasets() {
  // check-area-validation-datasets.mjs


const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (...parts) => fs.readFileSync(path.join(repoRoot, ...parts), "utf8");

const packageJson = JSON.parse(read("package.json"));
assert.equal(
  packageJson.scripts["test:area-benchmarks"],
  "node scripts/checks/check-area-benchmarks.mjs",
);
assert.equal(
  packageJson.scripts["record:area-validation-datasets"],
  "node scripts/benchmarks/record-area-validation-datasets.mjs",
);
assert.match(packageJson.scripts.test, /test:area-benchmarks/);

assert.deepEqual(areaValidationDatasetIds, [
  "dense-urban-parity",
  "transient-pressure-recovery",
  "filtered-sparse-boundary",
  "cancelled-partial-harvest",
]);
const built = buildMockedAreaValidationDatasets();
assert.equal(built.length, 4);
assert.equal(Object.isFrozen(built), true);
assert.equal(Object.isFrozen(built[0].probes[0]), true);
for (const dataset of built) {
  assert.equal(validateAreaValidationDataset(dataset), dataset);
  assert.deepEqual(JSON.parse(serializeAreaValidationDataset(dataset).toString("utf8")), dataset);
  const serialized = JSON.stringify(dataset);
  assert.equal(/https?:\/\//i.test(serialized), false);
  assert.equal(/AIza[0-9A-Za-z_-]{20,}/.test(serialized), false);
  assert.equal(/\bBearer\s+/i.test(serialized), false);
  for (const probe of dataset.probes) {
    for (const observation of probe.observations) assert.match(observation.panoId, /^mock_/);
  }
}

const byId = new Map(built.map((dataset) => [dataset.datasetId, dataset]));
assert.deepEqual(byId.get("dense-urban-parity").expected, {
  state: "completed",
  plannedProbes: 9,
  checkedProbes: 9,
  completedProbes: 9,
  failedProbes: 0,
  unprocessedProbes: 0,
  emptyProbes: 2,
  candidateObservations: 10,
  acceptedObservations: 10,
  filteredObservations: 0,
  duplicateObservations: 3,
  uniquePanoIdCount: 7,
  errorRate: 0,
  duplicateRatio: 0.3,
  errorsByCategory: {},
  filterReasons: {},
  spatialCoverage: { cellsTotal: 9, cellsWithAcceptedPanoIds: 7, coverageRatio: 0.777778 },
  dateDistribution: { 2020: 1, 2021: 1, 2022: 1, 2023: 1, 2024: 2, 2025: 1 },
  virtualTiming: {
    model: "greedy-fixed-concurrency-v1",
    requestCount: 9,
    totalResponseLatencyMillis: 119,
    durationMillis: 45,
    requestsPerSecond: 200,
    uniquePanoIdsPerSecond: 155.56,
  },
});
assert.deepEqual(byId.get("transient-pressure-recovery").expected.errorsByCategory, {
  timeout: 1,
  "http-429": 1,
  "http-5xx": 1,
});
assert.equal(byId.get("transient-pressure-recovery").expected.errorRate, 0.25);
assert.deepEqual(byId.get("filtered-sparse-boundary").expected.filterReasons, {
  "outside-area": 2,
  date: 2,
  copyright: 2,
});
assert.equal(byId.get("filtered-sparse-boundary").expected.spatialCoverage.coverageRatio, 0.333333);
assert.equal(byId.get("cancelled-partial-harvest").expected.state, "cancelled");
assert.equal(byId.get("cancelled-partial-harvest").expected.unprocessedProbes, 10);

const manifest = buildAreaValidationManifest(built);
assert.equal(manifest.manifestVersion, AREA_VALIDATION_MANIFEST_VERSION);
assert.equal(manifest.datasetVersion, AREA_VALIDATION_DATASET_VERSION);
assert.deepEqual(manifest.summary, {
  datasetCount: 4,
  totalPlannedProbes: 49,
  totalCheckedProbes: 39,
  totalFailedProbes: 5,
  totalUniquePanoIds: 17,
  states: { completed: 3, cancelled: 1 },
});

const recorded = loadRecordedAreaValidationSuite();
assert.deepEqual(recorded.manifest, manifest);
assert.deepEqual(recorded.datasets, [...built].sort((left, right) => left.datasetId.localeCompare(right.datasetId)));

const deterministicDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "panoon-area-validation-record-"));
try {
  const first = recordAreaValidationDatasets({ directory: deterministicDirectory });
  const firstHashes = directoryHashes(deterministicDirectory);
  const second = recordAreaValidationDatasets({ directory: deterministicDirectory });
  assert.deepEqual(second, first);
  assert.deepEqual(directoryHashes(deterministicDirectory), firstHashes);
} finally {
  fs.rmSync(deterministicDirectory, { recursive: true, force: true });
}

const tamperDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "panoon-area-validation-tamper-"));
try {
  fs.cpSync(path.join(repoRoot, "baselines", "area-validation", "p6.5"), tamperDirectory, { recursive: true });
  const target = path.join(tamperDirectory, "dense-urban-parity.json");
  const changed = fs.readFileSync(target, "utf8").replace("Dense urban parity", "Changed urban parity");
  fs.writeFileSync(target, changed, "utf8");
  assert.throws(
    () => loadRecordedAreaValidationSuite({ directory: tamperDirectory }),
    /(?:byte count|hash) does not match manifest/,
  );
} finally {
  fs.rmSync(tamperDirectory, { recursive: true, force: true });
}

const malformed = clone(built[0]);
malformed.expected.uniquePanoIdCount += 1;
assert.throws(() => validateAreaValidationDataset(malformed), /expected metrics do not match probe facts/);

const duplicateProbe = clone(built[0]);
duplicateProbe.probes[1].probeId = duplicateProbe.probes[0].probeId;
assert.throws(() => validateAreaValidationDataset(duplicateProbe), /probes must be unique and row-major/);

const badAcceptedLocation = clone(built[0]);
badAcceptedLocation.probes[0].observations[0].location = { lat: 50, lng: 50 };
assert.throws(() => validateAreaValidationDataset(badAcceptedLocation), /accepted observation violates configured filters/);

const badUnprocessed = clone(built.find((dataset) => dataset.datasetId === "cancelled-partial-harvest"));
badUnprocessed.probes.at(-1).latencyMillis = 1;
assert.throws(() => validateAreaValidationDataset(badUnprocessed), /unprocessed state is not canonical/);

const leakedLocation = clone(built[0]);
leakedLocation.description = "Synthetic deterministic fixture that accidentally references C:\\private\\dataset.json and must fail validation.";
assert.throws(() => validateAreaValidationDataset(leakedLocation), /URL, credential, or local path/);

const source = read("scripts", "benchmarks", "area-validation-datasets.mjs");
for (const marker of [
  AREA_VALIDATION_DATASET_VERSION,
  AREA_VALIDATION_MANIFEST_VERSION,
  "greedy-fixed-concurrency-v1",
  "networkAccess: \"forbidden\"",
  "deriveAreaValidationExpected",
  "loadRecordedAreaValidationSuite",
]) {
  assert.ok(source.includes(marker), `Validation dataset implementation must include ${marker}`);
}
assert.equal(source.includes("fetch("), false, "Validation datasets must not perform network requests");

const docs = read("docs", "area", "area-validation-dataset-schema.md");
for (const marker of [
  AREA_VALIDATION_DATASET_VERSION,
  "dense-urban-parity",
  "transient-pressure-recovery",
  "filtered-sparse-boundary",
  "cancelled-partial-harvest",
  "Virtual Timing",
  "No live",
]) {
  assert.ok(docs.includes(marker), `Validation dataset documentation must include ${marker}`);
}

const p6Plan = read("docs", "plans", "p6-research-grade-area-collection-plan.md");
assert.match(p6Plan, /- \[x\] Add mocked validation datasets\./);

console.log("area validation datasets ok: 4 deterministic scenarios, 49 planned probes, no live network");

function directoryHashes(directory) {
  return Object.fromEntries(
    fs.readdirSync(directory).sort().map((name) => {
      const bytes = fs.readFileSync(path.join(directory, name));
      return [name, crypto.createHash("sha256").update(bytes).digest("hex")];
    }),
  );
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}
}
CONSOLIDATED_CHECKS.push("check-area-validation-datasets.mjs", check_area_validation_datasets);

async function check_area_baseline_comparison() {
  // check-area-baseline-comparison.mjs

const repoRoot = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "panoon-area-comparison-"));
const benchmarkOutput = path.join(tempRoot, "benchmark-output");
const previousBenchmarkOutput = process.env.PANOON_BENCH_OUTPUT_DIR;
const originalFetch = globalThis.fetch;
process.env.PANOON_BENCH_OUTPUT_DIR = benchmarkOutput;
let globalFetchCalls = 0;
globalThis.fetch = async () => {
  globalFetchCalls += 1;
  throw new Error("area comparison test attempted global fetch");
};

try {
  const comparison = await import("../benchmarks/area-baseline-comparison.mjs");
  const live = await import("../benchmarks/live-area-baseline-runner.mjs");
  const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  assert.equal(packageJson.scripts?.["compare:area-baseline-reports"], "node scripts/benchmarks/compare-area-baseline-reports.mjs");
  assert.equal(packageJson.scripts?.["test:area-benchmarks"], "node --test scripts/tests/area-baseline-archive.test.mjs");
  assert(packageJson.scripts?.test?.includes("npm run test:area-benchmarks"), "npm test must include the area comparison contract");
  assert.equal(comparison.AREA_BASELINE_COMPARISON_SCHEMA_VERSION, 1);
  assert.equal(comparison.AREA_BASELINE_COMPARISON_VERSION, "p6.5-area-baseline-comparison-v1");
  assert.equal(comparison.AREA_BASELINE_COMPARISON_REPORT_TYPE, "area-baseline-comparison");

  const canonicalPath = path.join(repoRoot, "baselines", "area-strategy", "p6.1", "melbourne-small--fast-geophoto.json");
  const canonical = JSON.parse(fs.readFileSync(canonicalPath, "utf8"));
  const baselineReport = structuredClone(canonical);
  baselineReport.strategies[0].execution.memoryFootprintBytes = 100_000_000;
  const candidateReport = createCandidateReport(baselineReport);
  const baselinePath = writeJson("baseline.json", baselineReport);
  const candidatePath = writeJson("candidate.json", candidateReport);
  const baseline = comparison.loadAreaBaselineComparisonSource(baselinePath, "baseline");
  const candidate = comparison.loadAreaBaselineComparisonSource(candidatePath, "candidate");
  assert.equal(Object.isFrozen(baseline.report), true, "Loaded source report must be immutable");
  assert.equal(Object.isFrozen(baseline.report.strategies[0]), true, "Loaded source report must be deeply immutable");
  assert.equal(Object.isFrozen(baseline.source), true, "Loaded source descriptor must be immutable");

  const createdAtMillis = Date.UTC(2026, 6, 12, 4, 0, 0);
  const report = comparison.createAreaBaselineComparison({ baseline, candidate }, {
    createdAtMillis,
    comparatorCommit: "comparison123",
  });
  comparison.validateAreaBaselineComparisonReport(report);
  assert.equal(report.reportType, "area-baseline-comparison");
  assert.match(report.comparisonId, /^area-comparison-[0-9a-f]{32}$/);
  assert.equal(report.workload.areaId, "melbourne-small");
  assert.equal(report.workload.strategyId, "fast-geophoto");
  assert.equal(report.workload.mode, "deterministic-mock");
  assert.equal(report.workload.liveFetchTimeoutMs, null);
  assert.equal(report.sources.baseline.fileName, "baseline.json");
  assert.equal(report.sources.candidate.fileName, "candidate.json");
  assert.notEqual(report.sources.baseline.contentSha256, report.sources.candidate.contentSha256);
  assert.equal(JSON.stringify(report).includes(tempRoot), false, "Comparison report must not persist source paths");
  assert.equal(report.metrics.uniquePanoids.delta, 10);
  assert.equal(report.metrics.checkedProbes.delta, -3);
  assert.equal(report.metrics.errorRate.candidate, round(candidateReport.strategies[0].probes.failed / candidateReport.strategies[0].probes.checked));
  assert.equal(report.metrics.durationMillis.delta, 50);
  assert.equal(report.metrics.memoryFootprintBytes.availability, "both");
  assert.equal(report.metrics.memoryFootprintBytes.delta, 10_000_000);
  assert.equal(report.metrics.spatialCellsTotal.change, "unchanged");
  assert.equal(report.metrics.spatialCellsWithPanoids.delta, 1);
  assert(report.comparability.contextChanges.some((change) => change.field === "gitCommit"), "Source commit changes must remain visible");
  assert(report.comparability.contextChanges.some((change) => change.field === "strategyVersion"), "Strategy version changes must remain visible");
  assert.equal(report.comparability.status, "comparable");
  assert.deepEqual(report.comparability.warnings, []);
  assert.equal(hasDecisionKey(report), false, "Comparison report must not contain release-decision fields");

  const outputPath = comparison.writeAreaBaselineComparisonReport(report, null, { tempSuffix: "default-output" });
  assert.equal(path.dirname(outputPath), path.join(benchmarkOutput, "area-comparisons"));
  assert.equal(fs.existsSync(outputPath), true);
  const saved = JSON.parse(fs.readFileSync(outputPath, "utf8"));
  comparison.validateAreaBaselineComparisonReport(saved);
  assert.deepEqual(saved, report);
  expectThrows(() => comparison.writeAreaBaselineComparisonReport(report, null, { tempSuffix: "duplicate" }), /already exists/);
  assert.equal(findTempFiles(path.dirname(outputPath)).length, 0, "Atomic comparison output must not leave temporary files");

  const explicitOutput = path.join(tempRoot, "explicit-comparison.json");
  assert.equal(comparison.writeAreaBaselineComparisonReport(report, explicitOutput, { tempSuffix: "explicit" }), explicitOutput);
  expectThrows(() => comparison.writeAreaBaselineComparisonReport(report, path.join(tempRoot, "wrong.txt")), /\.json extension/);

  const summary = comparison.formatAreaBaselineComparisonSummary(report);
  assert.equal(summary.comparisonId, report.comparisonId);
  assert.equal(summary.metrics.uniquePanoids.delta, 10);
  assert.equal(summary.metrics.memoryFootprintBytes.delta, 10_000_000);
  assert.equal(comparison.parseAreaBaselineComparisonArgs(["--help"]).command, "help");
  assert.deepEqual(comparison.parseAreaBaselineComparisonArgs([
    "--baseline", baselinePath,
    "--candidate", candidatePath,
    "--output", "comparison.json",
  ]), {
    command: "compare",
    baselinePath,
    candidatePath,
    outputPath: "comparison.json",
  });
  expectThrows(() => comparison.parseAreaBaselineComparisonArgs(["--candidate", candidatePath]), /--baseline is required/);
  expectThrows(() => comparison.parseAreaBaselineComparisonArgs(["--baseline", baselinePath]), /--candidate is required/);
  expectThrows(
    () => comparison.parseAreaBaselineComparisonArgs(["--baseline", baselinePath, "--candidate", candidatePath, "--output", "   "]),
    /--output must not be empty/,
  );
  assert(comparison.formatAreaBaselineComparisonHelp().includes("does not emit a pass/fail or release verdict"));

  const cliOutput = path.join(tempRoot, "cli-comparison.json");
  const logs = [];
  const cliResult = await comparison.runAreaBaselineComparisonCli([
    "--baseline", baselinePath,
    "--candidate", candidatePath,
    "--output", cliOutput,
  ], {
    createdAtMillis: createdAtMillis + 1,
    comparatorCommit: "comparison456",
    logger: { log: (value) => logs.push(String(value)) },
  });
  assert.equal(cliResult.command, "compare");
  assert.equal(cliResult.outputPath, cliOutput);
  assert.equal(fs.existsSync(cliOutput), true);
  assert(logs.some((line) => line.startsWith("area baseline comparison saved:")), "CLI must print the saved report path");
  const compactLog = logs.find((line) => line.startsWith("{"));
  assert(compactLog, "CLI must print a compact JSON comparison summary");
  const compact = JSON.parse(compactLog);
  assert.equal(compact.metrics.uniquePanoids.delta, 10);

  expectThrows(
    () => comparison.createAreaBaselineComparison({
      baseline,
      candidate: comparison.loadAreaBaselineComparisonSource(baselinePath, "candidate"),
    }),
    /must not have identical content/,
  );
  const copiedSource = {
    report: baseline.report,
    source: baseline.source,
  };
  expectThrows(
    () => comparison.createAreaBaselineComparison({ baseline: copiedSource, candidate }),
    /must be created by the bounded comparison file loader/,
  );

  testRequiredMismatch("area-id", candidateReport, (value) => { value.area.id = "other-area"; }, /area ID must match/);
  testRequiredMismatch("bounds", candidateReport, (value) => { value.area.boundsCoordinates[0].lat += 0.0001; }, /area bounds must match/);
  testRequiredMismatch("area-size", candidateReport, (value) => { value.area.areaKm2 += 1; }, /area size must match/);
  testRequiredMismatch("crawl", candidateReport, (value) => { value.area.crawlingDistanceMeters += 1; }, /crawl distance must match/);
  testRequiredMismatch("spec", candidateReport, (value) => { value.area.baselineSpecVersion += 1; }, /baseline spec version must match/);
  testRequiredMismatch("strategy", candidateReport, (value) => {
    value.strategies[0].strategyId = "dense-rpc-grid";
    value.summary.fastestStrategyId = "dense-rpc-grid";
    value.summary.densestStrategyId = "dense-rpc-grid";
  }, /strategy ID must match/);
  testRequiredMismatch("probe-limit", candidateReport, (value) => { value.strategies[0].execution.probeLimit = 32; }, /probe limit must match/);
  testRequiredMismatch("concurrency", candidateReport, (value) => { value.strategies[0].execution.concurrency += 1; }, /configured concurrency must match/);
  testRequiredMismatch("coverage-grid", candidateReport, (value) => {
    value.strategies[0].spatialCoverage.columns = 5;
    value.strategies[0].spatialCoverage.rows = 20;
  }, /coverage grid must match/);

  const sameCommitReport = structuredClone(candidateReport);
  sameCommitReport.gitCommit = baselineReport.gitCommit;
  const sameCommitComparison = compareVariant("same-commit", sameCommitReport);
  assert.equal(sameCommitComparison.comparability.status, "caution");
  assert(sameCommitComparison.comparability.warnings.some((warning) => warning.includes("same source commit")));

  const olderReport = structuredClone(candidateReport);
  olderReport.createdAtMillis = baselineReport.createdAtMillis - 1;
  const olderComparison = compareVariant("older", olderReport);
  assert(olderComparison.comparability.warnings.some((warning) => warning.includes("older than")));

  const environmentReport = structuredClone(candidateReport);
  environmentReport.environment.cpuCount += 1;
  const environmentComparison = compareVariant("environment", environmentReport);
  assert(environmentComparison.comparability.contextChanges.some((change) => change.field === "environment.cpuCount"));
  assert(environmentComparison.comparability.warnings.some((warning) => warning.includes("Runtime or machine context differs")));

  const failedReport = structuredClone(candidateReport);
  failedReport.strategies[0].state = "failed";
  const failedComparison = compareVariant("failed-state", failedReport);
  assert(failedComparison.comparability.warnings.some((warning) => warning.includes("not completed")));

  const noMemoryBaseline = structuredClone(baselineReport);
  const noMemoryCandidate = structuredClone(candidateReport);
  delete noMemoryBaseline.strategies[0].execution.memoryFootprintBytes;
  delete noMemoryCandidate.strategies[0].execution.memoryFootprintBytes;
  const noMemoryComparison = comparePair("no-memory", noMemoryBaseline, noMemoryCandidate);
  assert.equal(noMemoryComparison.metrics.memoryFootprintBytes.availability, "none");
  assert.equal(noMemoryComparison.metrics.memoryFootprintBytes.delta, null);
  assert(noMemoryComparison.summary.unavailable.includes("memoryFootprintBytes"));
  const candidateOnlyMemory = structuredClone(noMemoryCandidate);
  candidateOnlyMemory.strategies[0].execution.memoryFootprintBytes = 200_000_000;
  assert.equal(comparePair("candidate-memory", noMemoryBaseline, candidateOnlyMemory).metrics.memoryFootprintBytes.availability, "candidate-only");

  const zeroBaseline = structuredClone(noMemoryBaseline);
  const nonzeroCandidate = structuredClone(noMemoryCandidate);
  zeroBaseline.strategies[0].panoids.unique = 0;
  nonzeroCandidate.strategies[0].panoids.unique = 5;
  const zeroComparison = comparePair("zero-baseline", zeroBaseline, nonzeroCandidate);
  assert.equal(zeroComparison.metrics.uniquePanoids.delta, 5);
  assert.equal(zeroComparison.metrics.uniquePanoids.percentDelta, null);
  const zeroCheckedBaseline = structuredClone(noMemoryBaseline);
  const zeroCheckedCandidate = structuredClone(noMemoryCandidate);
  for (const value of [zeroCheckedBaseline, zeroCheckedCandidate]) {
    value.strategies[0].probes.checked = 0;
    value.strategies[0].probes.dispatched = 0;
  }
  const zeroCheckedComparison = comparePair("zero-checked", zeroCheckedBaseline, zeroCheckedCandidate);
  assert.equal(zeroCheckedComparison.metrics.errorRate.availability, "none");

  const invalidRatio = structuredClone(candidateReport);
  invalidRatio.strategies[0].panoids.duplicateRatio = 1.1;
  expectThrows(() => compareVariant("invalid-ratio", invalidRatio), /ratio metric must be at most 1/);
  const negativeMemory = structuredClone(candidateReport);
  negativeMemory.strategies[0].execution.memoryFootprintBytes = -1;
  expectThrows(() => compareVariant("negative-memory", negativeMemory), /memory footprint must be a non-negative integer/);

  const liveBaselineReport = toLiveReport(structuredClone(canonical), live, canonical.createdAtMillis + 10, "livebase123");
  const liveCandidateSeed = createCandidateReport(structuredClone(canonical));
  delete liveCandidateSeed.strategies[0].execution.memoryFootprintBytes;
  const liveCandidateReport = toLiveReport(liveCandidateSeed, live, canonical.createdAtMillis + 20, "livecandidate123");
  const liveComparison = comparePair("live", liveBaselineReport, liveCandidateReport);
  assert.equal(liveComparison.workload.mode, "live-explicit-opt-in");
  assert.equal(liveComparison.workload.liveFetchTimeoutMs, 10_000);
  const liveTimeoutMismatch = structuredClone(liveCandidateReport);
  liveTimeoutMismatch.liveBaseline.fetchTimeoutMs = 15_000;
  expectThrows(() => comparePair("live-timeout", liveBaselineReport, liveTimeoutMismatch), /live fetch timeout must match/);
  expectThrows(
    () => comparison.createAreaBaselineComparison({
      baseline,
      candidate: loadVariant("live-mode-mismatch", liveCandidateReport, "candidate"),
    }),
    /runner mode must match/,
  );

  const malformedPath = path.join(tempRoot, "malformed.json");
  fs.writeFileSync(malformedPath, "{not-json", "utf8");
  expectThrows(() => comparison.loadAreaBaselineComparisonSource(malformedPath, "baseline"), /valid JSON/);
  const emptyPath = path.join(tempRoot, "empty.json");
  fs.writeFileSync(emptyPath, "", "utf8");
  expectThrows(() => comparison.loadAreaBaselineComparisonSource(emptyPath, "baseline"), /must be 1 to/);
  const oversizedPath = path.join(tempRoot, "oversized.json");
  const oversizedHandle = fs.openSync(oversizedPath, "w");
  fs.ftruncateSync(oversizedHandle, comparison.AREA_BASELINE_COMPARISON_MAX_SOURCE_BYTES + 1);
  fs.closeSync(oversizedHandle);
  expectThrows(() => comparison.loadAreaBaselineComparisonSource(oversizedPath, "baseline"), /must be 1 to/);
  expectThrows(() => comparison.loadAreaBaselineComparisonSource(tempRoot, "baseline"), /regular file/);
  const unsafeNamePath = path.join(tempRoot, "unsafe name.json");
  fs.writeFileSync(unsafeNamePath, `${JSON.stringify(baselineReport)}\n`, "utf8");
  expectThrows(() => comparison.loadAreaBaselineComparisonSource(unsafeNamePath, "baseline"), /safe local JSON filename/);

  const multiStrategy = structuredClone(candidateReport);
  multiStrategy.strategies.push({ ...structuredClone(multiStrategy.strategies[0]), strategyId: "dense-rpc-grid" });
  expectThrows(() => loadVariant("multi-strategy", multiStrategy, "candidate"), /exactly one strategy case/);
  const embeddedComparison = structuredClone(candidateReport);
  embeddedComparison.comparisons = [{
    baselineStrategyId: "fast-geophoto",
    candidateStrategyId: "fast-geophoto",
    uniquePanoidDelta: 0,
    checkedProbeDelta: 0,
    durationDeltaMillis: 0,
    requestsPerSecondDelta: 0,
    interpretation: "same case",
  }];
  expectThrows(() => loadVariant("embedded-comparison", embeddedComparison, "candidate"), /comparisons must be empty/);
  const unsupportedMode = structuredClone(candidateReport);
  unsupportedMode.service.mode = "unknown-mode";
  expectThrows(() => loadVariant("unsupported-mode", unsupportedMode, "candidate"), /mode is not supported/);
  const invalidTimestamp = structuredClone(candidateReport);
  invalidTimestamp.createdAtMillis = 1.5;
  expectThrows(() => loadVariant("invalid-timestamp", invalidTimestamp, "candidate"), /createdAtMillis is invalid/);
  const relativePathContext = structuredClone(candidateReport);
  relativePathContext.gitCommit = "../private";
  expectThrows(() => loadVariant("relative-context", relativePathContext, "candidate"), /must not contain a URL or local path/);

  const staleMetric = structuredClone(report);
  staleMetric.metrics.uniquePanoids.delta += 1;
  expectThrows(() => comparison.validateAreaBaselineComparisonReport(staleMetric), /metric arithmetic is stale/);
  const reorderedMetrics = structuredClone(report);
  reorderedMetrics.metrics = Object.fromEntries(Object.entries(reorderedMetrics.metrics).reverse());
  comparison.validateAreaBaselineComparisonReport(reorderedMetrics);
  assert.deepEqual(comparison.formatAreaBaselineComparisonSummary(reorderedMetrics), summary);
  const staleSummary = structuredClone(report);
  staleSummary.summary.increases = [];
  expectThrows(() => comparison.validateAreaBaselineComparisonReport(staleSummary), /metric summary is stale/);
  const staleId = structuredClone(report);
  staleId.comparisonId = `area-comparison-${"0".repeat(32)}`;
  expectThrows(() => comparison.validateAreaBaselineComparisonReport(staleId), /does not match source hashes/);
  const staleContext = structuredClone(report);
  staleContext.comparability.contextChanges = [];
  expectThrows(() => comparison.validateAreaBaselineComparisonReport(staleContext), /contextChanges are stale/);
  const staleWarning = structuredClone(report);
  staleWarning.comparability.warnings = ["invented warning"];
  staleWarning.comparability.status = "caution";
  expectThrows(() => comparison.validateAreaBaselineComparisonReport(staleWarning), /warnings are stale/);
  const extraField = structuredClone(report);
  extraField.releaseDecision = "allow";
  expectThrows(() => comparison.validateAreaBaselineComparisonReport(extraField), /report fields are invalid/);
  const pathLeak = structuredClone(report);
  pathLeak.sources.baseline.fileName = "C:/secret/baseline.json";
  expectThrows(() => comparison.validateAreaBaselineComparisonReport(pathLeak), /filename is invalid/);
  const urlLeak = structuredClone(report);
  urlLeak.comparatorCommit = "https://private.invalid/commit";
  expectThrows(() => comparison.validateAreaBaselineComparisonReport(urlLeak), /must not contain a URL or local path/);
  const keyLeak = structuredClone(report);
  keyLeak.comparatorCommit = `${"AI"}za${"0".repeat(35)}`;
  expectThrows(() => comparison.validateAreaBaselineComparisonReport(keyLeak), /Google API key material/);

  const docs = fs.readFileSync(path.join(repoRoot, "docs", "benchmarks", "area-baseline-comparison-report.md"), "utf8");
  for (const phrase of [
    "p6.5-area-baseline-comparison-v1",
    "npm run compare:area-baseline-reports",
    "benchmark-results/area-comparisons/",
    "Required Workload Match",
    "uniquePanoids",
    "errorRate",
    "memoryFootprintBytes",
    "does not define tolerance thresholds",
    "does not perform live requests",
    "npm run test:area-benchmarks",
  ]) {
    assert(docs.includes(phrase), `Comparison documentation must mention ${phrase}`);
  }
  const benchmarkDocs = fs.readFileSync(path.join(repoRoot, "docs", "benchmarks", "benchmark-usage.md"), "utf8");
  assert(benchmarkDocs.includes("docs/benchmarks/area-baseline-comparison-report.md"), "Benchmark documentation must link the comparison schema");
  assert(benchmarkDocs.includes("npm run compare:area-baseline-reports"), "Benchmark documentation must show the comparison command");
  const strategySchemaDocs = fs.readFileSync(path.join(repoRoot, "docs", "area", "area-strategy-report-schema.md"), "utf8");
  assert(strategySchemaDocs.includes("area-baseline-comparison"), "Area strategy schema docs must distinguish cross-run comparison reports");
  assert(strategySchemaDocs.includes("docs/benchmarks/area-baseline-comparison-report.md"), "Area strategy schema docs must link the comparison contract");
  const source = fs.readFileSync(path.join(repoRoot, "scripts", "benchmarks", "area-baseline-comparison.mjs"), "utf8");
  assert.equal(source.includes("fetch("), false, "Area comparison implementation must not contain a network path");
  assert.equal(globalFetchCalls, 0, "Area comparison tests must never call global fetch");

  console.log("area baseline comparison ok: source-bound JSON deltas for deterministic and live reports, no verdict or network");

  function testRequiredMismatch(name, sourceReport, mutate, pattern) {
    const variant = structuredClone(sourceReport);
    mutate(variant);
    expectThrows(() => compareVariant(name, variant), pattern);
  }

  function compareVariant(name, variant) {
    return comparison.createAreaBaselineComparison({
      baseline,
      candidate: loadVariant(name, variant, "candidate"),
    }, { createdAtMillis: createdAtMillis + 10, comparatorCommit: "variant123" });
  }

  function comparePair(name, baselineVariant, candidateVariant) {
    const baselineSource = loadVariant(`${name}-baseline`, baselineVariant, "baseline");
    const candidateSource = loadVariant(`${name}-candidate`, candidateVariant, "candidate");
    return comparison.createAreaBaselineComparison({ baseline: baselineSource, candidate: candidateSource }, {
      createdAtMillis: createdAtMillis + 20,
      comparatorCommit: "pair123",
    });
  }

  function loadVariant(name, value, role) {
    return comparison.loadAreaBaselineComparisonSource(writeJson(`${name}.json`, value), role);
  }
} finally {
  globalThis.fetch = originalFetch;
  if (previousBenchmarkOutput === undefined) delete process.env.PANOON_BENCH_OUTPUT_DIR;
  else process.env.PANOON_BENCH_OUTPUT_DIR = previousBenchmarkOutput;
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

function createCandidateReport(baseline) {
  const candidate = structuredClone(baseline);
  candidate.createdAtMillis += 60_000;
  candidate.gitCommit = "candidatecafebabe";
  candidate.service.strategyVersion = "p2.1-candidate";
  const strategy = candidate.strategies[0];
  strategy.execution.schedulerVersion = "p6.2-adaptive-v2-candidate";
  strategy.durationMillis += 50;
  strategy.probes.checked -= 3;
  strategy.probes.dispatched = strategy.probes.checked;
  strategy.probes.skipped = strategy.probes.planned - strategy.probes.checked;
  strategy.probes.failed = 2;
  strategy.panoids.unique += 10;
  strategy.panoids.successResults += 12;
  strategy.panoids.duplicateObservations += 2;
  strategy.panoids.duplicateRatio = round(strategy.panoids.duplicateObservations / strategy.panoids.successResults);
  strategy.errorsByCategory = { "http-5xx": 2 };
  strategy.throughput.requestsPerSecond = Math.max(0, round(strategy.throughput.requestsPerSecond - 25));
  strategy.throughput.panoidsPerSecond = round(strategy.throughput.panoidsPerSecond + 3);
  strategy.spatialCoverage.cellsWithPanoids += 1;
  strategy.spatialCoverage.coverageRatio = round(strategy.spatialCoverage.cellsWithPanoids / strategy.spatialCoverage.cellsTotal);
  strategy.execution.memoryFootprintBytes = 110_000_000;
  return candidate;
}

function toLiveReport(source, live, createdAtMillis, gitCommit) {
  const report = structuredClone(source);
  report.createdAtMillis = createdAtMillis;
  report.gitCommit = gitCommit;
  delete report.strategies[0].execution.memoryFootprintBytes;
  // 覆盖瓦片是 GeoPhoto 路径的当前实现，Live 报告按同类计数。
  const requestKinds = report.strategies[0].execution.requestsByKind ?? {};
  report.strategies[0].execution.requestsByKind = {
    geophoto: Number(requestKinds.geophoto ?? 0) + Number(requestKinds.coverage ?? 0),
    metadata: Number(requestKinds.metadata ?? 0),
    rpc: Number(requestKinds.rpc ?? 0),
  };
  report.service.runnerVersion = live.LIVE_AREA_BASELINE_RUNNER_VERSION;
  report.service.mode = live.LIVE_AREA_BASELINE_MODE;
  report.service.networkAccess = live.LIVE_AREA_BASELINE_MODE;
  report.service.storagePolicy = live.LIVE_AREA_BASELINE_STORAGE_POLICY;
  report.strategies[0].execution.runnerVersion = live.LIVE_AREA_BASELINE_RUNNER_VERSION;
  report.strategies[0].execution.mode = live.LIVE_AREA_BASELINE_MODE;
  report.liveBaseline = {
    schemaVersion: live.LIVE_AREA_BASELINE_SCHEMA_VERSION,
    runnerVersion: live.LIVE_AREA_BASELINE_RUNNER_VERSION,
    networkAccess: live.LIVE_AREA_BASELINE_MODE,
    storagePolicy: live.LIVE_AREA_BASELINE_STORAGE_POLICY,
    credentialSource: "none",
    credentialsPersisted: false,
    fetchTimeoutMs: 10_000,
  };
  live.validateLiveAreaBaselineReport(report);
  return report;
}

function writeJson(name, value) {
  const filePath = path.join(tempRoot, name);
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  return filePath;
}

function findTempFiles(directory) {
  return fs.readdirSync(directory).filter((name) => name.endsWith(".tmp"));
}

function hasDecisionKey(value) {
  if (Array.isArray(value)) return value.some(hasDecisionKey);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, child]) => {
    return /^(?:passed|failed|verdict|blocking|releaseDecision)$/i.test(key) || hasDecisionKey(child);
  });
}

function round(value) {
  return Number(Number(value).toFixed(6));
}

function expectThrows(fn, pattern) {
  assert.throws(fn, pattern);
}
}
CONSOLIDATED_CHECKS.push("check-area-baseline-comparison.mjs", check_area_baseline_comparison);

async function check_live_area_baseline_runner() {
  // check-live-area-baseline-runner.mjs

const repoRoot = process.cwd();
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "panoon-live-area-baseline-"));
const originalFetch = globalThis.fetch;
let unexpectedGlobalFetches = 0;
globalThis.fetch = async () => {
  unexpectedGlobalFetches += 1;
  throw new Error("unexpected global fetch");
};

try {
  const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  assert.equal(packageJson.scripts?.["compare:area-strategy:live"], "node scripts/benchmarks/run-live-area-baseline.mjs");
  assert.equal(packageJson.scripts?.["test:area-benchmarks"], "node --test scripts/tests/area-baseline-archive.test.mjs");
  assert(packageJson.scripts?.test?.includes("npm run test:area-benchmarks"), "npm test must include the offline benchmark gate");
  assert.equal(LIVE_AREA_BASELINE_RUNNER_VERSION, "p6.5-live-area-baseline-v1");
  assert.equal(LIVE_AREA_BASELINE_MODE, "live-explicit-opt-in");

  const parsed = parseLiveAreaBaselineArgs([
    "--area", "melbourne-small",
    "--strategy", "fast-geophoto",
    "--probe-limit", "16",
    "--concurrency", "8",
    "--timeout-ms", "12000",
  ]);
  assert.deepEqual(parsed, {
    command: "run",
    areaId: "melbourne-small",
    strategyId: "fast-geophoto",
    allowOptionalStrategy: false,
    probeLimit: 16,
    concurrency: 8,
    fetchTimeoutMs: 12_000,
  });
  assert.equal(parseLiveAreaBaselineArgs(["--help"]).command, "help");
  assert.equal(parseLiveAreaBaselineArgs(["--list"]).command, "list");
  expectThrows(() => parseLiveAreaBaselineArgs(["--strategy", "fast-geophoto"]), /--area is required/);
  expectThrows(() => parseLiveAreaBaselineArgs(["--area", "melbourne-small"]), /Exactly one --strategy/);
  expectThrows(
    () => parseLiveAreaBaselineArgs(["--area", "melbourne-small", "--strategy", "official-metadata"]),
    /requires --allow-optional-strategy/,
  );
  expectThrows(
    () => parseLiveAreaBaselineArgs(["--area", "melbourne-small", "--strategy", "fast-geophoto", "--concurrency", "0"]),
    /--concurrency must be an integer/,
  );
  expectThrows(
    () => parseLiveAreaBaselineArgs(["--area", "melbourne-small", "--strategy", "fast-geophoto", "--timeout-ms", "200"]),
    /--timeout-ms must be an integer/,
  );

  assert.equal(classifyLiveAreaRequest("https://maps.googleapis.com/maps/api/streetview/metadata?location=1%2C2&key=redacted"), "metadata");
  assert.equal(classifyLiveAreaRequest("https://maps.googleapis.com/maps/api/js/GeoPhotoService.SingleImageSearch?pb=x"), "geophoto");
  assert.equal(classifyLiveAreaRequest("https://www.google.com/maps/photometa/ac/v1?pb=!1m1!1smaps_sv.tactile!6m3!1i1!2i2!3i17!8b1"), "geophoto");
  assert.equal(classifyLiveAreaRequest("https://www.google.com/$rpc/google.internal.maps.mapsjs.v1.MapsJsInternalService/SingleImageSearch"), "rpc");
  expectThrows(() => classifyLiveAreaRequest("http://maps.googleapis.com/maps/api/streetview/metadata"), /HTTPS only/);
  expectThrows(() => classifyLiveAreaRequest("https://maps.googleapis.com:444/maps/api/streetview/metadata"), /non-default ports/);
  expectThrows(() => classifyLiveAreaRequest("https://maps.googleapis.com/maps/api/streetview"), /non-allowlisted target/);
  expectThrows(() => classifyLiveAreaRequest("https://127.0.0.1/private"), /non-allowlisted target/);

  const transportCalls = [];
  const transport = createLiveAreaTransport({
    fetchImpl: async (input, init) => {
      transportCalls.push({ input: String(input), redirect: init.redirect, signal: init.signal });
      return { ok: true, status: 200 };
    },
  });
  await transport.fetchImpl("https://maps.googleapis.com/maps/api/streetview/metadata?location=1%2C2");
  await transport.fetchImpl("https://maps.googleapis.com/maps/api/js/GeoPhotoService.SingleImageSearch?pb=x");
  await transport.fetchImpl("https://www.google.com/$rpc/google.internal.maps.mapsjs.v1.MapsJsInternalService/SingleImageSearch", { method: "POST" });
  await expectRejects(
    () => transport.fetchImpl("https://maps.googleapis.com/maps/api/streetview/metadata?location=1%2C2", { method: "POST" }),
    /requires GET for metadata/,
  );
  assert(transportCalls.every((call) => call.redirect === "error"), "Live transport must reject redirects");
  assert(transportCalls.every((call) => call.signal instanceof AbortSignal), "Live transport must apply a timeout signal to every request kind");
  expectThrows(() => createLiveAreaTransport({ fetchImpl: async () => ({ ok: true }), timeoutMs: 200 }), /timeoutMs must be an integer/);
  assert.deepEqual(transport.snapshot(), {
    mode: LIVE_AREA_BASELINE_MODE,
    requestCount: 3,
    requestsByKind: { geophoto: 1, rpc: 1, metadata: 1 },
  });

  const validEnv = createGateEnvironment(tempRoot);
  expectThrows(() => resolveLiveAreaBaselineGate({}, { repoRoot }), new RegExp(LIVE_AREA_BASELINE_ENABLE_ENV));
  expectThrows(
    () => resolveLiveAreaBaselineGate({ [LIVE_AREA_BASELINE_ENABLE_ENV]: "1" }, { repoRoot }),
    new RegExp(LIVE_AREA_BASELINE_CONFIRM_ENV),
  );
  expectThrows(
    () => resolveLiveAreaBaselineGate({
      [LIVE_AREA_BASELINE_ENABLE_ENV]: "1",
      [LIVE_AREA_BASELINE_CONFIRM_ENV]: LIVE_AREA_BASELINE_CONFIRM_VALUE,
      [LIVE_AREA_BASELINE_OUTPUT_ENV]: "relative-output",
    }, { repoRoot }),
    /absolute path/,
  );
  expectThrows(
    () => resolveLiveAreaBaselineGate(createGateEnvironment(path.join(repoRoot, "benchmark-results", "live")), { repoRoot }),
    /outside the repository/,
  );
  const gate = resolveLiveAreaBaselineGate(validEnv, { repoRoot });
  assert.equal(gate.outputDir, path.resolve(tempRoot));

  const ignoredAmbientKey = ["ignored", "for", "default", "strategy"].join("-");
  assert.deepEqual(resolveLiveAreaBaselineCredential("fast-geophoto", {
    GOOGLE_MAPS_API_KEY: ignoredAmbientKey,
  }), { googleMapsKey: "", source: "none" });
  const inlineCredentialValue = "test-live-inline-key-123456";
  assert.deepEqual(resolveLiveAreaBaselineCredential("official-metadata", {
    GOOGLE_MAPS_API_KEY: inlineCredentialValue,
  }), { googleMapsKey: inlineCredentialValue, source: "environment-variable" });
  expectThrows(
    () => resolveLiveAreaBaselineCredential("official-metadata", {
      GOOGLE_MAPS_API_KEY: inlineCredentialValue,
      GOOGLE_MAPS_API_KEY_FILE: path.join(tempRoot, "key.txt"),
    }),
    /cannot both be set/,
  );
  expectThrows(
    () => resolveLiveAreaBaselineCredential("official-metadata", { GOOGLE_MAPS_API_KEY_FILE: "key.txt" }),
    /absolute path/,
  );
  expectThrows(
    () => resolveLiveAreaBaselineCredential("official-metadata", { GOOGLE_MAPS_API_KEY_FILE: path.join(repoRoot, "package.json") }),
    /outside the repository/,
  );
  const keyFile = path.join(tempRoot, "live-key.txt");
  fs.writeFileSync(keyFile, "test-live-file-key-654321\n", "utf8");
  assert.deepEqual(resolveLiveAreaBaselineCredential("official-metadata", {
    GOOGLE_MAPS_API_KEY_FILE: keyFile,
  }), { googleMapsKey: "test-live-file-key-654321", source: "environment-file" });

  await expectRejects(
    () => runLiveAreaBaselineCase({
      gate: Object.freeze({ ...gate }),
      areaId: "melbourne-small",
      strategyId: "fast-geophoto",
      credential: { googleMapsKey: "", source: "none" },
    }),
    /validated live area baseline environment gate/,
  );
  await expectRejects(
    () => runLiveAreaBaselineCase({
      gate,
      areaId: "melbourne-small",
      strategyId: "official-metadata",
      allowOptionalStrategy: true,
      credential: { googleMapsKey: "", source: "none" },
    }),
    /requires a live Google Maps key/,
  );
  await expectRejects(
    () => runLiveAreaBaselineCase({
      gate,
      areaId: "melbourne-small",
      strategyId: "fast-geophoto",
      credential: { googleMapsKey: inlineCredentialValue, source: "environment-variable" },
    }),
    /must not receive Google credentials/,
  );

  const deterministicTransport = createDeterministicAreaTransport();
  const liveWrappedFixture = createLiveAreaTransport({ fetchImpl: deterministicTransport.fetchImpl });
  const firstClock = deterministicClock(Date.UTC(2026, 6, 12, 1, 0, 0));
  const report = await runLiveAreaBaselineCase({
    gate,
    areaId: "melbourne-small",
    strategyId: "fast-geophoto",
    allowOptionalStrategy: false,
    probeLimit: 9,
    concurrency: 3,
    fetchTimeoutMs: 10_000,
    credential: { googleMapsKey: "", source: "none" },
    transport: liveWrappedFixture,
    now: firstClock.now,
    performanceNow: firstClock.performanceNow,
  });
  validateLiveAreaBaselineReport(report);
  assert.equal(report.service.mode, LIVE_AREA_BASELINE_MODE);
  assert.equal(report.strategies[0].execution.requestCount, 9);
  assert.equal(report.strategies[0].panoids.unique > 0, true);
  assert.equal(report.liveBaseline.credentialSource, "none");
  assert.equal(report.liveBaseline.fetchTimeoutMs, 10_000);
  assert.equal(JSON.stringify(report).includes(gate.outputDir), false, "External output path must not leak into report JSON");
  const reportPath = writeLiveAreaBaselineReport(report, gate, { tempSuffix: "test-one" });
  assert.equal(path.dirname(reportPath), fs.realpathSync.native(tempRoot));
  assert.equal(fs.existsSync(reportPath), true);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(reportPath).mode & 0o777, 0o600, "Live report must remain owner-readable and owner-writable only");
  }
  const savedReport = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  validateLiveAreaBaselineReport(savedReport);
  assert.equal(JSON.stringify(savedReport).includes(inlineCredentialValue), false);
  expectThrows(() => writeLiveAreaBaselineReport(report, gate, { tempSuffix: "duplicate" }), /already exists/);
  assert.equal(fs.readdirSync(tempRoot).some((name) => name.endsWith(".tmp")), false, "Atomic writer must not leave temporary files");

  const officialFixture = createDeterministicAreaTransport();
  const officialClock = deterministicClock(Date.UTC(2026, 6, 12, 2, 0, 0));
  const officialReport = await runLiveAreaBaselineCase({
    gate,
    areaId: "melbourne-small",
    strategyId: "official-metadata",
    allowOptionalStrategy: true,
    probeLimit: 4,
    concurrency: 2,
    fetchTimeoutMs: 10_000,
    credential: { googleMapsKey: inlineCredentialValue, source: "environment-variable" },
    transport: createLiveAreaTransport({ fetchImpl: officialFixture.fetchImpl }),
    now: officialClock.now,
    performanceNow: officialClock.performanceNow,
  });
  validateLiveAreaBaselineReport(officialReport);
  assert.equal(officialReport.liveBaseline.credentialSource, "environment-variable");
  assert.equal(officialReport.strategies[0].execution.requestsByKind.metadata, 4);
  assert.equal(JSON.stringify(officialReport).includes(inlineCredentialValue), false, "Official key must not leak into report JSON");
  const invalidTimeoutReport = structuredClone(officialReport);
  invalidTimeoutReport.liveBaseline.fetchTimeoutMs = 0;
  expectThrows(() => validateLiveAreaBaselineReport(invalidTimeoutReport), /fetchTimeoutMs is invalid/);
  const mismatchedRequestReport = structuredClone(officialReport);
  mismatchedRequestReport.strategies[0].execution.requestCount += 1;
  expectThrows(() => validateLiveAreaBaselineReport(mismatchedRequestReport), /must equal requestsByKind total/);
  const unexpectedRequestKindReport = structuredClone(officialReport);
  unexpectedRequestKindReport.strategies[0].execution.requestsByKind.geophoto = 1;
  unexpectedRequestKindReport.strategies[0].execution.requestCount += 1;
  expectThrows(() => validateLiveAreaBaselineReport(unexpectedRequestKindReport), /unexpected geophoto requests/);
  const leakedKeyReport = structuredClone(officialReport);
  leakedKeyReport.summary.recommendedNextAction = `${"AI"}za${"0".repeat(35)}`;
  expectThrows(() => validateLiveAreaBaselineReport(leakedKeyReport), /must not persist Google API key material/);
  const extraSecretFieldReport = structuredClone(officialReport);
  extraSecretFieldReport.liveBaseline.secret = "not-allowed";
  expectThrows(() => validateLiveAreaBaselineReport(extraSecretFieldReport), /metadata fields are invalid/);

  let blockedFetches = 0;
  await expectRejects(
    () => runLiveAreaBaselineCli([
      "--area", "melbourne-small",
      "--strategy", "fast-geophoto",
      "--probe-limit", "2",
    ], {
      env: {},
      fetchImpl: async () => {
        blockedFetches += 1;
        throw new Error("gate failed to block fetch");
      },
      logger: silentLogger(),
    }),
    new RegExp(LIVE_AREA_BASELINE_ENABLE_ENV),
  );
  assert.equal(blockedFetches, 0, "Missing environment gates must fail before transport or fetch creation");
  await runLiveAreaBaselineCli(["--help"], { env: {}, logger: silentLogger() });
  await runLiveAreaBaselineCli(["--list"], { env: {}, logger: silentLogger() });
  assert.equal(blockedFetches, 0, "Help and list commands must remain non-networked");

  const cliOutputDir = path.join(tempRoot, "cli-output");
  const cliEnv = createGateEnvironment(cliOutputDir);
  const cliFixture = createDeterministicAreaTransport();
  const cliClock = deterministicClock(Date.UTC(2026, 6, 12, 3, 0, 0));
  const cliLogs = [];
  const cliResult = await runLiveAreaBaselineCli([
    "--area", "melbourne-small",
    "--strategy", "fast-geophoto",
    "--probe-limit", "6",
    "--concurrency", "2",
  ], {
    env: cliEnv,
    repoRoot,
    fetchImpl: cliFixture.fetchImpl,
    now: cliClock.now,
    performanceNow: cliClock.performanceNow,
    logger: { log: (value) => cliLogs.push(String(value)) },
  });
  assert.equal(cliResult.command, "run");
  assert.equal(path.dirname(cliResult.outputPath), fs.realpathSync.native(cliOutputDir));
  assert.equal(fs.existsSync(cliResult.outputPath), true);
  assert(cliLogs.some((line) => line.startsWith("live area plan:")), "CLI must show the planned probe count");
  assert(cliLogs.some((line) => line.startsWith("live area progress:")), "CLI must show bounded live progress");
  assert(cliLogs.some((line) => line.startsWith("live area baseline saved:")), "CLI must show the external saved path");

  const progressLogs = [];
  const progressReporter = createLiveAreaProgressReporter({ log: (value) => progressLogs.push(String(value)) });
  progressReporter.onPlan({ progress: { totalLocations: 10 } });
  progressReporter.onProgress({ checkedLocations: 5, totalLocations: 10, uniquePanoIds: 3, errorCount: 1 });
  progressReporter.onProgress({ checkedLocations: 5, totalLocations: 10, uniquePanoIds: 3, errorCount: 1 });
  assert.deepEqual(progressLogs, [
    "live area plan: 10 probes",
    "live area progress: 5/10 (50%), 3 unique, 1 errors",
  ]);

  const help = formatLiveAreaBaselineHelp();
  for (const phrase of [
    "compare:area-strategy:live",
    LIVE_AREA_BASELINE_ENABLE_ENV,
    LIVE_AREA_BASELINE_CONFIRM_ENV,
    LIVE_AREA_BASELINE_CONFIRM_VALUE,
    LIVE_AREA_BASELINE_OUTPUT_ENV,
    "outside this repository",
    "never accepted as CLI arguments",
  ]) {
    assert(help.includes(phrase), `Live runner help must mention ${phrase}`);
  }

  const docs = fs.readFileSync(path.join(repoRoot, "docs", "benchmarks", "live-area-baseline-runner.md"), "utf8");
  for (const phrase of [
    "Default-Deny",
    "npm run compare:area-strategy:live",
    LIVE_AREA_BASELINE_ENABLE_ENV,
    LIVE_AREA_BASELINE_CONFIRM_ENV,
    LIVE_AREA_BASELINE_OUTPUT_ENV,
    LIVE_AREA_BASELINE_CONFIRM_VALUE,
    "outside the repository",
    "does not perform live requests",
    "three fixed HTTPS request targets",
    "never committed",
  ]) {
    assert(docs.includes(phrase), `Live runner docs must mention ${phrase}`);
  }
  const source = fs.readFileSync(path.join(repoRoot, "scripts", "benchmarks", "live-area-baseline-runner.mjs"), "utf8");
  assert(!source.includes("--server"), "Live runner must not expose a server endpoint argument");
  assert(!source.includes("--api-key"), "Live runner must not expose a credential argument");
  assert(source.includes("redirect: \"error\""), "Live transport must reject redirects");
  assert.equal(unexpectedGlobalFetches, 0, "Offline contract tests must never call global fetch");

  console.log("live area baseline runner ok: triple-gated, allowlisted, external-only, and offline-tested");
} finally {
  globalThis.fetch = originalFetch;
  fs.rmSync(tempRoot, { recursive: true, force: true });
}

function createGateEnvironment(outputDir) {
  return {
    [LIVE_AREA_BASELINE_ENABLE_ENV]: "1",
    [LIVE_AREA_BASELINE_CONFIRM_ENV]: LIVE_AREA_BASELINE_CONFIRM_VALUE,
    [LIVE_AREA_BASELINE_OUTPUT_ENV]: outputDir,
  };
}

function deterministicClock(start) {
  let wallClock = start;
  let monotonic = 0;
  return {
    now() {
      wallClock += 1;
      return wallClock;
    },
    performanceNow() {
      monotonic += 25;
      return monotonic;
    },
  };
}

function silentLogger() {
  return { log() {} };
}

function expectThrows(fn, pattern) {
  assert.throws(fn, pattern);
}

async function expectRejects(fn, pattern) {
  await assert.rejects(fn, pattern);
}
}
CONSOLIDATED_CHECKS.push("check-live-area-baseline-runner.mjs", check_live_area_baseline_runner);

async function check_benchmark_reports() {
  // check-benchmark-reports.mjs

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const repoRoot = process.cwd();
const tempOutputRoot = fs.mkdtempSync(path.join(os.tmpdir(), "panoon-benchmark-report-"));
process.env.PANOON_BENCH_OUTPUT_DIR = tempOutputRoot;

try {
  const {
    assertBenchmarksPassed,
    createBenchmarkReport,
    validateBenchmarkReport,
    writeBenchmarkReport,
  } = await import("../benchmarks/benchmark-report.mjs");

  const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const usageDoc = fs.readFileSync(path.join(repoRoot, "docs", "benchmarks", "benchmark-usage.md"), "utf8");
  const interpretationDoc = fs.readFileSync(path.join(repoRoot, "docs", "benchmarks", "area-benchmark-regression-interpretation.md"), "utf8");
  const expectedScripts = {
    "bench:area-metadata": "node scripts/benchmarks/benchmark-area-metadata.mjs",
    "bench:area-scheduler": "node scripts/benchmarks/benchmark-area-scheduler.mjs",
    "bench:image-download": "node scripts/benchmarks/benchmark-image-download.mjs",
    "bench:stop-latency": "node scripts/benchmarks/benchmark-stop-latency.mjs",
    "test:area-benchmarks": "node --test scripts/tests/area-baseline-archive.test.mjs",
  };
  for (const [name, command] of Object.entries(expectedScripts)) {
    assert(packageJson.scripts?.[name] === command, `package.json must expose ${name}`);
  }
  assert(packageJson.scripts?.test?.includes("npm run test:area-benchmarks"), "npm test must include test:area-benchmarks");

  for (const phrase of [
    "npm run bench:area-metadata",
    "npm run bench:area-scheduler",
    "npm run bench:image-download",
    "npm run bench:stop-latency",
    "npm run test:area-benchmarks",
    "benchmark-results/",
    "PANOON_BENCH_OUTPUT_DIR",
    "schemaVersion",
    "createdAtMillis",
    "gitCommit",
    "appVersion",
    "durationMillis",
    "throughput",
    "passed",
    "mocked by default",
    "should not call live Google APIs",
  ]) {
    assert(usageDoc.includes(phrase), `docs/benchmarks/benchmark-usage.md must mention ${phrase}`);
  }
  assert(usageDoc.includes("docs/benchmarks/area-benchmark-regression-interpretation.md"), "Benchmark usage must link the interpretation guide");

  for (const heading of [
    "## Evidence Classes",
    "## Vocabulary",
    "## Start With Comparability",
    "## Read Quality Before Speed",
    "## Read Efficiency And Performance Together",
    "## Repetition And Noise",
    "## Deterministic Interpretation",
    "## Live Interpretation",
    "## Common Multi-Metric Patterns",
    "## Human Interpretation Labels",
    "## Dedicated Benchmark Results",
    "## Baseline Acceptance And Retention",
    "## Review Record Template",
  ]) {
    assert(interpretationDoc.includes(heading), `Interpretation guide must contain ${heading}`);
  }
  for (const phrase of [
    "has no universal pass/fail threshold",
    "complementary, not interchangeable",
    "candidate - baseline",
    "`comparable` means",
    "`caution` means",
    "Run at least five paired measured rounds",
    "Alternate order",
    "MAD = median(abs(x - median))",
    "relative spread (%)",
    "ordinary baseline run-to-run spread as inconclusive",
    "quality metrics remain primary",
    "Street View panoramas can be added, removed, replaced, or re-dated",
    "No material evidence of regression",
    "Candidate tradeoff",
    "Suspected regression",
    "Confirmed regression",
    "Inconclusive",
    "not fields emitted by the generic comparator",
    "Do not hand-edit a source or comparison report",
    "Comparison ID:",
    "Human interpretation label:",
  ]) {
    assert(interpretationDoc.includes(phrase), `Interpretation guide must mention ${phrase}`);
  }
  for (const relatedDoc of [
    "docs/area/area-validation-dataset-schema.md",
    "docs/area/area-strategy-runner.md",
    "docs/benchmarks/live-area-baseline-runner.md",
    "docs/benchmarks/area-baseline-comparison-report.md",
    "docs/benchmarks/area-scheduler-benchmark.md",
    "docs/benchmarks/benchmark-usage.md",
  ]) {
    assert(interpretationDoc.includes(relatedDoc), `Interpretation guide must link ${relatedDoc}`);
  }
  for (const relatedDoc of [
    "area/area-validation-dataset-schema.md",
    "area/area-strategy-runner.md",
    "benchmarks/live-area-baseline-runner.md",
    "benchmarks/area-baseline-comparison-report.md",
    "benchmarks/area-scheduler-benchmark.md",
  ]) {
    const content = fs.readFileSync(path.join(repoRoot, "docs", relatedDoc), "utf8");
    assert(content.includes("docs/benchmarks/area-benchmark-regression-interpretation.md"), `${relatedDoc} must link the interpretation guide`);
  }

  for (const file of [
    "scripts/benchmarks/benchmark-area-metadata.mjs",
    "scripts/benchmarks/benchmark-image-download.mjs",
    "scripts/benchmarks/benchmark-stop-latency.mjs",
  ]) {
    const source = fs.readFileSync(path.join(repoRoot, file), "utf8");
    assert(source.includes("createBenchmarkReport"), `${file} must create reports through benchmark-report.mjs`);
    assert(source.includes("writeBenchmarkReport"), `${file} must write reports through benchmark-report.mjs`);
    assert(source.includes("assertBenchmarksPassed"), `${file} must assert benchmark pass status through benchmark-report.mjs`);
  }

  const schedulerLibrary = fs.readFileSync(path.join(repoRoot, "scripts", "benchmarks", "area-scheduler-benchmark.mjs"), "utf8");
  const schedulerCli = fs.readFileSync(path.join(repoRoot, "scripts", "benchmarks", "benchmark-area-scheduler.mjs"), "utf8");
  assert(schedulerLibrary.includes("createBenchmarkReport"), "area-scheduler-benchmark.mjs must create reports through benchmark-report.mjs");
  assert(schedulerCli.includes("writeBenchmarkReport"), "benchmark-area-scheduler.mjs must write reports through benchmark-report.mjs");
  assert(schedulerCli.includes("assertBenchmarksPassed"), "benchmark-area-scheduler.mjs must assert benchmark pass status through benchmark-report.mjs");

  const report = createBenchmarkReport([
    {
      name: "schema-smoke",
      durationMillis: 1,
      throughput: { requestsPerSecond: 1 },
      passed: true,
    },
  ]);
  validateBenchmarkReport(report);
  const outputPath = writeBenchmarkReport("schema-smoke", report);
  assert(fs.existsSync(outputPath), "Benchmark report writer should create a JSON file");
  const saved = JSON.parse(fs.readFileSync(outputPath, "utf8"));
  validateBenchmarkReport(saved);
  assertBenchmarksPassed(saved, "Benchmark report schema smoke");

  console.log("benchmark report schema ok");
} finally {
  fs.rmSync(tempOutputRoot, { recursive: true, force: true });
}
}
CONSOLIDATED_CHECKS.push("check-benchmark-reports.mjs", check_benchmark_reports);

const packageJson = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
const groupScript = "test:area-benchmarks";
const groupCommand = "node --test scripts/tests/area-baseline-archive.test.mjs";
if (packageJson.scripts?.[groupScript] !== groupCommand) {
  throw new Error(`package.json must expose ${groupScript} = ${groupCommand}`);
}
if (!packageJson.scripts?.test?.includes(`npm run ${groupScript}`)) {
  throw new Error(`npm test must include ${groupScript}`);
}

const merged = [];
for (let index = 0; index < CONSOLIDATED_CHECKS.length; index += 2) {
  const label = CONSOLIDATED_CHECKS[index];
  const run = CONSOLIDATED_CHECKS[index + 1];
  try {
    await run();
    merged.push(label.replace(/^check-/, "").replace(/\.mjs$/, ""));
  } catch (error) {
    console.error(`consolidated contract failed: ${label}`);
    throw error;
  }
}
const GROUP_LABEL = "check-area-benchmarks";
console.log(`${GROUP_LABEL} ok: ${merged.length} merged contracts (${merged.join(", ")})`);
