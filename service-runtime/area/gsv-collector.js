// The GSV area collector lives in the panoone.gsv plugin (M5). Area jobs (/v1/area)
// still use it inside the service: they normalize their requests with it, preview
// collection plans, rebuild sample results from a journal, and collect here when the
// plugin cannot take a job (plugin-collection.js, F-055). This module is the kernel's
// only import of plugin code (F-059). The collector runs with the service's
// diagnostics, proxy routes and worker observation as its host.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

import * as collector from "../../plugins/panoone.gsv/collector/index.mjs";
import { resolveCollectionProxy } from "../network-proxy.js";
import { withContext } from "../observability/context.js";
import { getLogger } from "../observability/logger.js";
import { registerSecret } from "../observability/redaction.js";
import { observeWorker } from "../observability/workers.js";

export {
  AREA_COVERAGE_QA_SCHEMA_VERSION, AREA_ERROR_BUDGET, AREA_ERROR_SAMPLE_LIMIT, AREA_GAP_CATEGORIES,
  AREA_GAP_CLASSIFICATION_SCHEMA_VERSION, AREA_GAP_CLASSIFIER_VERSION, AREA_LEGACY_PLANNER_VERSION,
  AREA_REGION_GEOMETRY_SCHEMA_VERSION, AREA_REGION_PLANNER_VERSION, AREA_STRATEGY_MODES, AREA_STRATEGY_VERSION,
  areaJobPlanIdentity, areaProbeKey, createCollectorAreaProbeScheduler, normalizeAreaSearchMode,
  sampleResultsFromObservations,
} from "../../plugins/panoone.gsv/collector/index.mjs";

// /version describes GSV collection with the discovery settings panoone.gsv declares
// for its source (plugin.json: contributes.sources[gsv].settings).
const GSV_PLUGIN_DIR = new URL("../../plugins/panoone.gsv/", import.meta.url);
const readPluginJson = (name) => JSON.parse(readFileSync(new URL(name, GSV_PLUGIN_DIR), "utf8"));
const deepFreeze = (value) => {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
};
export const GSV_COLLECTION_SETTINGS = deepFreeze(readPluginJson(
  readPluginJson("plugin.json").contributes.sources.find(({ namespace }) => namespace === "gsv").settings));

/** The collector's host inside the service (plugins/panoone.gsv/collector/host.mjs). */
export const serviceCollectorHost = Object.freeze({
  recordEvent: (...args) => getLogger().recordEvent(...args),
  withRequestContext: (run) => withContext({ requestId: randomUUID() }, run),
  registerSecret,
  resolveNetwork: resolveCollectionProxy,
  observeWorker: (worker, action, expectedExit) => observeWorker(worker, action, undefined, expectedExit),
});

export function collectAreaMetadata(body, options = {}) {
  return collector.collectAreaMetadata(body, { ...options, host: options.host ?? serviceCollectorHost });
}

export function previewGsvCollectionPlan(request, options = {}) {
  return collector.previewGsvCollectionPlan(request, { ...options, host: options.host ?? serviceCollectorHost });
}

// The service checks a request's proxy settings; the plugin normalizes the rest.
export function normalizeAreaJobRequest(body = {}) {
  resolveCollectionProxy(body.options?.proxyUrl, { noProxy: body.options?.noProxy });
  return collector.normalizeAreaJobRequest(body);
}

export function updateAreaJobRequest(current, patch, options) {
  const candidate = { ...current, ...patch };
  resolveCollectionProxy(candidate.options?.proxyUrl, { noProxy: candidate.options?.noProxy });
  return collector.updateAreaJobRequest(current, patch, options);
}
