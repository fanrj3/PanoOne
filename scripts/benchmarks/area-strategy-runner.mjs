import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs } from "node:util";
import { collectAreaMetadata } from "../../service-runtime/server.js";
import {
  areaBaselineSpecs,
  findAreaBaselineSpec,
} from "./area-baseline-areas.mjs";
import {
  createEmptyParityReport,
  findAreaStrategyDefinition,
  validateAreaStrategyParityReport,
} from "./area-strategy-contract.mjs";
import {
  gitCommit,
  resolveOutputRoot,
  repoRoot,
} from "./benchmark-report.mjs";

const serverPackageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "service-runtime", "package.json"), "utf8"));

export const AREA_STRATEGY_RUNNER_VERSION = "p6.1";
export const AREA_STRATEGY_RUNNER_MODE = "deterministic-mock";

export function parseAreaStrategyRunnerArgs(args) {
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      area: { type: "string" },
      strategy: { type: "string", multiple: true },
      "probe-limit": { type: "string" },
      concurrency: { type: "string" },
      output: { type: "string" },
      "allow-optional-strategy": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      list: { type: "boolean", default: false },
    },
  });

  if (values.help) return { command: "help" };
  if (values.list) return { command: "list" };

  assert(typeof values.area === "string" && values.area.length > 0, "--area is required");
  assert(Array.isArray(values.strategy) && values.strategy.length === 1, "Exactly one --strategy value is required");
  const probeLimit = parseOptionalInteger(values["probe-limit"], "--probe-limit", 1, 250_000);
  const concurrency = parseOptionalInteger(values.concurrency, "--concurrency", 1, 512) ?? 32;
  const selection = validateRunnerSelection({
    areaId: values.area,
    strategyId: values.strategy[0],
    allowOptionalStrategy: values["allow-optional-strategy"],
  });

  return {
    command: "run",
    ...selection,
    probeLimit,
    concurrency,
    outputPath: values.output || null,
  };
}

export async function runAreaStrategyCase(options) {
  const selection = validateRunnerSelection(options);
  const probeLimit = normalizeOptionalInteger(options.probeLimit, "probeLimit", 1, 250_000);
  const concurrency = normalizeOptionalInteger(options.concurrency ?? 32, "concurrency", 1, 512);
  const fetchTimeoutMs = normalizeOptionalInteger(options.fetchTimeoutMs ?? 2_000, "fetchTimeoutMs", 250, 120_000);
  const collector = options.collector ?? collectAreaMetadata;
  const usesDefaultTransport = options.transport == null;
  const transport = options.transport ?? createDeterministicAreaTransport();
  assert(typeof collector === "function", "collector must be a function");
  assert(typeof transport?.fetchImpl === "function", "transport.fetchImpl must be a function");
  assert(typeof transport?.snapshot === "function", "transport.snapshot must be a function");
  const runnerVersion = normalizeNonEmptyString(options.runnerVersion ?? AREA_STRATEGY_RUNNER_VERSION, "runnerVersion");
  const googleMapsKey = options.googleMapsKey == null
    ? usesDefaultTransport && selection.strategy.id === "official-metadata"
      ? "deterministic-fixture-key"
      : ""
    : normalizeNonEmptyString(options.googleMapsKey, "googleMapsKey");
  const now = options.now ?? (() => Date.now());
  const performanceNow = options.performanceNow ?? (() => performance.now());
  const seedPoints = probeLimit
    ? buildDeterministicSeedPoints(selection.area.boundsCoordinates, probeLimit)
    : undefined;
  let plan = null;
  const started = performanceNow();
  const result = await collector(
    {
      strategy: selection.strategy.id,
      boundsCoordinates: selection.area.boundsCoordinates,
      crawlingDistanceMeters: selection.area.crawlingDistanceMeters,
      ...(seedPoints ? { seedPoints } : {}),
      options: { outdoorOnly: true },
      filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 0 },
    },
    {
      fetchImpl: transport.fetchImpl,
      concurrency,
      fetchTimeoutMs,
      googleMapsKey,
      now,
      onPlan: (value) => {
        plan = value;
        options.onPlan?.(value);
      },
      onProgress: options.onProgress,
      onSchedulerState: options.onSchedulerState,
      onError: options.onError,
      shouldCancel: options.shouldCancel,
    },
  );
  const durationMillis = Math.max(0, Math.round(performanceNow() - started));
  const transportMetrics = transport.snapshot();
  const runnerMode = normalizeNonEmptyString(transportMetrics.mode ?? AREA_STRATEGY_RUNNER_MODE, "transport mode");
  const strategyCase = createStrategyCase({
    strategyId: selection.strategy.id,
    result,
    plan,
    durationMillis,
    transportMetrics,
    probeLimit,
    concurrency,
    runnerMode,
    runnerVersion,
  });
  const commit = gitCommit();
  const report = createEmptyParityReport({
    createdAtMillis: now(),
    gitCommit: commit,
    area: {
      id: selection.area.id,
      label: selection.area.label,
      boundsCoordinates: selection.area.boundsCoordinates,
      areaKm2: selection.area.areaKm2,
      crawlingDistanceMeters: selection.area.crawlingDistanceMeters,
      baselineSpecVersion: selection.area.specVersion,
      sizeClass: selection.area.sizeClass,
      region: selection.area.region,
    },
    service: {
      version: serverPackageJson.version,
      buildId: `local-direct-${commit}`,
      strategyVersion: result.coverage?.strategyVersion ?? "unknown",
      runnerVersion,
      mode: runnerMode,
    },
    strategies: [strategyCase],
    comparisons: [],
    summary: {
      fastestStrategyId: strategyCase.strategyId,
      densestStrategyId: strategyCase.strategyId,
      recommendedNextAction: "Run another strategy case for the same area before interpreting parity.",
    },
  });
  validateAreaStrategyParityReport(report);
  return report;
}

export function writeAreaStrategyReport(report, outputPath = null) {
  validateAreaStrategyParityReport(report);
  assert(report.strategies.length === 1, "The P6.1 runner writes exactly one strategy case per report");
  const timestamp = new Date(report.createdAtMillis).toISOString().replace(/[:.]/g, "-");
  const defaultName = `area-strategy-${report.area.id}-${report.strategies[0].strategyId}-${timestamp}.json`;
  const resolved = outputPath
    ? path.resolve(repoRoot, outputPath)
    : path.join(resolveOutputRoot(), defaultName);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, `${JSON.stringify(report, null, 2)}\n`);
  return resolved;
}

export async function runAreaStrategyCli(args, dependencies = {}) {
  const logger = dependencies.logger ?? console;
  const parsed = parseAreaStrategyRunnerArgs(args);
  if (parsed.command === "help") {
    logger.log(formatAreaStrategyRunnerHelp());
    return parsed;
  }
  if (parsed.command === "list") {
    logger.log(formatAreaStrategyRunnerList());
    return parsed;
  }
  const report = await (dependencies.runCase ?? runAreaStrategyCase)(parsed);
  const outputPath = (dependencies.writeReport ?? writeAreaStrategyReport)(report, parsed.outputPath);
  const strategyCase = report.strategies[0];
  logger.log(`area strategy report ok: ${outputPath}`);
  logger.log(JSON.stringify({
    areaId: report.area.id,
    strategyId: strategyCase.strategyId,
    checked: strategyCase.probes.checked,
    uniquePanoids: strategyCase.panoids.unique,
    durationMillis: strategyCase.durationMillis,
    requestsPerSecond: strategyCase.throughput.requestsPerSecond,
    mode: report.service.mode,
  }));
  return { command: "run", report, outputPath };
}

export function formatAreaStrategyRunnerHelp() {
  return [
    "PanoOn area strategy comparison runner (deterministic, no live network)",
    "",
    "Usage:",
    "  npm run compare:area-strategy -- --area <id> --strategy <id> [options]",
    "",
    "Options:",
    "  --probe-limit <1..250000>       Use a deterministic subset instead of the full planned grid.",
    "  --concurrency <1..512>          Collector concurrency (default: 32).",
    "  --output <path>                 Write to an explicit JSON path.",
    "  --allow-optional-strategy       Required for official-metadata fixture runs.",
    "  --list                          List canonical areas and allowed strategies.",
    "  -h, --help                      Show this help.",
  ].join("\n");
}

export function formatAreaStrategyRunnerList() {
  return areaBaselineSpecs.map((area) => {
    return [
      `${area.id}: ${area.label} (${area.areaKm2} km2)`,
      `  default: ${area.defaultStrategyIds.join(", ")}`,
      `  optional: ${area.optionalStrategyIds.join(", ")}`,
    ].join("\n");
  }).join("\n");
}

export function buildDeterministicSeedPoints(boundsCoordinates, limit) {
  const normalizedLimit = normalizeOptionalInteger(limit, "limit", 1, 250_000);
  const lats = boundsCoordinates.map((point) => point.lat);
  const lngs = boundsCoordinates.map((point) => point.lng);
  const minLat = Math.min(...lats);
  const maxLat = Math.max(...lats);
  const minLng = Math.min(...lngs);
  const maxLng = Math.max(...lngs);
  const columns = Math.ceil(Math.sqrt(normalizedLimit));
  const rows = Math.ceil(normalizedLimit / columns);
  const points = [];
  for (let row = 0; row < rows && points.length < normalizedLimit; row += 1) {
    for (let column = 0; column < columns && points.length < normalizedLimit; column += 1) {
      const point = {
        lat: Number((minLat + ((row + 0.5) / rows) * (maxLat - minLat)).toFixed(7)),
        lng: Number((minLng + ((column + 0.5) / columns) * (maxLng - minLng)).toFixed(7)),
      };
      if (pointInPolygon(point, boundsCoordinates)) points.push(point);
    }
  }
  assert(points.length === normalizedLimit, "The selected baseline polygon could not provide the requested deterministic probe subset");
  return points;
}

export function createDeterministicAreaTransport() {
  const requestsByKind = { coverage: 0, geophoto: 0, rpc: 0, metadata: 0 };
  const fetchImpl = async (input, request = {}) => {
    const url = String(input);
    if (url.includes("/maps/photometa/ac/v1")) {
      requestsByKind.coverage += 1;
      const fixture = fixtureFromCoverageTileUrl(url);
      const row = [[[0, fixture.panoId], null, [[null, null, fixture.location.lat, fixture.location.lng]]]];
      const payload = [null, [null, [row]]];
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify(payload);
        },
      };
    }
    if (url.includes("/maps/api/streetview/metadata")) {
      requestsByKind.metadata += 1;
      const location = new URL(url).searchParams.get("location")?.split(",").map(Number) ?? [];
      const fixture = fixtureCandidate(location[0], location[1]);
      return jsonResponse({
        status: "OK",
        pano_id: fixture.panoId,
        location: fixture.location,
        date: `${fixture.year}-${String(fixture.month).padStart(2, "0")}`,
        copyright: "Google",
      });
    }
    if (url.includes("GeoPhotoService.SingleImageSearch")) {
      requestsByKind.geophoto += 1;
      const fixture = fixtureFromGeoPhotoUrl(url);
      const payload = [
        null,
        [null, null, null, null, null, [[null, null, null, [[
          [[null, fixture.panoId], null, [[null, null, fixture.location.lat, fixture.location.lng]], ["Google"], null, null, null, null],
        ]], null, null, null, null, [[null, [fixture.year, fixture.month]]]]]],
      ];
      return {
        ok: true,
        status: 200,
        async text() {
          return `callbackfunc(${JSON.stringify(payload)})`;
        },
      };
    }
    if (url.includes("MapsJsInternalService/SingleImageSearch")) {
      requestsByKind.rpc += 1;
      const payload = JSON.parse(String(request.body ?? "null"));
      const fixture = fixtureCandidate(payload?.[1]?.[0]?.[2], payload?.[1]?.[0]?.[3]);
      return jsonResponse([
        null,
        [null, null, null, null, null, [[null, null, null, [[
          [[null, fixture.panoId], null, [[null, null, fixture.location.lat, fixture.location.lng]], ["Google"], null, [[fixture.year, fixture.month]]],
        ]]]]],
      ]);
    }
    throw new Error(`Deterministic area transport rejected unexpected request: ${url}`);
  };
  return Object.freeze({
    fetchImpl,
    snapshot() {
      return {
        mode: AREA_STRATEGY_RUNNER_MODE,
        requestCount: Object.values(requestsByKind).reduce((sum, count) => sum + count, 0),
        requestsByKind: { ...requestsByKind },
      };
    },
  });
}

export function categorizeAreaErrors(errorResults, failedProbeCount = errorResults.length) {
  const categories = {};
  for (const error of errorResults) {
    const message = String(error?.message ?? error).toLowerCase();
    let category = "unknown";
    if (/timed? out|timeout/.test(message)) category = "timeout";
    else if (/http\s*429|\b429\b/.test(message)) category = "http-429";
    else if (/http\s*5\d\d|\b5\d\d\b/.test(message)) category = "http-5xx";
    else if (/quota/.test(message)) category = "quota";
    else if (/parse|unexpected|invalid json/.test(message)) category = "parse";
    else if (/cancel/.test(message)) category = "cancelled";
    categories[category] = (categories[category] ?? 0) + 1;
  }
  const categorized = Object.values(categories).reduce((sum, count) => sum + count, 0);
  if (failedProbeCount > categorized) {
    categories.unknown = (categories.unknown ?? 0) + failedProbeCount - categorized;
  }
  return categories;
}

export function validateRunnerSelection({ areaId, strategyId, allowOptionalStrategy = false }) {
  const area = findAreaBaselineSpec(areaId);
  assert(area, `Unknown baseline area: ${areaId}`);
  const strategy = findAreaStrategyDefinition(strategyId);
  assert(strategy?.implementationStatus === "implemented", `Strategy is not implemented: ${strategyId}`);
  if (area.defaultStrategyIds.includes(strategyId)) return { areaId, strategyId, allowOptionalStrategy, area, strategy };
  if (area.optionalStrategyIds.includes(strategyId)) {
    assert(allowOptionalStrategy, `Strategy ${strategyId} requires --allow-optional-strategy`);
    return { areaId, strategyId, allowOptionalStrategy, area, strategy };
  }
  throw new Error(`Strategy ${strategyId} is not part of baseline area ${areaId}`);
}

function createStrategyCase({
  strategyId,
  result,
  plan,
  durationMillis,
  transportMetrics,
  probeLimit,
  concurrency,
  runnerMode,
  runnerVersion,
}) {
  const planned = Number(plan?.progress?.totalLocations ?? result.coverage?.checkedLocations ?? result.checkedLocations ?? 0);
  const checked = Number(result.checkedLocations ?? 0);
  const observations = result.observationMetrics ?? {
    acceptedObservations: result.successResults?.length ?? 0,
    duplicateObservations: 0,
    failedProbes: result.errorResults?.length ?? 0,
  };
  const accepted = Math.max(0, Number(observations.acceptedObservations ?? 0));
  const duplicates = Math.max(0, Number(observations.duplicateObservations ?? 0));
  const failed = Math.max(0, Number(observations.failedProbes ?? result.errorResults?.length ?? 0));
  const seconds = Math.max(0.001, durationMillis / 1000);
  const unique = result.uniquePanoIds?.length ?? 0;
  return {
    strategyId,
    state: checked > 0 && failed >= checked && unique === 0 ? "failed" : "completed",
    durationMillis,
    probes: {
      planned,
      dispatched: checked,
      checked,
      skipped: Math.max(0, planned - checked),
      failed,
    },
    panoids: {
      unique,
      successResults: accepted,
      duplicateObservations: duplicates,
      duplicateRatio: accepted > 0 ? Number((duplicates / accepted).toFixed(6)) : 0,
    },
    errorsByCategory: categorizeAreaErrors(result.errorResults ?? [], failed),
    throughput: {
      requestsPerSecond: Number((transportMetrics.requestCount / seconds).toFixed(2)),
      panoidsPerSecond: Number((unique / seconds).toFixed(2)),
    },
    spatialCoverage: summarizeSpatialCoverage(result.successResults ?? [], result.input?.boundsCoordinates ?? []),
    dateDistribution: summarizeDateDistribution(result.successResults ?? []),
    execution: {
      runnerVersion,
      mode: runnerMode,
      probeLimit,
      concurrency,
      executionStrategy: result.coverage?.executionStrategy ?? "unknown",
      schedulerVersion: result.coverage?.schedulerVersion ?? "unknown",
      schedulerMode: result.coverage?.schedulerMode ?? "unknown",
      schedulerConcurrency: {
        initial: result.coverage?.initialConcurrency ?? result.coverage?.concurrency ?? concurrency,
        min: result.coverage?.minConcurrency ?? result.coverage?.concurrency ?? concurrency,
        max: result.coverage?.maxConcurrency ?? concurrency,
      },
      requestCount: transportMetrics.requestCount,
      requestsByKind: transportMetrics.requestsByKind,
      observationMetrics: result.observationMetrics ?? null,
    },
  };
}

function summarizeSpatialCoverage(results, boundsCoordinates, columns = 10, rows = 10) {
  if (!boundsCoordinates.length) return { cellsTotal: columns * rows, cellsWithPanoids: 0, coverageRatio: 0, columns, rows };
  const lats = boundsCoordinates.map((point) => point.lat);
  const lngs = boundsCoordinates.map((point) => point.lng);
  const minLat = Math.min(...lats);
  const maxLat = Math.max(...lats);
  const minLng = Math.min(...lngs);
  const maxLng = Math.max(...lngs);
  const latSpan = Math.max(Number.EPSILON, maxLat - minLat);
  const lngSpan = Math.max(Number.EPSILON, maxLng - minLng);
  const occupied = new Set();
  for (const result of results) {
    const lat = Number(result.location?.lat);
    const lng = Number(result.location?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const row = Math.max(0, Math.min(rows - 1, Math.floor(((lat - minLat) / latSpan) * rows)));
    const column = Math.max(0, Math.min(columns - 1, Math.floor(((lng - minLng) / lngSpan) * columns)));
    occupied.add(`${row}:${column}`);
  }
  const cellsTotal = columns * rows;
  return {
    cellsTotal,
    cellsWithPanoids: occupied.size,
    coverageRatio: Number((occupied.size / cellsTotal).toFixed(6)),
    columns,
    rows,
  };
}

function summarizeDateDistribution(results) {
  const distribution = {};
  for (const result of results) {
    const year = Number(result.date?.year ?? 0);
    const key = year > 0 ? String(Math.trunc(year)) : "unknown";
    distribution[key] = (distribution[key] ?? 0) + 1;
  }
  return distribution;
}

function fixtureFromGeoPhotoUrl(url) {
  const pb = new URL(url).searchParams.get("pb") ?? "";
  const match = pb.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)!2d/);
  assert(match, "Deterministic GeoPhoto fixture could not parse request coordinates");
  return fixtureCandidate(Number(match[1]), Number(match[2]));
}

function fixtureFromCoverageTileUrl(url) {
  const pb = new URL(url).searchParams.get("pb") ?? "";
  const match = pb.match(/!1i(\d+)!2i(\d+)!3i(\d+)/);
  assert(match, "Deterministic coverage fixture could not parse tile coordinates");
  const zoom = Number(match[3]);
  const scale = 2 ** zoom;
  const lng = ((Number(match[1]) + 0.5) / scale) * 360 - 180;
  const lat = (Math.atan(Math.sinh(Math.PI * (1 - (2 * (Number(match[2]) + 0.5)) / scale))) * 180) / Math.PI;
  return fixtureCandidate(lat, lng);
}

function fixtureCandidate(lat, lng) {
  assert(Number.isFinite(lat) && Number.isFinite(lng), "Deterministic fixture requires finite coordinates");
  const latCell = Math.round(lat * 100);
  const lngCell = Math.round(lng * 100);
  const salt = Math.abs(latCell * 31 + lngCell * 17);
  return {
    panoId: `fixture_${signedCell(latCell)}_${signedCell(lngCell)}`,
    location: { lat: Number(lat.toFixed(7)), lng: Number(lng.toFixed(7)) },
    year: 2018 + (salt % 7),
    month: 1 + (Math.floor(salt / 7) % 12),
  };
}

function signedCell(value) {
  return value < 0 ? `n${Math.abs(value)}` : `p${value}`;
}

function jsonResponse(value) {
  return {
    ok: true,
    status: 200,
    async json() {
      return value;
    },
  };
}

function pointInPolygon(point, polygon) {
  let inside = false;
  for (let current = 0, previous = polygon.length - 1; current < polygon.length; previous = current, current += 1) {
    const a = polygon[current];
    const b = polygon[previous];
    const crosses = (a.lng > point.lng) !== (b.lng > point.lng)
      && point.lat < ((b.lat - a.lat) * (point.lng - a.lng)) / (b.lng - a.lng || Number.EPSILON) + a.lat;
    if (crosses) inside = !inside;
  }
  return inside;
}

function parseOptionalInteger(value, label, min, max) {
  if (value === undefined) return null;
  return normalizeOptionalInteger(Number(value), label, min, max);
}

function normalizeOptionalInteger(value, label, min, max) {
  if (value === null || value === undefined) return null;
  assert(Number.isInteger(value) && value >= min && value <= max, `${label} must be an integer from ${min} to ${max}`);
  return value;
}

function normalizeNonEmptyString(value, label) {
  assert(typeof value === "string" && value.trim().length > 0, `${label} must be a non-empty string`);
  return value.trim();
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
