import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { validateAreaStrategyParityReport } from "./area-strategy-contract.mjs";
import { validateLiveAreaBaselineReport } from "./live-area-baseline-runner.mjs";
import { gitCommit, repoRoot, resolveOutputRoot } from "./benchmark-report.mjs";

const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
const loadedSourceGrants = new WeakSet();

export const AREA_BASELINE_COMPARISON_SCHEMA_VERSION = 1;
export const AREA_BASELINE_COMPARISON_VERSION = "p6.5-area-baseline-comparison-v1";
export const AREA_BASELINE_COMPARISON_REPORT_TYPE = "area-baseline-comparison";
export const AREA_BASELINE_COMPARISON_MAX_SOURCE_BYTES = 16 * 1024 * 1024;

export const AREA_BASELINE_COMPARISON_METRICS = Object.freeze({
  uniquePanoids: Object.freeze({ unit: "count", preference: "higher", valueKind: "integer" }),
  checkedProbes: Object.freeze({ unit: "count", preference: "informational", valueKind: "integer" }),
  duplicateRatio: Object.freeze({ unit: "ratio", preference: "lower", valueKind: "ratio" }),
  errorRate: Object.freeze({ unit: "ratio", preference: "lower", valueKind: "ratio" }),
  requestsPerSecond: Object.freeze({ unit: "requests/second", preference: "higher", valueKind: "number" }),
  uniquePanoidsPerSecond: Object.freeze({ unit: "panoids/second", preference: "higher", valueKind: "number" }),
  durationMillis: Object.freeze({ unit: "milliseconds", preference: "lower", valueKind: "integer" }),
  spatialCellsTotal: Object.freeze({ unit: "cells", preference: "informational", valueKind: "integer" }),
  spatialCellsWithPanoids: Object.freeze({ unit: "cells", preference: "higher", valueKind: "integer" }),
  spatialCoverageRatio: Object.freeze({ unit: "ratio", preference: "higher", valueKind: "ratio" }),
  memoryFootprintBytes: Object.freeze({ unit: "bytes", preference: "lower", valueKind: "integer" }),
});

const COMPARISON_LIMITATIONS = Object.freeze([
  "This report records numeric changes and comparability context; it does not define pass/fail thresholds or a release decision.",
  "Wall-clock throughput and duration are most meaningful when machine, runtime, power mode, and background load are comparable.",
  "Memory is unavailable unless both source reports provide a supported non-negative byte measurement.",
]);
const REPORT_FIELDS = Object.freeze([
  "appVersion",
  "comparability",
  "comparisonId",
  "comparisonVersion",
  "comparatorCommit",
  "createdAtMillis",
  "limitations",
  "metrics",
  "reportType",
  "schemaVersion",
  "sources",
  "summary",
  "workload",
]);
const SOURCE_FIELDS = Object.freeze([
  "appVersion",
  "bytes",
  "contentSha256",
  "createdAtMillis",
  "environment",
  "executionStrategy",
  "fileName",
  "gitCommit",
  "mode",
  "role",
  "runnerVersion",
  "schedulerMode",
  "schedulerVersion",
  "serviceVersion",
  "state",
  "strategyVersion",
]);
const WORKLOAD_FIELDS = Object.freeze([
  "areaId",
  "areaKm2",
  "baselineSpecVersion",
  "boundsSha256",
  "concurrency",
  "coverageGrid",
  "crawlingDistanceMeters",
  "liveFetchTimeoutMs",
  "mode",
  "probeLimit",
  "strategyContractVersion",
  "strategyId",
]);
const REQUIRED_MATCH_FIELDS = Object.freeze([
  "area",
  "baselineSpecVersion",
  "bounds",
  "concurrency",
  "coverageGrid",
  "crawlingDistance",
  "liveFetchTimeout",
  "mode",
  "probeLimit",
  "strategy",
]);
const METRIC_FIELDS = Object.freeze([
  "availability",
  "baseline",
  "candidate",
  "change",
  "delta",
  "percentDelta",
  "preference",
  "unit",
]);
const CONTEXT_FIELDS = Object.freeze(["baseline", "candidate", "field", "impact"]);
const CONTEXT_DEFINITIONS = Object.freeze([
  Object.freeze({ field: "gitCommit", impact: "source", read: (source) => source.gitCommit }),
  Object.freeze({ field: "appVersion", impact: "source", read: (source) => source.appVersion }),
  Object.freeze({ field: "serviceVersion", impact: "algorithm", read: (source) => source.serviceVersion }),
  Object.freeze({ field: "strategyVersion", impact: "algorithm", read: (source) => source.strategyVersion }),
  Object.freeze({ field: "runnerVersion", impact: "algorithm", read: (source) => source.runnerVersion }),
  Object.freeze({ field: "executionStrategy", impact: "algorithm", read: (source) => source.executionStrategy }),
  Object.freeze({ field: "schedulerVersion", impact: "algorithm", read: (source) => source.schedulerVersion }),
  Object.freeze({ field: "schedulerMode", impact: "algorithm", read: (source) => source.schedulerMode }),
  Object.freeze({ field: "state", impact: "result", read: (source) => source.state }),
  Object.freeze({ field: "environment.node", impact: "performance", read: (source) => source.environment.node }),
  Object.freeze({ field: "environment.platform", impact: "performance", read: (source) => source.environment.platform }),
  Object.freeze({ field: "environment.arch", impact: "performance", read: (source) => source.environment.arch }),
  Object.freeze({ field: "environment.cpuCount", impact: "performance", read: (source) => source.environment.cpuCount }),
]);

export function parseAreaBaselineComparisonArgs(args) {
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      baseline: { type: "string" },
      candidate: { type: "string" },
      output: { type: "string" },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  if (values.help) return { command: "help" };
  assert(typeof values.baseline === "string" && values.baseline.trim().length > 0, "--baseline is required");
  assert(typeof values.candidate === "string" && values.candidate.trim().length > 0, "--candidate is required");
  if (values.output !== undefined) assert(values.output.trim().length > 0, "--output must not be empty");
  return {
    command: "compare",
    baselinePath: values.baseline.trim(),
    candidatePath: values.candidate.trim(),
    outputPath: values.output?.trim() ?? null,
  };
}

export function loadAreaBaselineComparisonSource(filePath, role) {
  assert(["baseline", "candidate"].includes(role), "Comparison source role must be baseline or candidate");
  const resolvedPath = path.resolve(repoRoot, filePath);
  let stat;
  try {
    stat = fs.statSync(resolvedPath);
  } catch (error) {
    throw new Error(`${role} report could not be read: ${error?.code ?? "stat-failed"}`);
  }
  assert(stat.isFile(), `${role} report must be a regular file`);
  assert(stat.size > 0 && stat.size <= AREA_BASELINE_COMPARISON_MAX_SOURCE_BYTES, `${role} report must be 1 to ${AREA_BASELINE_COMPARISON_MAX_SOURCE_BYTES} bytes`);
  const content = fs.readFileSync(resolvedPath);
  assert(content.byteLength > 0 && content.byteLength <= AREA_BASELINE_COMPARISON_MAX_SOURCE_BYTES, `${role} report changed outside the supported byte range while reading`);
  let report;
  try {
    report = JSON.parse(content.toString("utf8"));
  } catch {
    throw new Error(`${role} report must contain valid JSON`);
  }
  validateSingleCaseSourceReport(report, role);
  const fileName = path.basename(resolvedPath);
  assert(/^[a-zA-Z0-9._-]{1,200}\.json$/i.test(fileName), `${role} report filename must be a safe local JSON filename`);
  const strategy = report.strategies[0];
  const source = {
    role,
    fileName,
    contentSha256: sha256(content),
    bytes: content.byteLength,
    createdAtMillis: report.createdAtMillis,
    gitCommit: safeContextValue(report.gitCommit, `${role}.gitCommit`),
    appVersion: safeContextValue(report.appVersion, `${role}.appVersion`),
    serviceVersion: safeContextValue(report.service.version, `${role}.serviceVersion`),
    strategyVersion: safeContextValue(report.service.strategyVersion, `${role}.strategyVersion`),
    runnerVersion: safeContextValue(report.service.runnerVersion ?? "unknown", `${role}.runnerVersion`),
    mode: safeContextValue(report.service.mode, `${role}.mode`),
    state: strategy.state,
    executionStrategy: safeContextValue(strategy.execution.executionStrategy ?? "unknown", `${role}.executionStrategy`),
    schedulerVersion: safeContextValue(strategy.execution.schedulerVersion ?? "unknown", `${role}.schedulerVersion`),
    schedulerMode: safeContextValue(strategy.execution.schedulerMode ?? "unknown", `${role}.schedulerMode`),
    environment: {
      node: safeContextValue(report.environment.node, `${role}.environment.node`),
      platform: safeContextValue(report.environment.platform, `${role}.environment.platform`),
      arch: safeContextValue(report.environment.arch, `${role}.environment.arch`),
      cpuCount: safeContextValue(report.environment.cpuCount, `${role}.environment.cpuCount`),
    },
  };
  validateSourceDescriptor(source, role);
  const frozenReport = deepFreeze(report);
  const frozenSource = deepFreeze(source);
  const loaded = Object.freeze({ report: frozenReport, source: frozenSource });
  loadedSourceGrants.add(loaded);
  return loaded;
}

export function createAreaBaselineComparison({ baseline, candidate }, options = {}) {
  validateLoadedSource(baseline, "baseline");
  validateLoadedSource(candidate, "candidate");
  assert(baseline.source.contentSha256 !== candidate.source.contentSha256, "Baseline and candidate reports must not have identical content");
  const workload = buildComparableWorkload(baseline.report, candidate.report);
  const metrics = buildMetrics(baseline.report, candidate.report);
  const contextChanges = buildContextChanges(baseline.source, candidate.source);
  const warnings = buildComparabilityWarnings(baseline.source, candidate.source, contextChanges);
  const requiredMatches = Object.fromEntries(REQUIRED_MATCH_FIELDS.map((field) => [field, true]));
  const comparatorCommit = safeContextValue(options.comparatorCommit ?? gitCommit(), "comparatorCommit");
  const createdAtMillis = Number(options.createdAtMillis ?? Date.now());
  assertValidTimestamp(createdAtMillis, "Comparison createdAtMillis");
  const report = {
    schemaVersion: AREA_BASELINE_COMPARISON_SCHEMA_VERSION,
    reportType: AREA_BASELINE_COMPARISON_REPORT_TYPE,
    comparisonVersion: AREA_BASELINE_COMPARISON_VERSION,
    comparisonId: createComparisonId(baseline.source.contentSha256, candidate.source.contentSha256),
    createdAtMillis,
    comparatorCommit,
    appVersion: packageJson.version,
    workload,
    sources: {
      baseline: { ...baseline.source },
      candidate: { ...candidate.source },
    },
    comparability: {
      status: warnings.length > 0 ? "caution" : "comparable",
      requiredMatches,
      contextChanges,
      warnings,
    },
    metrics,
    summary: buildMetricSummary(metrics),
    limitations: [...COMPARISON_LIMITATIONS],
  };
  validateAreaBaselineComparisonReport(report);
  return report;
}

export function validateAreaBaselineComparisonReport(report) {
  assertExactFields(report, REPORT_FIELDS, "Area baseline comparison report");
  assert(report.schemaVersion === AREA_BASELINE_COMPARISON_SCHEMA_VERSION, "Comparison schemaVersion must be 1");
  assert(report.reportType === AREA_BASELINE_COMPARISON_REPORT_TYPE, `Comparison reportType must be ${AREA_BASELINE_COMPARISON_REPORT_TYPE}`);
  assert(report.comparisonVersion === AREA_BASELINE_COMPARISON_VERSION, "Comparison version is stale");
  assert(/^area-comparison-[0-9a-f]{32}$/.test(report.comparisonId), "Comparison ID is invalid");
  assertValidTimestamp(report.createdAtMillis, "Comparison createdAtMillis");
  safeContextValue(report.comparatorCommit, "comparatorCommit");
  safeContextValue(report.appVersion, "appVersion");
  validateWorkload(report.workload);
  assertExactFields(report.sources, ["baseline", "candidate"], "Comparison sources");
  validateSourceDescriptor(report.sources.baseline, "baseline");
  validateSourceDescriptor(report.sources.candidate, "candidate");
  assert(report.sources.baseline.contentSha256 !== report.sources.candidate.contentSha256, "Comparison source hashes must differ");
  assert(
    report.comparisonId === createComparisonId(report.sources.baseline.contentSha256, report.sources.candidate.contentSha256),
    "Comparison ID does not match source hashes",
  );
  validateComparability(report.comparability, report.sources);
  assertExactFields(report.metrics, Object.keys(AREA_BASELINE_COMPARISON_METRICS), "Comparison metrics");
  for (const [name, definition] of Object.entries(AREA_BASELINE_COMPARISON_METRICS)) {
    validateMetric(name, report.metrics[name], definition);
  }
  assert(JSON.stringify(report.summary) === JSON.stringify(buildMetricSummary(report.metrics)), "Comparison metric summary is stale");
  assert(JSON.stringify(report.limitations) === JSON.stringify(COMPARISON_LIMITATIONS), "Comparison limitations are stale");
  const serialized = JSON.stringify(report);
  assert(!/https?:\/\//i.test(serialized), "Comparison reports must not contain URLs");
  assert(!/[a-zA-Z]:[\\/]|\\\\|\/(?:home|Users|tmp|var)\//.test(serialized), "Comparison reports must not contain absolute local paths");
  assert(!/AIza[0-9A-Za-z_-]{20,}/.test(serialized), "Comparison reports must not contain Google API key material");
  assert(!/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(serialized), "Comparison reports must not contain private key material");
  return report;
}

export function writeAreaBaselineComparisonReport(report, outputPath = null, options = {}) {
  validateAreaBaselineComparisonReport(report);
  const timestamp = new Date(report.createdAtMillis).toISOString().replace(/[:.]/g, "-");
  const defaultName = `${report.comparisonId}--${timestamp}.json`;
  const resolvedPath = outputPath
    ? path.resolve(repoRoot, outputPath)
    : path.join(resolveOutputRoot(), "area-comparisons", defaultName);
  assert(path.extname(resolvedPath).toLowerCase() === ".json", "Comparison output must use a .json extension");
  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
  assert(!fs.existsSync(resolvedPath), `Comparison output already exists: ${path.basename(resolvedPath)}`);
  const suffix = String(options.tempSuffix ?? crypto.randomUUID());
  assert(/^[a-zA-Z0-9-]+$/.test(suffix), "Comparison temporary suffix is invalid");
  const tempPath = path.join(path.dirname(resolvedPath), `.${path.basename(resolvedPath)}.${process.pid}.${suffix}.tmp`);
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(report, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    bestEffortFsync(tempPath);
    fs.renameSync(tempPath, resolvedPath);
  } catch (error) {
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
  return resolvedPath;
}

export async function runAreaBaselineComparisonCli(args, dependencies = {}) {
  const logger = dependencies.logger ?? console;
  const parsed = parseAreaBaselineComparisonArgs(args);
  if (parsed.command === "help") {
    logger.log(formatAreaBaselineComparisonHelp());
    return parsed;
  }
  const loadSource = dependencies.loadSource ?? loadAreaBaselineComparisonSource;
  const baseline = loadSource(parsed.baselinePath, "baseline");
  const candidate = loadSource(parsed.candidatePath, "candidate");
  const report = (dependencies.createComparison ?? createAreaBaselineComparison)({ baseline, candidate }, {
    ...(dependencies.createdAtMillis !== undefined ? { createdAtMillis: dependencies.createdAtMillis } : {}),
    ...(dependencies.comparatorCommit !== undefined ? { comparatorCommit: dependencies.comparatorCommit } : {}),
  });
  const savedPath = (dependencies.writeReport ?? writeAreaBaselineComparisonReport)(report, parsed.outputPath);
  logger.log(`area baseline comparison saved: ${savedPath}`);
  logger.log(JSON.stringify(formatAreaBaselineComparisonSummary(report)));
  return { command: "compare", report, outputPath: savedPath };
}

export function formatAreaBaselineComparisonSummary(report) {
  validateAreaBaselineComparisonReport(report);
  const metrics = {};
  for (const name of Object.keys(AREA_BASELINE_COMPARISON_METRICS)) {
    const value = report.metrics[name];
    metrics[name] = {
      baseline: value.baseline,
      candidate: value.candidate,
      delta: value.delta,
      percentDelta: value.percentDelta,
      change: value.change,
    };
  }
  return {
    comparisonId: report.comparisonId,
    areaId: report.workload.areaId,
    strategyId: report.workload.strategyId,
    mode: report.workload.mode,
    comparability: report.comparability.status,
    warningCount: report.comparability.warnings.length,
    metrics,
  };
}

export function formatAreaBaselineComparisonHelp() {
  return [
    "PanoOn area baseline JSON comparison report",
    "",
    "Usage:",
    "  npm run compare:area-baseline-reports -- --baseline <report.json> --candidate <report.json> [options]",
    "",
    "Options:",
    "  --output <report.json>          Write to an explicit JSON file.",
    "  -h, --help                      Show this help.",
    "",
    "Both inputs must be single-strategy area-strategy-parity reports for the same workload.",
    "The output describes numeric changes and context only; it does not emit a pass/fail or release verdict.",
  ].join("\n");
}

function validateSingleCaseSourceReport(report, role) {
  validateAreaStrategyParityReport(report);
  assert(report.strategies.length === 1, `${role} report must contain exactly one strategy case`);
  assert(report.comparisons.length === 0, `${role} single-case report comparisons must be empty`);
  assert(["deterministic-mock", "live-explicit-opt-in"].includes(report.service.mode), `${role} report mode is not supported`);
  if (report.service.mode === "live-explicit-opt-in") validateLiveAreaBaselineReport(report);
  const strategy = report.strategies[0];
  assert(strategy.execution && typeof strategy.execution === "object", `${role} report execution metadata is required`);
  assert(strategy.spatialCoverage && Number.isInteger(strategy.spatialCoverage.columns) && strategy.spatialCoverage.columns > 0, `${role} coverage columns are required`);
  assert(Number.isInteger(strategy.spatialCoverage.rows) && strategy.spatialCoverage.rows > 0, `${role} coverage rows are required`);
  assert(strategy.spatialCoverage.cellsTotal === strategy.spatialCoverage.columns * strategy.spatialCoverage.rows, `${role} coverage grid is inconsistent`);
  assert(Number.isInteger(report.area.baselineSpecVersion) && report.area.baselineSpecVersion > 0, `${role} baselineSpecVersion is required`);
}

function validateLoadedSource(value, role) {
  assert(value && typeof value === "object", `${role} loaded source is required`);
  assert(loadedSourceGrants.has(value), `${role} source must be created by the bounded comparison file loader`);
  validateSingleCaseSourceReport(value.report, role);
  validateSourceDescriptor(value.source, role);
  const strategy = value.report.strategies[0];
  const expected = {
    createdAtMillis: value.report.createdAtMillis,
    gitCommit: value.report.gitCommit,
    appVersion: value.report.appVersion,
    serviceVersion: value.report.service.version,
    strategyVersion: value.report.service.strategyVersion,
    runnerVersion: value.report.service.runnerVersion ?? "unknown",
    mode: value.report.service.mode,
    state: strategy.state,
    executionStrategy: strategy.execution.executionStrategy ?? "unknown",
    schedulerVersion: strategy.execution.schedulerVersion ?? "unknown",
    schedulerMode: strategy.execution.schedulerMode ?? "unknown",
    environment: {
      node: value.report.environment.node,
      platform: value.report.environment.platform,
      arch: value.report.environment.arch,
      cpuCount: value.report.environment.cpuCount,
    },
  };
  for (const [field, expectedValue] of Object.entries(expected)) {
    assert(JSON.stringify(value.source[field]) === JSON.stringify(expectedValue), `${role} source descriptor ${field} does not match its report`);
  }
}

function buildComparableWorkload(baseline, candidate) {
  const baselineStrategy = baseline.strategies[0];
  const candidateStrategy = candidate.strategies[0];
  assertSame(baseline.area.id, candidate.area.id, "area ID");
  assertSame(JSON.stringify(baseline.area.boundsCoordinates), JSON.stringify(candidate.area.boundsCoordinates), "area bounds");
  assertSame(baseline.area.areaKm2, candidate.area.areaKm2, "area size");
  assertSame(baseline.area.crawlingDistanceMeters, candidate.area.crawlingDistanceMeters, "crawl distance");
  assertSame(baseline.area.baselineSpecVersion, candidate.area.baselineSpecVersion, "baseline spec version");
  assertSame(baselineStrategy.strategyId, candidateStrategy.strategyId, "strategy ID");
  assertSame(baseline.service.mode, candidate.service.mode, "runner mode");
  assertSame(baselineStrategy.execution.probeLimit ?? null, candidateStrategy.execution.probeLimit ?? null, "probe limit");
  assertSame(baselineStrategy.execution.concurrency, candidateStrategy.execution.concurrency, "configured concurrency");
  const baselineGrid = coverageGrid(baselineStrategy);
  const candidateGrid = coverageGrid(candidateStrategy);
  assertSame(JSON.stringify(baselineGrid), JSON.stringify(candidateGrid), "coverage grid");
  const baselineTimeout = baseline.liveBaseline?.fetchTimeoutMs ?? null;
  const candidateTimeout = candidate.liveBaseline?.fetchTimeoutMs ?? null;
  assertSame(baselineTimeout, candidateTimeout, "live fetch timeout");
  assertSame(baseline.strategyContractVersion, candidate.strategyContractVersion, "strategy contract version");
  return {
    areaId: baseline.area.id,
    strategyId: baselineStrategy.strategyId,
    mode: baseline.service.mode,
    strategyContractVersion: baseline.strategyContractVersion,
    boundsSha256: sha256(JSON.stringify(baseline.area.boundsCoordinates)),
    areaKm2: baseline.area.areaKm2,
    crawlingDistanceMeters: baseline.area.crawlingDistanceMeters,
    baselineSpecVersion: baseline.area.baselineSpecVersion,
    probeLimit: baselineStrategy.execution.probeLimit ?? null,
    concurrency: baselineStrategy.execution.concurrency,
    coverageGrid: baselineGrid,
    liveFetchTimeoutMs: baselineTimeout,
  };
}

function buildMetrics(baseline, candidate) {
  const before = extractMetrics(baseline);
  const after = extractMetrics(candidate);
  return Object.fromEntries(Object.entries(AREA_BASELINE_COMPARISON_METRICS).map(([name, definition]) => {
    return [name, createMetric(before[name], after[name], definition)];
  }));
}

function extractMetrics(report) {
  const strategy = report.strategies[0];
  const checked = strategy.probes.checked;
  return {
    uniquePanoids: strategy.panoids.unique,
    checkedProbes: checked,
    duplicateRatio: roundMetric(strategy.panoids.duplicateRatio),
    errorRate: checked > 0 ? roundMetric(strategy.probes.failed / checked) : null,
    requestsPerSecond: roundMetric(strategy.throughput.requestsPerSecond),
    uniquePanoidsPerSecond: roundMetric(strategy.throughput.panoidsPerSecond),
    durationMillis: strategy.durationMillis,
    spatialCellsTotal: strategy.spatialCoverage.cellsTotal,
    spatialCellsWithPanoids: strategy.spatialCoverage.cellsWithPanoids,
    spatialCoverageRatio: roundMetric(strategy.spatialCoverage.coverageRatio),
    memoryFootprintBytes: extractMemoryFootprintBytes(report, strategy),
  };
}

function extractMemoryFootprintBytes(report, strategy) {
  const candidates = [
    strategy.execution?.memoryFootprintBytes,
    strategy.execution?.memory?.peakRssBytes,
    report.memory?.peakRssBytes,
  ];
  for (const value of candidates) {
    if (value === null || value === undefined) continue;
    assert(Number.isInteger(value) && value >= 0, "Source memory footprint must be a non-negative integer when present");
    return value;
  }
  return null;
}

function createMetric(baseline, candidate, definition) {
  validateMetricValue(baseline, definition, "baseline");
  validateMetricValue(candidate, definition, "candidate");
  const availability = baseline === null
    ? candidate === null ? "none" : "candidate-only"
    : candidate === null ? "baseline-only" : "both";
  if (availability !== "both") {
    return {
      unit: definition.unit,
      preference: definition.preference,
      availability,
      baseline,
      candidate,
      delta: null,
      percentDelta: null,
      change: "unavailable",
    };
  }
  const delta = roundMetric(candidate - baseline);
  const percentDelta = baseline === 0
    ? candidate === 0 ? 0 : null
    : roundMetric((delta / Math.abs(baseline)) * 100);
  return {
    unit: definition.unit,
    preference: definition.preference,
    availability,
    baseline,
    candidate,
    delta,
    percentDelta,
    change: delta > 0 ? "increase" : delta < 0 ? "decrease" : "unchanged",
  };
}

function buildContextChanges(baselineSource, candidateSource) {
  const changes = [];
  for (const definition of CONTEXT_DEFINITIONS) {
    const before = safeContextValue(definition.read(baselineSource), `context.${definition.field}.baseline`);
    const after = safeContextValue(definition.read(candidateSource), `context.${definition.field}.candidate`);
    if (before === after) continue;
    changes.push({ field: definition.field, impact: definition.impact, baseline: before, candidate: after });
  }
  return changes;
}

function buildComparabilityWarnings(baselineSource, candidateSource, contextChanges) {
  const warnings = [];
  if (candidateSource.createdAtMillis < baselineSource.createdAtMillis) warnings.push("Candidate report is older than the baseline report.");
  if (candidateSource.gitCommit === baselineSource.gitCommit) warnings.push("Baseline and candidate use the same source commit; interpret differences as run-to-run variation.");
  if (contextChanges.some((change) => change.impact === "performance")) {
    warnings.push("Runtime or machine context differs; throughput, duration, and memory changes require caution.");
  }
  if (baselineSource.state !== "completed" || candidateSource.state !== "completed") {
    warnings.push("At least one source run is not completed; counts may represent partial or failed work.");
  }
  return warnings;
}

function buildMetricSummary(metrics) {
  const summary = {
    increases: [],
    decreases: [],
    unchanged: [],
    unavailable: [],
    largestPercentChanges: [],
  };
  for (const name of Object.keys(AREA_BASELINE_COMPARISON_METRICS)) {
    const metric = metrics[name];
    if (metric.change === "increase") summary.increases.push(name);
    else if (metric.change === "decrease") summary.decreases.push(name);
    else if (metric.change === "unchanged") summary.unchanged.push(name);
    else summary.unavailable.push(name);
    if (metric.percentDelta !== null && metric.percentDelta !== 0) {
      summary.largestPercentChanges.push({ metric: name, absolutePercentDelta: roundMetric(Math.abs(metric.percentDelta)) });
    }
  }
  summary.largestPercentChanges.sort((left, right) => {
    if (right.absolutePercentDelta !== left.absolutePercentDelta) return right.absolutePercentDelta - left.absolutePercentDelta;
    return left.metric < right.metric ? -1 : left.metric > right.metric ? 1 : 0;
  });
  summary.largestPercentChanges = summary.largestPercentChanges.slice(0, 5);
  return summary;
}

function validateWorkload(workload) {
  assertExactFields(workload, WORKLOAD_FIELDS, "Comparison workload");
  safeContextValue(workload.areaId, "workload.areaId");
  safeContextValue(workload.strategyId, "workload.strategyId");
  assert(["deterministic-mock", "live-explicit-opt-in"].includes(workload.mode), "Comparison workload mode is invalid");
  safeContextValue(workload.strategyContractVersion, "workload.strategyContractVersion");
  assert(/^[0-9a-f]{64}$/.test(workload.boundsSha256), "Comparison boundsSha256 is invalid");
  assert(Number.isFinite(workload.areaKm2) && workload.areaKm2 > 0, "Comparison areaKm2 must be positive");
  assert(Number.isFinite(workload.crawlingDistanceMeters) && workload.crawlingDistanceMeters > 0, "Comparison crawl distance must be positive");
  assert(Number.isInteger(workload.baselineSpecVersion) && workload.baselineSpecVersion > 0, "Comparison baselineSpecVersion is invalid");
  assert(workload.probeLimit === null || Number.isInteger(workload.probeLimit) && workload.probeLimit > 0, "Comparison probeLimit is invalid");
  assert(Number.isInteger(workload.concurrency) && workload.concurrency > 0, "Comparison concurrency is invalid");
  assertExactFields(workload.coverageGrid, ["cellsTotal", "columns", "rows"], "Comparison coverage grid");
  assert(Number.isInteger(workload.coverageGrid.columns) && workload.coverageGrid.columns > 0, "Comparison coverage columns are invalid");
  assert(Number.isInteger(workload.coverageGrid.rows) && workload.coverageGrid.rows > 0, "Comparison coverage rows are invalid");
  assert(workload.coverageGrid.cellsTotal === workload.coverageGrid.columns * workload.coverageGrid.rows, "Comparison coverage grid is inconsistent");
  if (workload.mode === "live-explicit-opt-in") {
    assert(Number.isInteger(workload.liveFetchTimeoutMs) && workload.liveFetchTimeoutMs >= 250, "Live comparison timeout is invalid");
  } else {
    assert(workload.liveFetchTimeoutMs === null, "Deterministic comparison must not declare a live timeout");
  }
}

function validateSourceDescriptor(source, role) {
  assertExactFields(source, SOURCE_FIELDS, `Comparison ${role} source`);
  assert(source.role === role, `Comparison ${role} role is invalid`);
  assert(/^[a-zA-Z0-9._-]{1,200}\.json$/i.test(source.fileName), `Comparison ${role} filename is invalid`);
  assert(/^[0-9a-f]{64}$/.test(source.contentSha256), `Comparison ${role} content hash is invalid`);
  assert(Number.isInteger(source.bytes) && source.bytes > 0 && source.bytes <= AREA_BASELINE_COMPARISON_MAX_SOURCE_BYTES, `Comparison ${role} byte count is invalid`);
  assertValidTimestamp(source.createdAtMillis, `Comparison ${role} createdAtMillis`);
  for (const key of ["gitCommit", "appVersion", "serviceVersion", "strategyVersion", "runnerVersion", "mode", "state"]) {
    safeContextValue(source[key], `${role}.${key}`);
  }
  for (const key of ["executionStrategy", "schedulerVersion", "schedulerMode"]) {
    safeContextValue(source[key], `${role}.${key}`);
  }
  assertExactFields(source.environment, ["arch", "cpuCount", "node", "platform"], `Comparison ${role} environment`);
  for (const key of ["node", "platform", "arch", "cpuCount"]) {
    safeContextValue(source.environment[key], `${role}.environment.${key}`);
  }
  assert(Number.isInteger(source.environment.cpuCount) && source.environment.cpuCount > 0, `Comparison ${role} cpuCount is invalid`);
  assert(["deterministic-mock", "live-explicit-opt-in"].includes(source.mode), `Comparison ${role} mode is invalid`);
  assert(["completed", "failed", "skipped"].includes(source.state), `Comparison ${role} state is invalid`);
}

function validateComparability(value, sources) {
  assertExactFields(value, ["contextChanges", "requiredMatches", "status", "warnings"], "Comparison comparability");
  assert(["comparable", "caution"].includes(value.status), "Comparison comparability status is invalid");
  assertExactFields(value.requiredMatches, REQUIRED_MATCH_FIELDS, "Comparison required matches");
  assert(Object.values(value.requiredMatches).every((matched) => matched === true), "Comparison required workload fields must all match");
  assert(Array.isArray(value.contextChanges), "Comparison contextChanges must be an array");
  const seen = new Set();
  for (const change of value.contextChanges) {
    assertExactFields(change, CONTEXT_FIELDS, "Comparison context change");
    assert(CONTEXT_DEFINITIONS.some((definition) => definition.field === change.field && definition.impact === change.impact), `Unknown comparison context field ${change.field}`);
    assert(!seen.has(change.field), `Duplicate comparison context field ${change.field}`);
    seen.add(change.field);
    safeContextValue(change.baseline, `context.${change.field}.baseline`);
    safeContextValue(change.candidate, `context.${change.field}.candidate`);
    assert(change.baseline !== change.candidate, `Comparison context field ${change.field} did not change`);
  }
  const expectedChanges = buildContextChanges(sources.baseline, sources.candidate);
  assert(JSON.stringify(value.contextChanges) === JSON.stringify(expectedChanges), "Comparison contextChanges are stale or invalid");
  assert(Array.isArray(value.warnings) && value.warnings.every((warning) => typeof warning === "string" && warning.length > 0 && warning.length <= 240), "Comparison warnings are invalid");
  const expectedWarnings = buildComparabilityWarnings(sources.baseline, sources.candidate, value.contextChanges);
  assert(JSON.stringify(value.warnings) === JSON.stringify(expectedWarnings), "Comparison warnings are stale or invalid");
  assert(value.status === (value.warnings.length > 0 ? "caution" : "comparable"), "Comparison status must match warning presence");
}

function validateMetric(name, metric, definition) {
  assertExactFields(metric, METRIC_FIELDS, `Comparison metric ${name}`);
  assert(metric.unit === definition.unit, `${name} unit is invalid`);
  assert(metric.preference === definition.preference, `${name} preference is invalid`);
  const expected = createMetric(metric.baseline, metric.candidate, definition);
  assert(JSON.stringify(metric) === JSON.stringify(expected), `${name} metric arithmetic is stale or invalid`);
}

function validateMetricValue(value, definition, label) {
  if (value === null) return;
  assert(Number.isFinite(value) && value >= 0, `Comparison ${label} metric must be a non-negative finite number or null`);
  if (definition.valueKind === "integer") {
    assert(Number.isInteger(value), `Comparison ${label} ${definition.unit} metric must be an integer`);
  } else if (definition.valueKind === "ratio") {
    assert(value <= 1, `Comparison ${label} ratio metric must be at most 1`);
  }
}

function coverageGrid(strategy) {
  return {
    columns: strategy.spatialCoverage.columns,
    rows: strategy.spatialCoverage.rows,
    cellsTotal: strategy.spatialCoverage.cellsTotal,
  };
}

function createComparisonId(baselineSha256, candidateSha256) {
  return `area-comparison-${sha256(`${AREA_BASELINE_COMPARISON_VERSION}\n${baselineSha256}\n${candidateSha256}`).slice(0, 32)}`;
}

function safeContextValue(value, label) {
  assert(typeof value === "string" || typeof value === "number" || typeof value === "boolean", `${label} must be a scalar`);
  if (typeof value === "number") {
    assert(Number.isFinite(value), `${label} must be finite`);
    return value;
  }
  if (typeof value === "boolean") return value;
  assert(value.length > 0 && value.length <= 160 && !/[\r\n\0]/.test(value), `${label} is invalid`);
  assert(!/:\/\//.test(value) && !/[\\/]/.test(value), `${label} must not contain a URL or local path`);
  return value;
}

function assertValidTimestamp(value, label) {
  assert(Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000_000, `${label} is invalid`);
}

function assertSame(baseline, candidate, label) {
  assert(baseline === candidate, `Baseline and candidate ${label} must match`);
}

function assertExactFields(value, expectedFields, label) {
  assert(value && typeof value === "object" && !Array.isArray(value), `${label} must be an object`);
  const actual = Object.keys(value).sort();
  const expected = [...expectedFields].sort();
  assert(JSON.stringify(actual) === JSON.stringify(expected), `${label} fields are invalid`);
}

function roundMetric(value) {
  assert(Number.isFinite(value), "Comparison metric value must be finite");
  return Number(value.toFixed(6));
}

function sha256(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function deepFreeze(value) {
  if (!value || typeof value !== "object") return value;
  const pending = [value];
  const seen = new WeakSet();
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    for (const child of Object.values(current)) {
      if (child && typeof child === "object") pending.push(child);
    }
    Object.freeze(current);
  }
  return value;
}

function bestEffortFsync(filePath) {
  let descriptor;
  try {
    descriptor = fs.openSync(filePath, "r");
    fs.fsyncSync(descriptor);
  } catch (error) {
    if (!["EPERM", "EINVAL", "ENOTSUP"].includes(error?.code)) throw error;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
