import fs from "node:fs";
import path from "node:path";
import { benchmarkEnvironment, gitCommit, repoRoot } from "./benchmark-report.mjs";

const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));

export const AREA_STRATEGY_CONTRACT_VERSION = "p6.1";
export const AREA_STRATEGY_REPORT_SCHEMA_VERSION = 1;
export const AREA_STRATEGY_REPORT_TYPE = "area-strategy-parity";
export const AREA_STRATEGY_POLICY_VERSION = "p6.1-2026-07-10";

export const areaStrategyPolicySources = Object.freeze([
  Object.freeze({
    id: "google-maps-platform-terms",
    title: "Google Maps Platform Terms of Service",
    url: "https://cloud.google.com/maps-platform/terms",
  }),
  Object.freeze({
    id: "street-view-usage-billing",
    title: "Street View Static API Usage and Billing",
    url: "https://developers.google.com/maps/documentation/streetview/usage-and-billing",
  }),
  Object.freeze({
    id: "google-maps-security-guidance",
    title: "Google Maps Platform security guidance",
    url: "https://developers.google.com/maps/api-security-best-practices",
  }),
  Object.freeze({
    id: "street-view-policies",
    title: "Policies and attributions for Street View Static API",
    url: "https://developers.google.com/maps/documentation/streetview/policies",
  }),
  Object.freeze({
    id: "street-view-static-best-practices",
    title: "Best Practices Using Street View Static API",
    url: "https://developers.google.com/maps/documentation/streetview/static-web-api-best-practices",
  }),
]);

export const areaStrategyDefinitions = Object.freeze([
  Object.freeze({
    id: "fast-geophoto",
    label: "Fast GeoPhoto",
    family: "current-dense-rpc-api-probe",
    implementationStatus: "implemented",
    accessModel: "server-rpc-contract",
    credentialRequirement: "server-optional-google-key",
    sourceClass: "undocumented-google-interface",
    policyStatus: "production-review-required",
    credentialBoundary: "server-only-optional-secret-fallback",
    requestProfile: "single-path-per-probe",
    stabilityClass: "undocumented-unstable",
    description: "Uses the server GeoPhoto candidate path and dense client coverage seeds when provided.",
  }),
  Object.freeze({
    id: "dense-rpc-grid",
    label: "Dense RPC Grid",
    family: "current-dense-rpc-api-probe",
    implementationStatus: "implemented",
    accessModel: "server-rpc-contract",
    credentialRequirement: "server-optional-google-key",
    sourceClass: "undocumented-google-interface",
    policyStatus: "production-review-required",
    credentialBoundary: "server-only-optional-secret-fallback",
    requestProfile: "single-path-per-probe",
    stabilityClass: "undocumented-unstable",
    description: "Uses the server RPC candidate path over a dense area grid.",
  }),
  Object.freeze({
    id: "official-metadata",
    label: "Official Metadata",
    family: "official-key-only",
    implementationStatus: "implemented",
    accessModel: "official-google-metadata-api",
    credentialRequirement: "server-google-key-required",
    sourceClass: "documented-google-api",
    policyStatus: "terms-billing-gated",
    credentialBoundary: "server-secret-required",
    requestProfile: "single-official-request-per-probe",
    stabilityClass: "documented-supported",
    description: "Uses the official Google Street View metadata API from the server side.",
  }),
  Object.freeze({
    id: "hybrid",
    label: "Hybrid Race",
    family: "hybrid-broad-then-refine",
    implementationStatus: "implemented",
    accessModel: "server-rpc-contract",
    credentialRequirement: "server-optional-google-key",
    sourceClass: "undocumented-google-interface",
    policyStatus: "production-review-required",
    credentialBoundary: "server-only-optional-secret-fallback",
    requestProfile: "dual-race-up-to-two-per-probe",
    stabilityClass: "undocumented-unstable",
    description: "Uses the current hybrid/race search mode to compare available candidate paths.",
  }),
  Object.freeze({
    id: "progressive-frontier",
    label: "Progressive Frontier",
    family: "progressive-frontier-expansion",
    implementationStatus: "planned",
    accessModel: "requires-review",
    credentialRequirement: "server-side-only",
    sourceClass: "source-neutral-planned",
    policyStatus: "source-review-required",
    credentialBoundary: "server-only-source-dependent",
    requestProfile: "planner-dependent",
    stabilityClass: "not-implemented",
    description: "Planned frontier-style expansion from seed probes for fast spread across connected coverage.",
  }),
  Object.freeze({
    id: "road-biased-probe",
    label: "Road-Biased Probe",
    family: "road-biased-coverage-hints",
    implementationStatus: "planned",
    accessModel: "requires-review",
    credentialRequirement: "server-side-only",
    sourceClass: "source-neutral-planned",
    policyStatus: "source-review-required",
    credentialBoundary: "server-only-source-dependent",
    requestProfile: "planner-dependent",
    stabilityClass: "not-implemented",
    description: "Planned road- or coverage-hint-biased probe planner for reducing empty probes.",
  }),
  Object.freeze({
    id: "custom",
    label: "Custom",
    family: "custom-expert",
    implementationStatus: "implemented",
    accessModel: "server-configured",
    credentialRequirement: "depends-on-options",
    sourceClass: "configuration-dependent",
    policyStatus: "configuration-review-required",
    credentialBoundary: "server-only-source-dependent",
    requestProfile: "configuration-dependent",
    stabilityClass: "configuration-dependent",
    description: "Expert strategy slot that records explicit searchType/searchMode overrides.",
  }),
]);

export const areaStrategyIds = Object.freeze(areaStrategyDefinitions.map((strategy) => strategy.id));
export const implementedAreaStrategyIds = Object.freeze(
  areaStrategyDefinitions
    .filter((strategy) => strategy.implementationStatus === "implemented")
    .map((strategy) => strategy.id),
);

export function findAreaStrategyDefinition(strategyId) {
  return areaStrategyDefinitions.find((strategy) => strategy.id === strategyId) ?? null;
}

export function createEmptyParityReport(fields = {}) {
  return {
    schemaVersion: AREA_STRATEGY_REPORT_SCHEMA_VERSION,
    reportType: AREA_STRATEGY_REPORT_TYPE,
    strategyContractVersion: AREA_STRATEGY_CONTRACT_VERSION,
    createdAtMillis: Date.now(),
    gitCommit: gitCommit(),
    appVersion: packageJson.version,
    environment: benchmarkEnvironment(),
    area: null,
    service: null,
    strategies: [],
    comparisons: [],
    summary: {
      fastestStrategyId: null,
      densestStrategyId: null,
      recommendedNextAction: "",
    },
    ...fields,
  };
}

export function validateAreaStrategyParityReport(report) {
  assert(report && typeof report === "object", "Area strategy parity report must be an object");
  assert(report.schemaVersion === AREA_STRATEGY_REPORT_SCHEMA_VERSION, "Area strategy parity report schemaVersion must be 1");
  assert(report.reportType === AREA_STRATEGY_REPORT_TYPE, `Area strategy parity report type must be ${AREA_STRATEGY_REPORT_TYPE}`);
  assert(report.strategyContractVersion === AREA_STRATEGY_CONTRACT_VERSION, `Area strategy contract version must be ${AREA_STRATEGY_CONTRACT_VERSION}`);
  assert(Number.isFinite(report.createdAtMillis) && report.createdAtMillis > 0, "Area strategy report must include createdAtMillis");
  assert(typeof report.gitCommit === "string" && report.gitCommit.length > 0, "Area strategy report must include gitCommit");
  assert(typeof report.appVersion === "string" && report.appVersion.length > 0, "Area strategy report must include appVersion");
  assert(report.environment && typeof report.environment === "object", "Area strategy report must include environment");
  validateArea(report.area);
  validateService(report.service);
  assert(Array.isArray(report.strategies) && report.strategies.length > 0, "Area strategy report must include strategies");
  const seen = new Set();
  for (const strategyCase of report.strategies) {
    validateStrategyCase(strategyCase);
    assert(!seen.has(strategyCase.strategyId), `Duplicate strategy case: ${strategyCase.strategyId}`);
    seen.add(strategyCase.strategyId);
  }
  assert(Array.isArray(report.comparisons), "Area strategy report comparisons must be an array");
  for (const comparison of report.comparisons) {
    validateComparison(comparison, seen);
  }
  assert(report.summary && typeof report.summary === "object", "Area strategy report must include summary");
  for (const key of ["fastestStrategyId", "densestStrategyId"]) {
    const value = report.summary[key];
    assert(value === null || seen.has(value), `summary.${key} must reference a reported strategy or null`);
  }
  assert(typeof report.summary.recommendedNextAction === "string", "summary.recommendedNextAction must be a string");
}

function validateArea(area) {
  assert(area && typeof area === "object", "Area strategy report must include area");
  assert(typeof area.id === "string" && area.id.length > 0, "area.id is required");
  assert(typeof area.label === "string" && area.label.length > 0, "area.label is required");
  assert(Array.isArray(area.boundsCoordinates) && area.boundsCoordinates.length >= 3, "area.boundsCoordinates must include at least three points");
  for (const point of area.boundsCoordinates) {
    assert(Number.isFinite(point.lat), "area bounds point lat must be finite");
    assert(Number.isFinite(point.lng), "area bounds point lng must be finite");
  }
  assert(Number.isFinite(area.areaKm2) && area.areaKm2 >= 0, "area.areaKm2 must be non-negative");
  assert(Number.isFinite(area.crawlingDistanceMeters) && area.crawlingDistanceMeters > 0, "area.crawlingDistanceMeters must be positive");
}

function validateService(service) {
  assert(service && typeof service === "object", "Area strategy report must include service");
  assert(typeof service.version === "string" && service.version.length > 0, "service.version is required");
  assert(typeof service.buildId === "string" && service.buildId.length > 0, "service.buildId is required");
  assert(typeof service.strategyVersion === "string" && service.strategyVersion.length > 0, "service.strategyVersion is required");
}

function validateStrategyCase(strategyCase) {
  assert(strategyCase && typeof strategyCase === "object", "Strategy case must be an object");
  const definition = findAreaStrategyDefinition(strategyCase.strategyId);
  assert(definition, `Unknown area strategy id: ${strategyCase.strategyId}`);
  assert(["completed", "failed", "skipped"].includes(strategyCase.state), `${strategyCase.strategyId} has invalid state`);
  assert(Number.isFinite(strategyCase.durationMillis) && strategyCase.durationMillis >= 0, `${strategyCase.strategyId} durationMillis must be non-negative`);
  assert(strategyCase.probes && typeof strategyCase.probes === "object", `${strategyCase.strategyId} probes are required`);
  for (const key of ["planned", "dispatched", "checked", "skipped", "failed"]) {
    assert(nonNegativeInteger(strategyCase.probes[key]), `${strategyCase.strategyId} probes.${key} must be a non-negative integer`);
  }
  assert(strategyCase.panoids && typeof strategyCase.panoids === "object", `${strategyCase.strategyId} panoid metrics are required`);
  for (const key of ["unique", "duplicateObservations", "successResults"]) {
    assert(nonNegativeInteger(strategyCase.panoids[key]), `${strategyCase.strategyId} panoids.${key} must be a non-negative integer`);
  }
  assert(Number.isFinite(strategyCase.panoids.duplicateRatio) && strategyCase.panoids.duplicateRatio >= 0, `${strategyCase.strategyId} duplicateRatio must be non-negative`);
  assert(strategyCase.errorsByCategory && typeof strategyCase.errorsByCategory === "object", `${strategyCase.strategyId} errorsByCategory is required`);
  for (const [key, value] of Object.entries(strategyCase.errorsByCategory)) {
    assert(typeof key === "string" && key.length > 0, `${strategyCase.strategyId} error category must be named`);
    assert(nonNegativeInteger(value), `${strategyCase.strategyId} error category ${key} must be a non-negative integer`);
  }
  assert(strategyCase.throughput && typeof strategyCase.throughput === "object", `${strategyCase.strategyId} throughput is required`);
  for (const key of ["requestsPerSecond", "panoidsPerSecond"]) {
    assert(Number.isFinite(strategyCase.throughput[key]) && strategyCase.throughput[key] >= 0, `${strategyCase.strategyId} throughput.${key} must be non-negative`);
  }
  assert(strategyCase.spatialCoverage && typeof strategyCase.spatialCoverage === "object", `${strategyCase.strategyId} spatialCoverage is required`);
  assert(nonNegativeInteger(strategyCase.spatialCoverage.cellsTotal), `${strategyCase.strategyId} spatialCoverage.cellsTotal must be a non-negative integer`);
  assert(nonNegativeInteger(strategyCase.spatialCoverage.cellsWithPanoids), `${strategyCase.strategyId} spatialCoverage.cellsWithPanoids must be a non-negative integer`);
  assert(Number.isFinite(strategyCase.spatialCoverage.coverageRatio) && strategyCase.spatialCoverage.coverageRatio >= 0, `${strategyCase.strategyId} coverageRatio must be non-negative`);
  assert(strategyCase.dateDistribution && typeof strategyCase.dateDistribution === "object", `${strategyCase.strategyId} dateDistribution is required`);
}

function validateComparison(comparison, knownStrategyIds) {
  assert(comparison && typeof comparison === "object", "Comparison must be an object");
  assert(knownStrategyIds.has(comparison.baselineStrategyId), "comparison baselineStrategyId must reference a reported strategy");
  assert(knownStrategyIds.has(comparison.candidateStrategyId), "comparison candidateStrategyId must reference a reported strategy");
  for (const key of ["uniquePanoidDelta", "checkedProbeDelta", "durationDeltaMillis", "requestsPerSecondDelta"]) {
    assert(Number.isFinite(comparison[key]), `comparison.${key} must be finite`);
  }
  assert(typeof comparison.interpretation === "string", "comparison.interpretation must be a string");
}

function nonNegativeInteger(value) {
  return Number.isInteger(value) && value >= 0;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
