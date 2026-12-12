import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import {
  formatAreaStrategyRunnerList,
  runAreaStrategyCase,
  validateRunnerSelection,
} from "./area-strategy-runner.mjs";
import { validateAreaStrategyParityReport } from "./area-strategy-contract.mjs";
import { repoRoot } from "./benchmark-report.mjs";

export const LIVE_AREA_BASELINE_SCHEMA_VERSION = 1;
export const LIVE_AREA_BASELINE_RUNNER_VERSION = "p6.5-live-area-baseline-v1";
export const LIVE_AREA_BASELINE_MODE = "live-explicit-opt-in";
export const LIVE_AREA_BASELINE_STORAGE_POLICY = "external-local-only";
export const LIVE_AREA_BASELINE_ENABLE_ENV = "PANOON_ENABLE_LIVE_AREA_BASELINE";
export const LIVE_AREA_BASELINE_CONFIRM_ENV = "PANOON_LIVE_AREA_BASELINE_CONFIRM";
export const LIVE_AREA_BASELINE_OUTPUT_ENV = "PANOON_LIVE_AREA_BASELINE_OUTPUT_DIR";
export const LIVE_AREA_BASELINE_CONFIRM_VALUE = "I_UNDERSTAND_LIVE_REQUESTS_MAY_INCUR_COSTS";

const liveGateGrants = new WeakSet();
const GOOGLE_KEY_ENV = "GOOGLE_MAPS_API_KEY";
const GOOGLE_KEY_FILE_ENV = "GOOGLE_MAPS_API_KEY_FILE";
const LIVE_REQUEST_TARGETS = Object.freeze({
  "maps.googleapis.com/maps/api/streetview/metadata": Object.freeze({ kind: "metadata", method: "GET" }),
  "maps.googleapis.com/maps/api/js/GeoPhotoService.SingleImageSearch": Object.freeze({ kind: "geophoto", method: "GET" }),
  "www.google.com/maps/photometa/ac/v1": Object.freeze({ kind: "geophoto", method: "GET" }),
  "www.google.com/$rpc/google.internal.maps.mapsjs.v1.MapsJsInternalService/SingleImageSearch": Object.freeze({ kind: "rpc", method: "POST" }),
});
const LIVE_REPORT_FIELDS = Object.freeze([
  "appVersion",
  "area",
  "comparisons",
  "createdAtMillis",
  "environment",
  "gitCommit",
  "liveBaseline",
  "reportType",
  "schemaVersion",
  "service",
  "strategies",
  "strategyContractVersion",
  "summary",
]);
const LIVE_SERVICE_FIELDS = Object.freeze([
  "buildId",
  "mode",
  "networkAccess",
  "runnerVersion",
  "storagePolicy",
  "strategyVersion",
  "version",
]);
const LIVE_STRATEGY_FIELDS = Object.freeze([
  "dateDistribution",
  "durationMillis",
  "errorsByCategory",
  "execution",
  "panoids",
  "probes",
  "spatialCoverage",
  "state",
  "strategyId",
  "throughput",
]);
const LIVE_EXECUTION_FIELDS = Object.freeze([
  "concurrency",
  "executionStrategy",
  "mode",
  "observationMetrics",
  "probeLimit",
  "requestCount",
  "requestsByKind",
  "runnerVersion",
  "schedulerConcurrency",
  "schedulerMode",
  "schedulerVersion",
]);
const LIVE_METADATA_FIELDS = Object.freeze([
  "credentialSource",
  "credentialsPersisted",
  "fetchTimeoutMs",
  "networkAccess",
  "runnerVersion",
  "schemaVersion",
  "storagePolicy",
]);

export function parseLiveAreaBaselineArgs(args) {
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      area: { type: "string" },
      strategy: { type: "string", multiple: true },
      "probe-limit": { type: "string" },
      concurrency: { type: "string" },
      "timeout-ms": { type: "string" },
      "allow-optional-strategy": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      list: { type: "boolean", default: false },
    },
  });

  if (values.help) return { command: "help" };
  if (values.list) return { command: "list" };
  assert(typeof values.area === "string" && values.area.length > 0, "--area is required");
  assert(Array.isArray(values.strategy) && values.strategy.length === 1, "Exactly one --strategy value is required");
  const selection = validateRunnerSelection({
    areaId: values.area,
    strategyId: values.strategy[0],
    allowOptionalStrategy: values["allow-optional-strategy"],
  });
  return {
    command: "run",
    areaId: selection.areaId,
    strategyId: selection.strategyId,
    allowOptionalStrategy: selection.allowOptionalStrategy,
    probeLimit: parseOptionalInteger(values["probe-limit"], "--probe-limit", 1, 250_000),
    concurrency: parseOptionalInteger(values.concurrency, "--concurrency", 1, 512) ?? 32,
    fetchTimeoutMs: parseOptionalInteger(values["timeout-ms"], "--timeout-ms", 250, 120_000) ?? 10_000,
  };
}

export function resolveLiveAreaBaselineGate(env = process.env, options = {}) {
  assert(env?.[LIVE_AREA_BASELINE_ENABLE_ENV] === "1", `${LIVE_AREA_BASELINE_ENABLE_ENV}=1 is required before any live request`);
  assert(
    env?.[LIVE_AREA_BASELINE_CONFIRM_ENV] === LIVE_AREA_BASELINE_CONFIRM_VALUE,
    `${LIVE_AREA_BASELINE_CONFIRM_ENV}=${LIVE_AREA_BASELINE_CONFIRM_VALUE} is required before any live request`,
  );
  const rawOutputDir = String(env?.[LIVE_AREA_BASELINE_OUTPUT_ENV] ?? "").trim();
  assert(rawOutputDir.length > 0, `${LIVE_AREA_BASELINE_OUTPUT_ENV} is required`);
  assert(path.isAbsolute(rawOutputDir), `${LIVE_AREA_BASELINE_OUTPUT_ENV} must be an absolute path outside the repository`);
  const repositoryRoot = path.resolve(options.repoRoot ?? repoRoot);
  const outputDir = path.resolve(rawOutputDir);
  assertPathOutsideRepository(repositoryRoot, outputDir);
  const gate = Object.freeze({
    networkAccess: LIVE_AREA_BASELINE_MODE,
    outputDir,
    repositoryRoot,
  });
  liveGateGrants.add(gate);
  return gate;
}

export function resolveLiveAreaBaselineCredential(strategyId, env = process.env, options = {}) {
  if (strategyId !== "official-metadata") {
    return Object.freeze({ googleMapsKey: "", source: "none" });
  }
  const inlineKey = String(env?.[GOOGLE_KEY_ENV] ?? "").trim();
  const keyFile = String(env?.[GOOGLE_KEY_FILE_ENV] ?? "").trim();
  assert(!(inlineKey && keyFile), `${GOOGLE_KEY_ENV} and ${GOOGLE_KEY_FILE_ENV} cannot both be set`);
  if (inlineKey) {
    return Object.freeze({ googleMapsKey: normalizeGoogleMapsKey(inlineKey), source: "environment-variable" });
  }
  assert(keyFile.length > 0, `official-metadata requires ${GOOGLE_KEY_ENV} or ${GOOGLE_KEY_FILE_ENV}`);
  assert(path.isAbsolute(keyFile), `${GOOGLE_KEY_FILE_ENV} must be an absolute path`);
  const repositoryRoot = fs.realpathSync.native(path.resolve(options.repoRoot ?? repoRoot));
  let resolvedKeyFile;
  try {
    resolvedKeyFile = fs.realpathSync.native(path.resolve(keyFile));
  } catch (error) {
    throw new Error(`Could not resolve ${GOOGLE_KEY_FILE_ENV}: ${error?.code ?? "resolve-failed"}`);
  }
  assertPathOutsideRepository(repositoryRoot, resolvedKeyFile, GOOGLE_KEY_FILE_ENV);
  const readFileSync = options.readFileSync ?? fs.readFileSync;
  let fileValue;
  try {
    fileValue = readFileSync(resolvedKeyFile, "utf8");
  } catch (error) {
    throw new Error(`Could not read ${GOOGLE_KEY_FILE_ENV}: ${error?.code ?? "read-failed"}`);
  }
  return Object.freeze({ googleMapsKey: normalizeGoogleMapsKey(fileValue), source: "environment-file" });
}

export function classifyLiveAreaRequest(input) {
  return resolveLiveAreaRequestTarget(input).kind;
}

function resolveLiveAreaRequestTarget(input) {
  const rawUrl = input instanceof URL ? input.href : typeof input === "string" ? input : input?.url;
  assert(typeof rawUrl === "string" && rawUrl.length > 0, "Live area transport requires an absolute URL");
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("Live area transport rejected an invalid URL");
  }
  assert(url.protocol === "https:", "Live area transport permits HTTPS only");
  assert(url.port === "", "Live area transport rejects non-default ports");
  const target = LIVE_REQUEST_TARGETS[`${url.hostname}${url.pathname}`];
  assert(target, `Live area transport rejected non-allowlisted target: ${url.hostname}${url.pathname}`);
  return target;
}

export function createLiveAreaTransport(options = {}) {
  const networkFetch = options.fetchImpl ?? globalThis.fetch;
  assert(typeof networkFetch === "function", "A fetch implementation is required for live area baselines");
  const abortSignal = globalThis.AbortSignal;
  assert(
    typeof abortSignal?.timeout === "function" && typeof abortSignal?.any === "function",
    "Live area baselines require AbortSignal.timeout and AbortSignal.any support",
  );
  const timeoutMs = normalizeBoundedInteger(options.timeoutMs ?? 10_000, "Live transport timeoutMs", 250, 120_000);
  const requestsByKind = { geophoto: 0, rpc: 0, metadata: 0 };
  let requestCount = 0;
  return Object.freeze({
    async fetchImpl(input, init = {}) {
      const target = resolveLiveAreaRequestTarget(input);
      const method = String(init.method ?? input?.method ?? "GET").toUpperCase();
      assert(method === target.method, `Live area transport requires ${target.method} for ${target.kind} requests`);
      requestCount += 1;
      requestsByKind[target.kind] += 1;
      const existingSignal = init.signal ?? input?.signal;
      const timeoutSignal = abortSignal.timeout(timeoutMs);
      const signal = existingSignal ? abortSignal.any([existingSignal, timeoutSignal]) : timeoutSignal;
      return networkFetch(input, { ...init, redirect: "error", signal });
    },
    snapshot() {
      return {
        mode: LIVE_AREA_BASELINE_MODE,
        requestCount,
        requestsByKind: { ...requestsByKind },
      };
    },
  });
}

export async function runLiveAreaBaselineCase(options) {
  assertLiveGate(options.gate);
  const credential = normalizeCredential(options.strategyId, options.credential);
  const fetchTimeoutMs = normalizeBoundedInteger(options.fetchTimeoutMs ?? 10_000, "fetchTimeoutMs", 250, 120_000);
  const transport = options.transport ?? createLiveAreaTransport({ fetchImpl: options.fetchImpl, timeoutMs: fetchTimeoutMs });
  assert(typeof transport?.snapshot === "function", "Live area transport must expose a snapshot");
  const initialTransport = transport.snapshot();
  assert(initialTransport?.mode === LIVE_AREA_BASELINE_MODE, "Live area transport must identify explicit live mode before execution");
  assert(initialTransport?.requestCount === 0, "Live area transport must be unused before execution");
  const report = await runAreaStrategyCase({
    areaId: options.areaId,
    strategyId: options.strategyId,
    allowOptionalStrategy: options.allowOptionalStrategy,
    probeLimit: options.probeLimit,
    concurrency: options.concurrency,
    fetchTimeoutMs,
    transport,
    runnerVersion: LIVE_AREA_BASELINE_RUNNER_VERSION,
    ...(credential.googleMapsKey ? { googleMapsKey: credential.googleMapsKey } : {}),
    ...(options.collector ? { collector: options.collector } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.performanceNow ? { performanceNow: options.performanceNow } : {}),
    ...(options.onPlan ? { onPlan: options.onPlan } : {}),
    ...(options.onProgress ? { onProgress: options.onProgress } : {}),
    ...(options.onSchedulerState ? { onSchedulerState: options.onSchedulerState } : {}),
    ...(options.onError ? { onError: options.onError } : {}),
    ...(options.shouldCancel ? { shouldCancel: options.shouldCancel } : {}),
  });
  report.liveBaseline = {
    schemaVersion: LIVE_AREA_BASELINE_SCHEMA_VERSION,
    runnerVersion: LIVE_AREA_BASELINE_RUNNER_VERSION,
    networkAccess: LIVE_AREA_BASELINE_MODE,
    storagePolicy: LIVE_AREA_BASELINE_STORAGE_POLICY,
    credentialSource: credential.source,
    credentialsPersisted: false,
    fetchTimeoutMs,
  };
  report.service.networkAccess = LIVE_AREA_BASELINE_MODE;
  report.service.storagePolicy = LIVE_AREA_BASELINE_STORAGE_POLICY;
  const serializedReport = JSON.stringify(report);
  assert(!credential.googleMapsKey || !serializedReport.includes(credential.googleMapsKey), "Live credential must never be persisted in a report");
  assert(!serializedReport.includes(options.gate.outputDir), "Live output directory must never be persisted in a report");
  validateLiveAreaBaselineReport(report);
  return report;
}

export function validateLiveAreaBaselineReport(report) {
  validateAreaStrategyParityReport(report);
  assertExactFields(report, LIVE_REPORT_FIELDS, "Live area baseline report");
  assert(report.strategies.length === 1, "Live area baseline reports must contain exactly one strategy case");
  assert(report.comparisons.length === 0, "A single-case live baseline report must not contain comparisons");
  assertExactFields(report.service, LIVE_SERVICE_FIELDS, "Live area baseline service");
  assert(report.service.mode === LIVE_AREA_BASELINE_MODE, "Live area baseline service mode is invalid");
  assert(report.service.runnerVersion === LIVE_AREA_BASELINE_RUNNER_VERSION, "Live area baseline service runnerVersion is stale");
  assert(report.service.networkAccess === LIVE_AREA_BASELINE_MODE, "Live area baseline network access marker is missing");
  assert(report.service.storagePolicy === LIVE_AREA_BASELINE_STORAGE_POLICY, "Live area baseline storage policy is invalid");
  const strategy = report.strategies[0];
  assertExactFields(strategy, LIVE_STRATEGY_FIELDS, "Live area baseline strategy");
  const execution = strategy.execution;
  assertExactFields(execution, LIVE_EXECUTION_FIELDS, "Live area baseline execution");
  assert(execution?.mode === LIVE_AREA_BASELINE_MODE, "Live strategy execution mode is invalid");
  assert(execution?.runnerVersion === LIVE_AREA_BASELINE_RUNNER_VERSION, "Live strategy runnerVersion is stale");
  validateLiveRequestMetrics(strategy.strategyId, execution);
  assertExactFields(report.liveBaseline, LIVE_METADATA_FIELDS, "Live area baseline metadata");
  assert(report.liveBaseline?.schemaVersion === LIVE_AREA_BASELINE_SCHEMA_VERSION, "Live baseline schemaVersion must be 1");
  assert(report.liveBaseline?.runnerVersion === LIVE_AREA_BASELINE_RUNNER_VERSION, "Live baseline runnerVersion is stale");
  assert(report.liveBaseline?.networkAccess === LIVE_AREA_BASELINE_MODE, "Live baseline networkAccess is invalid");
  assert(report.liveBaseline?.storagePolicy === LIVE_AREA_BASELINE_STORAGE_POLICY, "Live baseline storagePolicy is invalid");
  assert(["none", "environment-variable", "environment-file"].includes(report.liveBaseline?.credentialSource), "Live baseline credentialSource is invalid");
  assert(report.liveBaseline?.credentialsPersisted === false, "Live baseline must declare that credentials are not persisted");
  assert(
    Number.isInteger(report.liveBaseline?.fetchTimeoutMs)
      && report.liveBaseline.fetchTimeoutMs >= 250
      && report.liveBaseline.fetchTimeoutMs <= 120_000,
    "Live baseline fetchTimeoutMs is invalid",
  );
  const serialized = JSON.stringify(report);
  assert(!/https?:\/\//i.test(serialized), "Live baseline reports must not persist request or service URLs");
  assert(!/(GOOGLE_MAPS_API_KEY|GOOGLE_MAPS_API_KEY_FILE)/.test(serialized), "Live baseline reports must not persist credential environment names");
  assert(!/AIza[0-9A-Za-z_-]{20,}/.test(serialized), "Live baseline reports must not persist Google API key material");
  assert(!/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(serialized), "Live baseline reports must not persist private key material");
  assertNoSecretBearingFields(report);
  return report;
}

export function writeLiveAreaBaselineReport(report, gate, options = {}) {
  assertLiveGate(gate);
  validateLiveAreaBaselineReport(report);
  const outputDir = prepareLiveAreaBaselineOutputDirectory(gate);
  const strategyId = report.strategies[0].strategyId;
  const timestamp = new Date(report.createdAtMillis).toISOString().replace(/[:.]/g, "-");
  const filename = `area-live-${report.area.id}--${strategyId}--${timestamp}.json`;
  const outputPath = path.join(outputDir, filename);
  assert(!fs.existsSync(outputPath), `Live baseline report already exists: ${filename}`);
  const tempSuffix = String(options.tempSuffix ?? randomUUID());
  assert(/^[a-zA-Z0-9-]+$/.test(tempSuffix), "Live baseline temporary suffix is invalid");
  const tempPath = path.join(outputDir, `.${filename}.${process.pid}.${tempSuffix}.tmp`);
  const content = `${JSON.stringify(report, null, 2)}\n`;
  try {
    fs.writeFileSync(tempPath, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    bestEffortFsync(tempPath);
    fs.renameSync(tempPath, outputPath);
  } catch (error) {
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
  return outputPath;
}

export async function runLiveAreaBaselineCli(args, dependencies = {}) {
  const logger = dependencies.logger ?? console;
  const parsed = parseLiveAreaBaselineArgs(args);
  if (parsed.command === "help") {
    logger.log(formatLiveAreaBaselineHelp());
    return parsed;
  }
  if (parsed.command === "list") {
    logger.log(formatAreaStrategyRunnerList());
    return parsed;
  }

  const env = dependencies.env ?? process.env;
  const gate = (dependencies.resolveGate ?? resolveLiveAreaBaselineGate)(env, { repoRoot: dependencies.repoRoot ?? repoRoot });
  const credential = (dependencies.resolveCredential ?? resolveLiveAreaBaselineCredential)(parsed.strategyId, env);
  const progress = createLiveAreaProgressReporter(logger);
  logger.log(`live area baseline enabled: ${parsed.areaId} / ${parsed.strategyId}`);
  const report = await (dependencies.runCase ?? runLiveAreaBaselineCase)({
    ...parsed,
    gate,
    credential,
    ...(dependencies.fetchImpl ? { fetchImpl: dependencies.fetchImpl } : {}),
    ...(dependencies.collector ? { collector: dependencies.collector } : {}),
    ...(dependencies.now ? { now: dependencies.now } : {}),
    ...(dependencies.performanceNow ? { performanceNow: dependencies.performanceNow } : {}),
    onPlan: progress.onPlan,
    onProgress: progress.onProgress,
  });
  const outputPath = (dependencies.writeReport ?? writeLiveAreaBaselineReport)(report, gate);
  const strategy = report.strategies[0];
  logger.log(`live area baseline saved: ${outputPath}`);
  logger.log(JSON.stringify({
    areaId: report.area.id,
    strategyId: strategy.strategyId,
    checked: strategy.probes.checked,
    uniquePanoids: strategy.panoids.unique,
    failed: strategy.probes.failed,
    durationMillis: strategy.durationMillis,
    requestsPerSecond: strategy.throughput.requestsPerSecond,
  }));
  return { command: "run", report, outputPath };
}

export function createLiveAreaProgressReporter(logger = console) {
  let total = 0;
  let lastChecked = -1;
  return Object.freeze({
    onPlan(plan) {
      total = Number(plan?.progress?.totalLocations ?? 0);
      logger.log(`live area plan: ${total} probes`);
    },
    onProgress(progress) {
      const checked = Number(progress?.checkedLocations ?? 0);
      const currentTotal = Number(progress?.totalLocations ?? total);
      if (checked === lastChecked) return;
      lastChecked = checked;
      const percent = currentTotal > 0 ? Math.min(100, Math.round((checked / currentTotal) * 100)) : 0;
      logger.log(`live area progress: ${checked}/${currentTotal} (${percent}%), ${Number(progress?.uniquePanoIds ?? 0)} unique, ${Number(progress?.errorCount ?? 0)} errors`);
    },
  });
}

export function formatLiveAreaBaselineHelp() {
  return [
    "PanoOn optional live area baseline runner",
    "",
    "This command can contact live Google services and may incur usage or billing.",
    "It is disabled unless all three environment gates below are set explicitly.",
    "",
    "Required environment:",
    `  ${LIVE_AREA_BASELINE_ENABLE_ENV}=1`,
    `  ${LIVE_AREA_BASELINE_CONFIRM_ENV}=${LIVE_AREA_BASELINE_CONFIRM_VALUE}`,
    `  ${LIVE_AREA_BASELINE_OUTPUT_ENV}=<absolute directory outside this repository>`,
    "",
    "Usage:",
    "  npm run compare:area-strategy:live -- --area <id> --strategy <id> [options]",
    "",
    "Options:",
    "  --probe-limit <1..250000>       Use a bounded deterministic probe subset.",
    "  --concurrency <1..512>          Collector concurrency (default: 32).",
    "  --timeout-ms <250..120000>      Per-request timeout (default: 10000).",
    "  --allow-optional-strategy       Required for official-metadata.",
    "  --list                          List canonical areas and strategies without networking.",
    "  -h, --help                      Show this help without networking.",
    "",
    `official-metadata additionally reads ${GOOGLE_KEY_ENV} or ${GOOGLE_KEY_FILE_ENV}.`,
    "Credentials are never accepted as CLI arguments and never written to reports.",
  ].join("\n");
}

function prepareLiveAreaBaselineOutputDirectory(gate) {
  assertLiveGate(gate);
  fs.mkdirSync(gate.outputDir, { recursive: true });
  const realRepositoryRoot = fs.realpathSync.native(gate.repositoryRoot);
  const realOutputDir = fs.realpathSync.native(gate.outputDir);
  assertPathOutsideRepository(realRepositoryRoot, realOutputDir);
  return realOutputDir;
}

function normalizeCredential(strategyId, value) {
  const credential = value ?? { googleMapsKey: "", source: "none" };
  assert(credential && typeof credential === "object", "Live credential selection is invalid");
  const source = String(credential.source ?? "");
  assert(["none", "environment-variable", "environment-file"].includes(source), "Live credential source is invalid");
  let googleMapsKey = String(credential.googleMapsKey ?? "");
  if (strategyId === "official-metadata") {
    assert(source !== "none" && googleMapsKey.length > 0, "official-metadata requires a live Google Maps key");
    googleMapsKey = normalizeGoogleMapsKey(googleMapsKey);
  } else {
    assert(source === "none" && googleMapsKey.length === 0, "Default live baseline strategies must not receive Google credentials");
  }
  return { googleMapsKey, source };
}

function normalizeGoogleMapsKey(value) {
  const key = String(value ?? "").trim();
  assert(key.length >= 8 && key.length <= 4096, "Google Maps key must contain 8 to 4096 non-whitespace characters");
  assert(!/[\r\n\0]/.test(key), "Google Maps key must be a single line");
  return key;
}

function validateLiveRequestMetrics(strategyId, execution) {
  assert(Number.isInteger(execution.requestCount) && execution.requestCount >= 0, "Live execution requestCount must be a non-negative integer");
  assertExactFields(execution.requestsByKind, ["geophoto", "metadata", "rpc"], "Live execution requestsByKind");
  for (const [kind, count] of Object.entries(execution.requestsByKind)) {
    assert(Number.isInteger(count) && count >= 0, `Live execution ${kind} request count must be a non-negative integer`);
  }
  const sum = Object.values(execution.requestsByKind).reduce((total, count) => total + count, 0);
  assert(sum === execution.requestCount, "Live execution requestCount must equal requestsByKind total");
  const allowedKinds = {
    "fast-geophoto": new Set(["geophoto"]),
    "dense-rpc-grid": new Set(["rpc"]),
    hybrid: new Set(["geophoto", "rpc"]),
    "official-metadata": new Set(["metadata"]),
  }[strategyId];
  assert(allowedKinds, `Live request metrics do not support strategy ${strategyId}`);
  for (const [kind, count] of Object.entries(execution.requestsByKind)) {
    assert(count === 0 || allowedKinds.has(kind), `${strategyId} report contains unexpected ${kind} requests`);
  }
}

function assertNoSecretBearingFields(value, currentPath = "report") {
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertNoSecretBearingFields(item, `${currentPath}[${index}]`));
    return;
  }
  if (!value || typeof value !== "object") return;
  for (const [key, child] of Object.entries(value)) {
    assert(
      !/^(?:api[_-]?key|secret|token|password|credential(?:value|path|file)|key[_-]?file|output[_-]?dir|server[_-]?url|endpoint|request[_-]?url)$/i.test(key),
      `Live baseline report contains forbidden field ${currentPath}.${key}`,
    );
    assertNoSecretBearingFields(child, `${currentPath}.${key}`);
  }
}

function assertExactFields(value, expectedFields, label) {
  assert(value && typeof value === "object" && !Array.isArray(value), `${label} must be an object`);
  const actual = Object.keys(value).sort();
  const expected = [...expectedFields].sort();
  assert(JSON.stringify(actual) === JSON.stringify(expected), `${label} fields are invalid`);
}

function assertLiveGate(gate) {
  assert(gate && typeof gate === "object" && liveGateGrants.has(gate), "A validated live area baseline environment gate is required");
}

function assertPathOutsideRepository(repositoryRoot, candidate, label = LIVE_AREA_BASELINE_OUTPUT_ENV) {
  const relative = path.relative(normalizeComparablePath(repositoryRoot), normalizeComparablePath(candidate));
  const inside = relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
  assert(!inside, `${label} must resolve outside the repository`);
}

function normalizeComparablePath(value) {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function parseOptionalInteger(value, label, min, max) {
  if (value === undefined) return null;
  return normalizeBoundedInteger(value, label, min, max);
}

function normalizeBoundedInteger(value, label, min, max) {
  const number = Number(value);
  assert(Number.isInteger(number) && number >= min && number <= max, `${label} must be an integer from ${min} to ${max}`);
  return number;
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
