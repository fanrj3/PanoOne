import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AREA_BASELINE_SPEC_VERSION,
  areaBaselineSpecs,
  findAreaBaselineSpec,
} from "./area-baseline-areas.mjs";
import {
  AREA_STRATEGY_CONTRACT_VERSION,
  AREA_STRATEGY_REPORT_TYPE,
  validateAreaStrategyParityReport,
} from "./area-strategy-contract.mjs";
import {
  AREA_STRATEGY_RUNNER_MODE,
  AREA_STRATEGY_RUNNER_VERSION,
  runAreaStrategyCase,
  writeAreaStrategyReport,
} from "./area-strategy-runner.mjs";
import { repoRoot } from "./benchmark-report.mjs";

export const RECORDED_AREA_BASELINE_SCHEMA_VERSION = 1;
export const RECORDED_AREA_BASELINE_SUITE_ID = "p6.1-current-default-strategies";
export const CURRENT_BASELINE_AREA_IDS = Object.freeze(areaBaselineSpecs.map((area) => area.id));
export const CURRENT_BASELINE_STRATEGY_IDS = Object.freeze([
  "fast-geophoto",
  "dense-rpc-grid",
  "hybrid",
]);
export const CURRENT_BASELINE_CONCURRENCY = 128;
export const CURRENT_BASELINE_OUTPUT_DIR = path.join(repoRoot, "baselines", "area-strategy", "p6.1");
export const AREA_BASELINE_BEHAVIOR_FILES = Object.freeze([
  "plugins/panoone.gsv/collector/coverage-qa.mjs",
  "plugins/panoone.gsv/collector/gap-classifier.mjs",
  "sdk/node/src/geo/points.mjs",
  "sdk/node/src/scheduling/feedback.mjs",
  "sdk/node/src/scheduling/policy.mjs",
  "sdk/node/src/scheduling/scheduler.mjs",
  "plugins/panoone.gsv/collector/geo.mjs",
  "plugins/panoone.gsv/collector/metadata.mjs",
  "plugins/panoone.gsv/collector/policy.mjs",
  "plugins/panoone.gsv/collector/streetview.mjs",
  "service-runtime/package.json",
  "package.json",
  "scripts/benchmarks/area-baseline-areas.mjs",
  "scripts/benchmarks/area-strategy-contract.mjs",
  "scripts/benchmarks/area-strategy-runner.mjs",
]);

export async function recordCurrentAreaStrategyBaselines(options = {}) {
  const outputDir = path.resolve(options.outputDir ?? CURRENT_BASELINE_OUTPUT_DIR);
  const areaIds = normalizeUniqueIds(options.areaIds ?? CURRENT_BASELINE_AREA_IDS, "areaIds");
  const strategyIds = normalizeUniqueIds(options.strategyIds ?? CURRENT_BASELINE_STRATEGY_IDS, "strategyIds");
  const concurrency = normalizeInteger(options.concurrency ?? CURRENT_BASELINE_CONCURRENCY, "concurrency", 1, 512);
  const probeLimit = options.probeLimit == null
    ? null
    : normalizeInteger(options.probeLimit, "probeLimit", 1, 250_000);
  const generatedAtMillis = Number(options.generatedAtMillis ?? Date.now());
  assert(Number.isFinite(generatedAtMillis) && generatedAtMillis > 0, "generatedAtMillis must be positive");
  const runCase = options.runCase ?? runAreaStrategyCase;
  const writeReport = options.writeReport ?? writeAreaStrategyReport;
  assert(typeof runCase === "function", "runCase must be a function");
  assert(typeof writeReport === "function", "writeReport must be a function");
  validateSuiteSelection(areaIds, strategyIds);
  fs.mkdirSync(outputDir, { recursive: true });

  const entries = [];
  for (const areaId of areaIds) {
    for (const strategyId of strategyIds) {
      const report = await runCase({
        areaId,
        strategyId,
        concurrency,
        probeLimit,
        now: () => generatedAtMillis,
        ...(options.performanceNow ? { performanceNow: options.performanceNow } : {}),
      });
      const file = `${areaId}--${strategyId}.json`;
      const outputPath = writeReport(report, path.join(outputDir, file));
      entries.push({
        areaId,
        strategyId,
        file,
        contentSha256: normalizedFileSha256(outputPath),
        metrics: reportMetrics(report),
      });
    }
  }

  const sourceCommits = new Set(entries.map((entry) => {
    const report = readJson(path.join(outputDir, entry.file));
    return report.gitCommit;
  }));
  assert(sourceCommits.size === 1, "Recorded reports must share one source commit");
  const canonical = isCanonicalSelection(areaIds, strategyIds, probeLimit, concurrency);
  const manifest = {
    schemaVersion: RECORDED_AREA_BASELINE_SCHEMA_VERSION,
    suiteId: RECORDED_AREA_BASELINE_SUITE_ID,
    profile: canonical ? "canonical-full-grid" : "custom-verification",
    reportType: AREA_STRATEGY_REPORT_TYPE,
    mode: AREA_STRATEGY_RUNNER_MODE,
    runnerVersion: AREA_STRATEGY_RUNNER_VERSION,
    strategyContractVersion: AREA_STRATEGY_CONTRACT_VERSION,
    baselineSpecVersion: AREA_BASELINE_SPEC_VERSION,
    generatedAtMillis,
    sourceCommit: [...sourceCommits][0],
    behaviorFingerprint: createAreaBaselineBehaviorFingerprint(),
    selection: {
      areaIds,
      strategyIds,
      concurrency,
      probeLimit,
      fullGrid: probeLimit === null,
    },
    reports: entries,
    limitations: [
      "Deterministic local transport; no live Google or metadata-server requests.",
      "Timing is machine-specific fixture throughput and is not a live-network claim.",
      "Optional official-metadata and custom strategies are outside this default suite.",
    ],
  };
  const manifestPath = path.join(outputDir, "manifest.json");
  const summaryPath = path.join(outputDir, "README.md");
  writeText(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  writeText(summaryPath, formatRecordedAreaBaselineSummary(manifest));
  validateRecordedAreaBaselineSuite(outputDir, { requireCanonical: canonical });
  return { outputDir, manifestPath, summaryPath, manifest };
}

export function validateRecordedAreaBaselineSuite(outputDir = CURRENT_BASELINE_OUTPUT_DIR, options = {}) {
  const resolvedDir = path.resolve(outputDir);
  const manifestPath = path.join(resolvedDir, "manifest.json");
  const summaryPath = path.join(resolvedDir, "README.md");
  assert(fs.existsSync(manifestPath), `Recorded baseline manifest is missing: ${manifestPath}`);
  assert(fs.existsSync(summaryPath), `Recorded baseline summary is missing: ${summaryPath}`);
  const manifest = readJson(manifestPath);
  assert(manifest.schemaVersion === RECORDED_AREA_BASELINE_SCHEMA_VERSION, "Recorded baseline schemaVersion must be 1");
  assert(manifest.suiteId === RECORDED_AREA_BASELINE_SUITE_ID, `Recorded baseline suiteId must be ${RECORDED_AREA_BASELINE_SUITE_ID}`);
  assert(["canonical-full-grid", "custom-verification"].includes(manifest.profile), "Recorded baseline profile is invalid");
  assert(manifest.reportType === AREA_STRATEGY_REPORT_TYPE, "Recorded baseline reportType is invalid");
  assert(manifest.mode === AREA_STRATEGY_RUNNER_MODE, "Recorded baselines must use deterministic mock mode");
  assert(manifest.runnerVersion === AREA_STRATEGY_RUNNER_VERSION, "Recorded baseline runner version is stale");
  assert(manifest.strategyContractVersion === AREA_STRATEGY_CONTRACT_VERSION, "Recorded baseline strategy contract is stale");
  assert(manifest.baselineSpecVersion === AREA_BASELINE_SPEC_VERSION, "Recorded baseline area spec version is stale");
  assert(Number.isFinite(manifest.generatedAtMillis) && manifest.generatedAtMillis > 0, "Recorded baseline generatedAtMillis is required");
  assert(typeof manifest.sourceCommit === "string" && manifest.sourceCommit.length > 0, "Recorded baseline sourceCommit is required");
  validateBehaviorFingerprint(manifest.behaviorFingerprint, options.requireCurrentSource !== false);

  const areaIds = normalizeUniqueIds(manifest.selection?.areaIds, "manifest.selection.areaIds");
  const strategyIds = normalizeUniqueIds(manifest.selection?.strategyIds, "manifest.selection.strategyIds");
  const concurrency = normalizeInteger(manifest.selection?.concurrency, "manifest.selection.concurrency", 1, 512);
  const probeLimit = manifest.selection?.probeLimit == null
    ? null
    : normalizeInteger(manifest.selection.probeLimit, "manifest.selection.probeLimit", 1, 250_000);
  assert(manifest.selection.fullGrid === (probeLimit === null), "Recorded baseline fullGrid flag must match probeLimit");
  validateSuiteSelection(areaIds, strategyIds);
  if (options.requireCanonical) {
    assert(manifest.profile === "canonical-full-grid", "Canonical baseline suite must use canonical-full-grid profile");
    assert(isCanonicalSelection(areaIds, strategyIds, probeLimit, concurrency), "Canonical baseline selection has changed");
    assert(/^[0-9a-f]{7,40}$/i.test(manifest.sourceCommit), "Canonical baseline sourceCommit must be a Git commit");
  }

  const expectedPairs = new Set(areaIds.flatMap((areaId) => strategyIds.map((strategyId) => `${areaId}:${strategyId}`)));
  assert(Array.isArray(manifest.reports) && manifest.reports.length === expectedPairs.size, "Recorded baseline report count must match the selected matrix");
  const seenPairs = new Set();
  const reports = [];
  for (const entry of manifest.reports) {
    assert(entry && typeof entry === "object", "Recorded baseline report entry must be an object");
    const pair = `${entry.areaId}:${entry.strategyId}`;
    assert(expectedPairs.has(pair), `Unexpected recorded baseline pair: ${pair}`);
    assert(!seenPairs.has(pair), `Duplicate recorded baseline pair: ${pair}`);
    seenPairs.add(pair);
    assert(typeof entry.file === "string" && path.basename(entry.file) === entry.file, `${pair} report file must be a local filename`);
    const reportPath = path.join(resolvedDir, entry.file);
    assert(fs.existsSync(reportPath), `${pair} report file is missing`);
    assert(entry.contentSha256 === normalizedFileSha256(reportPath), `${pair} report content hash does not match the manifest`);
    const report = readJson(reportPath);
    validateAreaStrategyParityReport(report);
    assert(report.area.id === entry.areaId, `${pair} report area ID does not match`);
    assert(report.strategies.length === 1 && report.strategies[0].strategyId === entry.strategyId, `${pair} report must contain only its selected strategy`);
    assert(report.gitCommit === manifest.sourceCommit, `${pair} report source commit does not match the suite`);
    assert(report.service.mode === AREA_STRATEGY_RUNNER_MODE, `${pair} report mode must be deterministic mock`);
    assert(report.strategies[0].execution.probeLimit === probeLimit, `${pair} report probeLimit does not match the suite`);
    assert(report.strategies[0].execution.concurrency === concurrency, `${pair} report concurrency does not match the suite`);
    assert(report.strategies[0].probes.planned > 0, `${pair} report must plan probes`);
    assert(report.strategies[0].probes.checked > 0, `${pair} report must check probes`);
    assert(report.strategies[0].probes.failed === 0, `${pair} deterministic baseline must not contain failed probes`);
    assert(report.strategies[0].state === "completed", `${pair} deterministic baseline must complete`);
    assert(JSON.stringify(entry.metrics) === JSON.stringify(reportMetrics(report)), `${pair} manifest metrics do not match the report`);
    assert(!/https?:\/\//i.test(JSON.stringify(report)), `${pair} report must not contain service endpoints`);
    reports.push(report);
  }
  assert(seenPairs.size === expectedPairs.size, "Recorded baseline matrix is incomplete");
  assert(fs.readFileSync(summaryPath, "utf8").replace(/\r\n/g, "\n") === formatRecordedAreaBaselineSummary(manifest), "Recorded baseline README is stale");
  return { manifest, reports, manifestPath, summaryPath };
}

export function createAreaBaselineBehaviorFingerprint() {
  const files = {};
  for (const relativePath of AREA_BASELINE_BEHAVIOR_FILES) {
    const absolutePath = path.join(repoRoot, ...relativePath.split("/"));
    assert(fs.existsSync(absolutePath), `Behavior fingerprint source is missing: ${relativePath}`);
    files[relativePath] = behaviorSourceSha256(relativePath, absolutePath);
  }
  return {
    algorithm: "sha256-normalized-lf-version-neutral-v2",
    files,
    combinedSha256: sha256(JSON.stringify(files)),
  };
}

export function normalizeBehaviorSource(relativePath, source) {
  const normalized = source.replace(/\r\n/g, "\n");
  if (relativePath === "package.json" || relativePath === "service-runtime/package.json") {
    const packageDocument = JSON.parse(normalized);
    delete packageDocument.version;
    return JSON.stringify(packageDocument);
  }
  return normalized;
}

export function formatRecordedAreaBaselineSummary(manifest) {
  const generatedAt = new Date(manifest.generatedAtMillis).toISOString();
  const lines = [
    "# P6.1 Current Strategy Baselines",
    "",
    `- Suite: \`${manifest.suiteId}\``,
    `- Mode: \`${manifest.mode}\``,
    `- Generated: \`${generatedAt}\``,
    `- Source commit: \`${manifest.sourceCommit}\``,
    `- Behavior fingerprint: \`${manifest.behaviorFingerprint.combinedSha256}\``,
    "",
    "These are deterministic local collector baselines, not live Google/API speed or coverage claims.",
    "",
    "| Area | Strategy | Planned | Checked | Unique | Duplicates | Duplicate ratio | Requests | Duration ms | Requests/s | Coverage cells |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const entry of manifest.reports) {
    const metrics = entry.metrics;
    lines.push(`| \`${entry.areaId}\` | \`${entry.strategyId}\` | ${metrics.planned} | ${metrics.checked} | ${metrics.uniquePanoids} | ${metrics.duplicateObservations} | ${metrics.duplicateRatio} | ${metrics.requests} | ${metrics.durationMillis} | ${metrics.requestsPerSecond} | ${metrics.coverageCellsWithPanoids}/${metrics.coverageCellsTotal} |`);
  }
  lines.push(
    "",
    "Regenerate with `npm run record:area-strategy-baselines` after behavior-relevant source changes.",
    "Validate with `npm run test:area-benchmarks`.",
  );
  return `${lines.join("\n")}\n`;
}

function reportMetrics(report) {
  const strategy = report.strategies[0];
  return {
    planned: strategy.probes.planned,
    checked: strategy.probes.checked,
    failed: strategy.probes.failed,
    uniquePanoids: strategy.panoids.unique,
    acceptedObservations: strategy.panoids.successResults,
    duplicateObservations: strategy.panoids.duplicateObservations,
    duplicateRatio: strategy.panoids.duplicateRatio,
    requests: strategy.execution.requestCount,
    durationMillis: strategy.durationMillis,
    requestsPerSecond: strategy.throughput.requestsPerSecond,
    panoidsPerSecond: strategy.throughput.panoidsPerSecond,
    coverageCellsWithPanoids: strategy.spatialCoverage.cellsWithPanoids,
    coverageCellsTotal: strategy.spatialCoverage.cellsTotal,
    coverageRatio: strategy.spatialCoverage.coverageRatio,
  };
}

function validateBehaviorFingerprint(value, requireCurrentSource) {
  assert(value?.algorithm === "sha256-normalized-lf-version-neutral-v2", "Recorded baseline fingerprint algorithm is invalid");
  assert(value.files && typeof value.files === "object" && !Array.isArray(value.files), "Recorded baseline source hashes are missing");
  const hashes = Object.values(value.files);
  assert(hashes.length > 0 && hashes.every(hash => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash)), "Recorded baseline source hashes are invalid");
  assert(value.combinedSha256 === sha256(JSON.stringify(value.files)), "Recorded baseline source fingerprint content is inconsistent");
  if (!requireCurrentSource) return;
  const current = createAreaBaselineBehaviorFingerprint();
  assert(JSON.stringify(value.files) === JSON.stringify(current.files), "Recorded baseline behavior files are stale; regenerate the suite");
  assert(value.combinedSha256 === current.combinedSha256, "Recorded baseline combined behavior fingerprint is stale");
}

function validateSuiteSelection(areaIds, strategyIds) {
  for (const areaId of areaIds) {
    const area = findAreaBaselineSpec(areaId);
    assert(area, `Unknown baseline area: ${areaId}`);
    for (const strategyId of strategyIds) {
      assert(area.defaultStrategyIds.includes(strategyId), `Strategy ${strategyId} is not a default strategy for ${areaId}`);
    }
  }
}

function isCanonicalSelection(areaIds, strategyIds, probeLimit, concurrency) {
  return JSON.stringify(areaIds) === JSON.stringify(CURRENT_BASELINE_AREA_IDS)
    && JSON.stringify(strategyIds) === JSON.stringify(CURRENT_BASELINE_STRATEGY_IDS)
    && probeLimit === null
    && concurrency === CURRENT_BASELINE_CONCURRENCY;
}

function normalizeUniqueIds(value, label) {
  assert(Array.isArray(value) && value.length > 0, `${label} must be a non-empty array`);
  const ids = value.map((item) => String(item));
  assert(ids.every((item) => item.length > 0), `${label} must not contain empty IDs`);
  assert(new Set(ids).size === ids.length, `${label} must not contain duplicate IDs`);
  return ids;
}

function normalizeInteger(value, label, min, max) {
  const number = Number(value);
  assert(Number.isInteger(number) && number >= min && number <= max, `${label} must be an integer from ${min} to ${max}`);
  return number;
}

function normalizedFileSha256(filePath) {
  return sha256(fs.readFileSync(filePath, "utf8").replace(/\r\n/g, "\n"));
}

function behaviorSourceSha256(relativePath, filePath) {
  return sha256(normalizeBehaviorSource(relativePath, fs.readFileSync(filePath, "utf8")));
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeText(filePath, value) {
  fs.writeFileSync(filePath, value);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

// Keep benchmark recording safe when invoked through a symlinked checkout.
function isDirectRun() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  try {
    const result = await recordCurrentAreaStrategyBaselines();
    console.log(`area strategy baselines recorded: ${result.manifest.reports.length} reports in ${result.outputDir}`);
  } catch (error) {
    console.error(`area strategy baseline recording failed: ${String(error?.message ?? error)}`);
    process.exitCode = 1;
  }
}
