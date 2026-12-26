// Area journal and /version compatibility. Discovery runs in a source process;
// neither loading a project nor starting the server needs the GSV package.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createAreaProbeScheduler } from "../../sdk/node/src/scheduling.mjs";
import { resolveCollectionProxy } from "../network-proxy.js";
import { withContext } from "../observability/context.js";
import { getLogger } from "../observability/logger.js";
import { registerSecret } from "../observability/redaction.js";
import { observeWorker } from "../observability/workers.js";
export { AREA_LEGACY_PLANNER_VERSION, AREA_REGION_GEOMETRY_SCHEMA_VERSION, AREA_REGION_PLANNER_VERSION,
  areaJobPlanIdentity, normalizeAreaJobRequest, updateAreaJobRequest } from "./request.js";

export const AREA_STRATEGY_VERSION = "p2.2";
export const AREA_STRATEGY_MODES = ["fast-geophoto", "dense-rpc-grid", "official-metadata", "hybrid", "custom"];
export const AREA_ERROR_SAMPLE_LIMIT = 200;
export const AREA_ERROR_BUDGET = 200;
export const AREA_COVERAGE_QA_SCHEMA_VERSION = 1;
export const AREA_GAP_CLASSIFICATION_SCHEMA_VERSION = 1;
export const AREA_GAP_CLASSIFIER_VERSION = "p6.3-gap-classifier-v1";

export const AREA_GAP_CATEGORIES = Object.freeze([
  "covered",
  "no-probes-planned",
  "unprocessed",
  "probes-failed",
  "no-street-view",
  "filtered-out",
  "duplicate-only",
  "low-confidence-gap",
  "expected-empty",
]);

export function normalizeAreaSearchMode(value) {
  const mode = String(value ?? "geophoto").toLowerCase();
  return ["geophoto", "rpc", "race"].includes(mode) ? mode : "geophoto";
}

/** A probe's journal key: its query unit, or its position, search profile and radius. */
export function areaProbeKey(point) {
  if (point.unitId) return point.unitId;
  return [
    Number(point?.lat).toFixed(7),
    Number(point?.lng).toFixed(7),
    String(point?.searchProfile ?? ""),
    String(point?.searchRadiusMeters ?? ""),
  ].join(":");
}

export function sampleResultsFromObservations(observations) {
  return [...observations.values()].filter(item => item.sampleId).map(item => ({
    sampleId: item.sampleId, location: item.location, searchRadiusMeters: item.searchRadiusMeters,
    rootPanoId: item.rootPanoId, matches: item.matches ?? [], requestAttempts: item.requestAttempts ?? 0,
  }));
}

export function createCollectorAreaProbeScheduler(options = {}) {
  return createAreaProbeScheduler({
    concurrency: options.concurrency,
    initialConcurrency: options.initialConcurrency,
    mode: options.schedulerMode,
    fallbackConcurrency: 24,
    fallbackInitialConcurrency: 32,
    minConcurrency: 4,
    maxConcurrency: 512,
  });
}

// The legacy collector is only used by source-tree tools without a plugin
// service. Never look in the installed packages directory or load its code.
const root = new URL("../../", import.meta.url);
const developmentCollector = new URL("plugins/panoone.gsv/collector/index.mjs", root);
const sourceCheckout = existsSync(new URL("scripts/plugins/pack.mjs", root)) && existsSync(developmentCollector);
/** The collector's host inside the service (plugins/panoone.gsv/collector/host.mjs). */
export const serviceCollectorHost = Object.freeze({
  recordEvent: (...args) => getLogger().recordEvent(...args),
  withRequestContext: (run) => withContext({ requestId: randomUUID() }, run),
  registerSecret,
  resolveNetwork: resolveCollectionProxy,
  observeWorker: (worker, action, expectedExit) => observeWorker(worker, action, undefined, expectedExit),
});

export function missingGsv() {
  return Object.assign(new Error("请在插件页面安装并启用 Google Street View (panoone.gsv)。"), {
    status: 409, code: "gsv_plugin_required",
  });
}

export async function requireAreaSource(source) {
  if (!source) {
    if (!sourceCheckout) throw missingGsv();
    return;
  }
  const capabilities = await source.plugins.sourceCapabilities(source.namespace);
  if (capabilities?.discover?.resume !== "checkpoint") throw missingGsv();
}

export async function collectAreaMetadata(body, options = {}) {
  if (!sourceCheckout) throw missingGsv();
  const collector = await import(developmentCollector);
  return collector.collectAreaMetadata(body, { ...options, host: options.host ?? serviceCollectorHost });
}

export async function previewGsvCollectionPlan(request, { source, signal, ...options } = {}) {
  await requireAreaSource(source);
  if (!source) {
    const collector = await import(developmentCollector);
    return collector.previewGsvCollectionPlan(request, { ...options, host: options.host ?? serviceCollectorHost });
  }
  const region = request.regionGeometry ?? {
    type: "Polygon", coordinates: [request.boundsCoordinates.map(({ lng, lat }) => [lng, lat])],
  };
  const { collectionMode, collectionPlannerVersion, samplingIntervalMeters, radiusMultiplier,
    searchRadiusMeters, includeHistory, includeAdjacent, filters } = request;
  const settings = { collectionMode, collectionPlannerVersion, samplingIntervalMeters, radiusMultiplier,
    searchRadiusMeters, includeHistory, includeAdjacent, filters, outdoorOnly: request.options?.outdoorOnly !== false };
  const reply = await source.plugins.estimate(source.namespace, { region, settings }, { signal });
  if (!reply?.estimate?.preview) throw new Error("Google Street View 插件未返回采集计划。");
  return reply.estimate.preview;
}
