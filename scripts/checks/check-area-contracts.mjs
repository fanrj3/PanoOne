// Consolidated verification check: check-area-contracts.
// Merged from: check-area-strategy-contract.mjs, check-area-strategy-policy.mjs, check-area-tiling.mjs, check-area-tile-checkpoints.mjs, check-area-tile-resume.mjs, check-area-tile-retry.mjs, check-area-tile-merge.mjs, check-area-job-snapshot.mjs, check-area-retry-export.mjs, check-area-baselines.mjs.
// Each contract keeps its original assertions; the shared runner stops at the
// first failing contract and names the module it came from.
import fs, { readFileSync } from "node:fs";
import path from "node:path";
import { AREA_STRATEGY_CONTRACT_VERSION, AREA_STRATEGY_REPORT_SCHEMA_VERSION, AREA_STRATEGY_REPORT_TYPE, AREA_STRATEGY_POLICY_VERSION, areaStrategyDefinitions, areaStrategyIds, areaStrategyPolicySources, createEmptyParityReport, implementedAreaStrategyIds, validateAreaStrategyParityReport, findAreaStrategyDefinition } from "../benchmarks/area-strategy-contract.mjs";
import { repoRoot } from "../benchmarks/benchmark-report.mjs";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { AREA_POLYGON_TILING_GENERATOR_VERSION, AREA_POLYGON_TILING_SCHEMA_VERSION, planDeterministicPolygonTiles } from "../../service-runtime/area-polygon-tiler.js";
import { AREA_TILE_CHECKPOINT_SCHEMA_VERSION, AREA_TILE_CHECKPOINT_STORE_VERSION, AREA_TILE_PARTIAL_RESULT_VERSION, AREA_TILE_STATE_VERSION, createAreaTileCheckpointStore, AREA_TILE_RESUME_SCHEMA_VERSION, AREA_TILE_RESUME_VERSION, AREA_TILE_RETRY_SCHEMA_VERSION, AREA_TILE_RETRY_VERSION } from "../../service-runtime/area-tile-checkpoint-store.js";
import { AREA_GAP_CLASSIFICATION_SCHEMA_VERSION, AREA_GAP_CLASSIFIER_VERSION } from "../../plugins/panoone.gsv/collector/gap-classifier.mjs";
import { AREA_COVERAGE_QA_SCHEMA_VERSION } from "../../plugins/panoone.gsv/collector/coverage-qa.mjs";
import { AREA_TILE_MERGE_MANIFEST_VERSION, AREA_TILE_MERGE_VERSION } from "../../service-runtime/area-tile-result-merger.js";
import ts from "typescript";
import { readDesktopRustSource } from "./lib/desktop-rust-source.mjs";
import { AREA_BASELINE_SPEC_VERSION, areaBaselineIds, areaBaselineSpecs, calculatePolygonAreaKm2, findAreaBaselineSpec, validateAreaBaselineSpec } from "../benchmarks/area-baseline-areas.mjs";

const CONSOLIDATED_CHECKS = [];

async function check_area_strategy_contract() {
  // check-area-strategy-contract.mjs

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

const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
assert(packageJson.scripts?.["test:area-contracts"] === "node scripts/checks/check-area-contracts.mjs", "package.json must expose test:area-contracts");
assert(packageJson.scripts?.test?.includes("npm run test:area-contracts"), "npm test must include test:area-contracts");

assert(AREA_STRATEGY_CONTRACT_VERSION === "p6.1", "Strategy contract version must stay p6.1 for the first P6.1 contract");
assert(AREA_STRATEGY_REPORT_SCHEMA_VERSION === 1, "Area strategy report schema version must be 1");
assert(AREA_STRATEGY_REPORT_TYPE === "area-strategy-parity", "Area strategy report type must be stable");
assert(AREA_STRATEGY_POLICY_VERSION === "p6.1-2026-07-10", "Area strategy policy version must be stable");
assert(areaStrategyPolicySources.length > 0, "Area strategy contract must include reviewed policy sources");
assert(areaStrategyDefinitions.length >= 7, "P6 strategy contract must define implemented and planned strategy IDs");
assert(new Set(areaStrategyIds).size === areaStrategyIds.length, "Area strategy IDs must be unique");

for (const expected of [
  "fast-geophoto",
  "dense-rpc-grid",
  "official-metadata",
  "hybrid",
  "progressive-frontier",
  "road-biased-probe",
  "custom",
]) {
  assert(areaStrategyIds.includes(expected), `Area strategy contract must include ${expected}`);
}

for (const expected of ["fast-geophoto", "dense-rpc-grid", "official-metadata", "hybrid", "custom"]) {
  assert(implementedAreaStrategyIds.includes(expected), `Implemented strategy list must include ${expected}`);
}

for (const strategy of areaStrategyDefinitions) {
  assert(strategy.id && strategy.label && strategy.family, `${strategy.id} must include id, label, and family`);
  assert(["implemented", "planned"].includes(strategy.implementationStatus), `${strategy.id} has invalid implementationStatus`);
  assert(strategy.accessModel && strategy.credentialRequirement, `${strategy.id} must document access model and credential requirement`);
  assert(strategy.sourceClass && strategy.policyStatus, `${strategy.id} must document source and policy status`);
  assert(strategy.credentialBoundary && strategy.requestProfile && strategy.stabilityClass, `${strategy.id} must document operational policy fields`);
  assert(strategy.description.length > 20, `${strategy.id} must include a useful description`);
}

// Strategy ids are declared once in the GSV collector's strategy module (panoone.gsv);
// the HTTP layer only resolves them, so assert against the owning module.
const serviceContractSource = fs.readFileSync(path.join(repoRoot, "plugins", "panoone.gsv", "collector", "geo.mjs"), "utf8");
for (const implemented of implementedAreaStrategyIds) {
  assert(serviceContractSource.includes(`"${implemented}"`), `service-runtime strategy contract must include ${implemented}`);
}

const docs = fs.readFileSync(path.join(repoRoot, "docs", "area", "area-strategy-report-schema.md"), "utf8");
for (const phrase of [
  "Strategy contract version: `p6.1`",
  "Report schema version: `1`",
  "Report type: `area-strategy-parity`",
  "npm run test:area-contracts",
  "requires-review",
  "server-side-only",
]) {
  assert(docs.includes(phrase), `area strategy schema doc must mention ${phrase}`);
}
for (const strategyId of areaStrategyIds) {
  assert(docs.includes(`\`${strategyId}\``), `area strategy schema doc must mention ${strategyId}`);
}

const report = createEmptyParityReport({
  createdAtMillis: 1,
  gitCommit: "schema-smoke",
  appVersion: packageJson.version,
  area: {
    id: "melbourne-smoke",
    label: "Melbourne smoke area",
    boundsCoordinates: [
      { lat: -37.8136, lng: 145.0406 },
      { lat: -37.8136, lng: 145 },
      { lat: -37.84, lng: 145 },
      { lat: -37.84, lng: 145.0406 },
    ],
    areaKm2: 10.49,
    crawlingDistanceMeters: 463,
  },
  service: {
    version: "0.1.0",
    buildId: "schema-smoke",
    strategyVersion: "p2.2",
  },
  strategies: [
    {
      strategyId: "fast-geophoto",
      state: "completed",
      durationMillis: 1000,
      probes: {
        planned: 10,
        dispatched: 10,
        checked: 10,
        skipped: 0,
        failed: 0,
      },
      panoids: {
        unique: 8,
        successResults: 8,
        duplicateObservations: 2,
        duplicateRatio: 0.2,
      },
      errorsByCategory: {},
      throughput: {
        requestsPerSecond: 10,
        panoidsPerSecond: 8,
      },
      spatialCoverage: {
        cellsTotal: 4,
        cellsWithPanoids: 3,
        coverageRatio: 0.75,
      },
      dateDistribution: {
        "2023": 8,
      },
    },
  ],
  comparisons: [],
  summary: {
    fastestStrategyId: "fast-geophoto",
    densestStrategyId: "fast-geophoto",
    recommendedNextAction: "Schema smoke only.",
  },
});
validateAreaStrategyParityReport(report);

assertThrows(() => validateAreaStrategyParityReport({ ...report, reportType: "other" }), "Invalid report type must be rejected");
assertThrows(
  () => validateAreaStrategyParityReport({
    ...report,
    strategies: [{ ...report.strategies[0], strategyId: "unknown-strategy" }],
  }),
  "Unknown strategy IDs must be rejected",
);
assertThrows(
  () => validateAreaStrategyParityReport({
    ...report,
    strategies: [report.strategies[0], report.strategies[0]],
  }),
  "Duplicate strategy cases must be rejected",
);

console.log(`area strategy contract ok: ${areaStrategyIds.join(", ")}`);
}
CONSOLIDATED_CHECKS.push("check-area-strategy-contract.mjs", check_area_strategy_contract);

async function check_area_strategy_policy() {
  // check-area-strategy-policy.mjs

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
assert(packageJson.scripts?.["test:area-contracts"] === "node scripts/checks/check-area-contracts.mjs", "package.json must expose test:area-contracts");
assert(packageJson.scripts?.test?.includes("npm run test:area-contracts"), "npm test must include test:area-contracts");
assert(AREA_STRATEGY_POLICY_VERSION === "p6.1-2026-07-10", "Area strategy policy version must match the reviewed snapshot");

const allowedSourceClasses = new Set([
  "undocumented-google-interface",
  "documented-google-api",
  "source-neutral-planned",
  "configuration-dependent",
]);
const allowedPolicyStatuses = new Set([
  "production-review-required",
  "terms-billing-gated",
  "source-review-required",
  "configuration-review-required",
]);
const allowedCredentialBoundaries = new Set([
  "server-only-optional-secret-fallback",
  "server-secret-required",
  "server-only-source-dependent",
]);
const allowedRequestProfiles = new Set([
  "single-path-per-probe",
  "single-official-request-per-probe",
  "dual-race-up-to-two-per-probe",
  "planner-dependent",
  "configuration-dependent",
]);
const allowedStabilityClasses = new Set([
  "undocumented-unstable",
  "documented-supported",
  "not-implemented",
  "configuration-dependent",
]);

for (const strategy of areaStrategyDefinitions) {
  assert(allowedSourceClasses.has(strategy.sourceClass), `${strategy.id} must have a recognized sourceClass`);
  assert(allowedPolicyStatuses.has(strategy.policyStatus), `${strategy.id} must have a recognized policyStatus`);
  assert(allowedCredentialBoundaries.has(strategy.credentialBoundary), `${strategy.id} must have a recognized credentialBoundary`);
  assert(allowedRequestProfiles.has(strategy.requestProfile), `${strategy.id} must have a recognized requestProfile`);
  assert(allowedStabilityClasses.has(strategy.stabilityClass), `${strategy.id} must have a recognized stabilityClass`);
}

for (const strategyId of ["fast-geophoto", "dense-rpc-grid", "hybrid"]) {
  const strategy = findAreaStrategyDefinition(strategyId);
  assert(strategy.sourceClass === "undocumented-google-interface", `${strategyId} must identify its undocumented source`);
  assert(strategy.policyStatus === "production-review-required", `${strategyId} must remain review-gated for production`);
  assert(strategy.stabilityClass === "undocumented-unstable", `${strategyId} must not claim documented stability`);
}
assert(findAreaStrategyDefinition("hybrid").requestProfile === "dual-race-up-to-two-per-probe", "Hybrid must record request amplification");

const official = findAreaStrategyDefinition("official-metadata");
assert(official.sourceClass === "documented-google-api", "Official Metadata must identify the documented API source");
assert(official.policyStatus === "terms-billing-gated", "Official Metadata must remain terms and billing gated");
assert(official.credentialBoundary === "server-secret-required", "Official Metadata credentials must stay server-side");
assert(official.stabilityClass === "documented-supported", "Official Metadata may identify documented support");

for (const strategyId of ["progressive-frontier", "road-biased-probe"]) {
  const strategy = findAreaStrategyDefinition(strategyId);
  assert(strategy.sourceClass === "source-neutral-planned", `${strategyId} must remain source-neutral while planned`);
  assert(strategy.policyStatus === "source-review-required", `${strategyId} must require source review`);
  assert(strategy.stabilityClass === "not-implemented", `${strategyId} must not claim implementation stability`);
}
assert(findAreaStrategyDefinition("custom").policyStatus === "configuration-review-required", "Custom must not bypass policy review");

assert(areaStrategyPolicySources.length === 5, "Policy contract must cite the five reviewed official sources");
assert(new Set(areaStrategyPolicySources.map((source) => source.id)).size === areaStrategyPolicySources.length, "Policy source IDs must be unique");
for (const source of areaStrategyPolicySources) {
  const url = new URL(source.url);
  assert(url.protocol === "https:", `${source.id} must use HTTPS`);
  assert(["cloud.google.com", "developers.google.com"].includes(url.hostname), `${source.id} must be an official Google source`);
  assert(source.title.length > 10, `${source.id} must include a useful title`);
}

const docs = fs.readFileSync(path.join(repoRoot, "docs", "area", "area-strategy-policy.md"), "utf8");
for (const phrase of [
  "Policy version: `p6.1-2026-07-10`",
  "not legal advice",
  "A working keyless response is not evidence of permission",
  "PanoIDs may be retained",
  "bulk downloading Street View images",
  "server-secret-required",
  "production-review-required",
  "terms-billing-gated",
  "source-review-required",
  "configuration-review-required",
  "EEA",
  "2026-07-10",
]) {
  assert(docs.includes(phrase), `Area strategy policy docs must mention ${phrase}`);
}
for (const strategy of areaStrategyDefinitions) {
  assert(docs.includes(`\`${strategy.id}\``), `Area strategy policy docs must mention ${strategy.id}`);
  for (const field of ["sourceClass", "policyStatus", "credentialBoundary", "requestProfile", "stabilityClass"]) {
    assert(docs.includes(`\`${strategy[field]}\``), `Area strategy policy docs must mention ${strategy.id} ${field}`);
  }
}
for (const source of areaStrategyPolicySources) {
  assert(docs.includes(`](${source.url})`), `Area strategy policy docs must link ${source.id}`);
}

// The three Google endpoints that back the Area strategies live in the
// Street View transport module.
const streetViewSource = fs.readFileSync(path.join(repoRoot, "plugins", "panoone.gsv", "collector", "streetview.mjs"), "utf8");
assert(streetViewSource.includes("https://www.google.com/maps/photometa/ac/v1"), "Policy classification must cover the photometa coverage implementation");
assert(streetViewSource.includes("MapsJsInternalService/SingleImageSearch"), "Policy classification must cover the internal RPC implementation");
assert(streetViewSource.includes("/maps/api/streetview/metadata"), "Policy classification must cover the official metadata implementation");

console.log(`area strategy policy ok: ${areaStrategyDefinitions.length} strategies, ${areaStrategyPolicySources.length} official sources`);
}
CONSOLIDATED_CHECKS.push("check-area-strategy-policy.mjs", check_area_strategy_policy);

async function check_area_tiling() {
  // check-area-tiling.mjs


const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (...parts) => fs.readFileSync(path.join(repoRoot, ...parts), "utf8");

const packageJson = JSON.parse(read("package.json"));
assert.equal(packageJson.scripts["test:area-contracts"], "node scripts/checks/check-area-contracts.mjs");
assert.match(packageJson.scripts.test, /test:area-contracts/);

const servicePackage = JSON.parse(read("service-runtime", "package.json"));
assert.equal(servicePackage.scripts["test:tiling"], "node --test area-polygon-tiler.test.js");

const polygon = [
  { lat: -37.8136, lng: 145.0406 },
  { lat: -37.8136, lng: 145 },
  { lat: -37.84, lng: 145 },
  { lat: -37.84, lng: 145.0406 },
];
const first = planDeterministicPolygonTiles({ boundsCoordinates: polygon, targetTileSizeMeters: 1_500 });
const equivalent = planDeterministicPolygonTiles({
  boundsCoordinates: [polygon[2], polygon[1], polygon[0], polygon[3], polygon[2]],
  targetTileSizeMeters: "1500",
  maxGridCells: 100,
});
assert.deepEqual(equivalent, first);
assert.equal(first.schemaVersion, AREA_POLYGON_TILING_SCHEMA_VERSION);
assert.equal(first.generatorVersion, AREA_POLYGON_TILING_GENERATOR_VERSION);
assert.equal(first.planId, "tiles-dd9ba5e750df9be1");
assert.equal(first.tiles.length, 6);
assert.equal(new Set(first.tiles.map((tile) => tile.tileId)).size, first.tiles.length);
assert.ok(Math.abs(first.summary.polygonAreaKm2 - first.summary.tiledIntersectionAreaKm2) <= 0.000001);
assert.equal(JSON.stringify(first).includes("generatedAt"), false, "Deterministic plans must not contain timestamps");

const moduleSource = read("sdk", "node", "src", "geo", "tiling.mjs");
for (const marker of [
  "p6.4-deterministic-grid-v1",
  "canonicalizePolygon",
  "tilePlanIdentity",
  "clipPolygonToRectangle",
  "AREA_TILE_GRID_TOO_LARGE",
  "AREA_TILE_POLYGON_TOO_COMPLEX",
  "AREA_TILE_GEOMETRY_INCONSISTENT",
  "return deepFreeze(result)",
]) {
  assert.ok(moduleSource.includes(marker), `Area tiler must include ${marker}`);
}

const routerSource = read("service-runtime", "http", "router.js");
assert.ok(routerSource.includes("/v1/area/tiles/plan"), "Server must expose the deterministic tile planner");
const versionSource = read("service-runtime", "http", "version.js");
assert.ok(versionSource.includes("area-deterministic-tiling"), "Version metadata must advertise deterministic tiling");
assert.ok(routerSource.includes("planDeterministicPolygonTiles"), "Server endpoint must call the authoritative tiler");

const dockerfile = read("service-runtime", "Dockerfile");
assert.ok(dockerfile.includes("area-polygon-tiler.js"), "Docker image must include the tiler module");

const docs = read("docs", "area", "area-polygon-tiling.md");
for (const marker of [
  "p6.4-deterministic-grid-v1",
  "POST /v1/area/tiles/plan",
  "byte-identical plans",
  "positive area",
  "AREA_TILE_ANTIMERIDIAN_UNSUPPORTED",
  "does not schedule collection",
]) {
  assert.ok(docs.includes(marker), `Area tiling documentation must include ${marker}`);
}

const plan = read("docs", "plans", "p6-research-grade-area-collection-plan.md");
assert.match(plan, /- \[x\] Add deterministic polygon tiling\./);

console.log(`deterministic area tiling contract ok: ${first.planId}, ${first.tiles.length} tiles`);
}
CONSOLIDATED_CHECKS.push("check-area-tiling.mjs", check_area_tiling);

async function check_area_tile_checkpoints() {
  // check-area-tile-checkpoints.mjs


const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (...parts) => fs.readFileSync(path.join(repoRoot, ...parts), "utf8");

const packageJson = JSON.parse(read("package.json"));
assert.equal(packageJson.scripts["test:area-contracts"], "node scripts/checks/check-area-contracts.mjs");
assert.match(packageJson.scripts.test, /test:area-contracts/);

const servicePackage = JSON.parse(read("service-runtime", "package.json"));
assert.equal(servicePackage.scripts["test:tile-checkpoints"], "node --test area-tile-checkpoint-store.test.js");

fs.mkdirSync(path.join(repoRoot, ".integration"), { recursive: true });
const root = fs.mkdtempSync(path.join(repoRoot, ".integration", "area-tile-"));
try {
  let timestamp = 1_800_000_000_000;
  const plan = planDeterministicPolygonTiles({
    boundsCoordinates: [
      { lat: -37.8136, lng: 145.0406 },
      { lat: -37.8136, lng: 145 },
      { lat: -37.84, lng: 145 },
      { lat: -37.84, lng: 145.0406 },
    ],
    targetTileSizeMeters: 1_500,
  });
  const store = createAreaTileCheckpointStore({ rootDir: root, now: () => timestamp++ });
  const settings = {
    strategy: "dense-rpc-grid",
    crawlingDistanceMeters: 463,
    options: { outdoorOnly: true, searchType: "SVV_TILE_RPC_PHOTO" },
    filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 0 },
  };
  store.createCheckpoint({ jobId: "contract-job", plan, collectionSettings: settings });
  store.markTileRunning("contract-job", plan.tiles[0].tileId, { plannedProbeCount: 1 });
  const completed = store.persistTileResult("contract-job", plan.tiles[0].tileId, {
    state: "completed",
    result: {
      successResults: [{ panoId: "contract-pano", location: { lat: -37.82, lng: 145.01 } }],
      errorResults: [],
      checkedLocations: 1,
      uniquePanoIds: ["contract-pano"],
      coverageQa: { probeSummary: { plannedProbes: 1, checkedProbes: 1 } },
    },
  });
  store.markTileRunning("contract-job", plan.tiles[1].tileId, { plannedProbeCount: 2 });
  const cancelled = store.cancelCheckpoint("contract-job");
  const reloaded = createAreaTileCheckpointStore({ rootDir: root, now: () => timestamp++ })
    .loadCheckpoint("contract-job");

  assert.equal(completed.tiles[0].outputs.length, 1);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.tiles[0].state, "completed");
  assert.equal(cancelled.tiles[1].state, "cancelled");
  assert.deepEqual(reloaded, cancelled);
  assert.equal(reloaded.schemaVersion, AREA_TILE_CHECKPOINT_SCHEMA_VERSION);
  assert.equal(reloaded.storeVersion, AREA_TILE_CHECKPOINT_STORE_VERSION);
  assert.equal(reloaded.tiles[0].outputs[0].relativePath.startsWith("tiles/"), true);
  assert.equal(JSON.stringify(reloaded).includes(root), false);
  assert.equal(store.verifyCheckpoint("contract-job").valid, true);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

const source = read("service-runtime", "area-tile-checkpoint-store.js");
for (const marker of [
  AREA_TILE_CHECKPOINT_STORE_VERSION,
  AREA_TILE_STATE_VERSION,
  AREA_TILE_PARTIAL_RESULT_VERSION,
  "atomicWriteBytes",
  "linkSync",
  "writeTileCheckpoint",
  "recoverOrphans",
  "AREA_TILE_PARTIAL_HASH_MISMATCH",
  "AREA_TILE_PARTIAL_SECRET_REJECTED",
  "job-cancelled-before-partial-output",
]) {
  assert.ok(source.includes(marker), `Tile checkpoint store must include ${marker}`);
}

const tests = read("service-runtime", "area-tile-checkpoint-store.test.js");
for (const marker of [
  "cancels unfinished work without modifying completed tile outputs",
  "recovers a partial result written before a stale checkpoint",
  "finishes a durable cancellation intent",
  "missing and corrupted referenced partial outputs",
  "unsupported partial fields even with matching hashes",
  "configured partial result byte ceiling",
]) {
  assert.ok(tests.includes(marker), `Tile checkpoint tests must cover ${marker}`);
}

const server = read("service-runtime", "server-runtime.js");
assert.ok(server.includes("AREA_TILE_CHECKPOINT_DIR"), "Server must configure the checkpoint root without exposing it");
const versionSource = read("service-runtime", "http", "version.js");
assert.ok(versionSource.includes("area-tile-checkpoints"), "Server must advertise configured checkpoint persistence");
assert.ok(versionSource.includes("server-owned-files"), "Version metadata must describe server-owned persistence");

const dockerfile = read("service-runtime", "Dockerfile");
assert.ok(dockerfile.includes("area-tile-checkpoint-store.js"), "Docker image must include the checkpoint store");
const compose = read("service-runtime", "docker-compose.yml");
for (const marker of [
  "AREA_TILE_CHECKPOINT_DIR: /data/area-tile-jobs",
  "AREA_TILE_PARTIAL_RESULT_MAX_BYTES: \"268435456\"",
  "panoon-area-data:/data",
]) {
  assert.ok(compose.includes(marker), `Docker Compose must include ${marker}`);
}

const containerSmoke = read("scripts", "smoke", "smoke-area-tile-checkpoint-container.mjs");
for (const marker of [
  "mode === \"create\"",
  "mode === \"verify\"",
  "container-persistence-smoke",
  "store.cancelCheckpoint",
  "store.verifyCheckpoint",
]) {
  assert.ok(containerSmoke.includes(marker), `Container persistence smoke must include ${marker}`);
}

const docs = read("docs", "area", "area-tile-checkpoint-schema.md");
for (const marker of [
  AREA_TILE_CHECKPOINT_STORE_VERSION,
  AREA_TILE_STATE_VERSION,
  AREA_TILE_PARTIAL_RESULT_VERSION,
  "immutable partial result",
  "parent cancellation intent",
  "SHA-256",
  "never serialized",
  "area-tile-resume-schema.md",
]) {
  assert.ok(docs.includes(marker), `Tile checkpoint documentation must include ${marker}`);
}

const p6Plan = read("docs", "plans", "p6-research-grade-area-collection-plan.md");
assert.match(p6Plan, /- \[x\] Persist tile-level checkpoints and partial outputs\./);

console.log("area tile checkpoint contract ok: durable completion, cancellation, and verified partial output");
}
CONSOLIDATED_CHECKS.push("check-area-tile-checkpoints.mjs", check_area_tile_checkpoints);

async function check_area_tile_resume() {
  // check-area-tile-resume.mjs


const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (...parts) => fs.readFileSync(path.join(repoRoot, ...parts), "utf8");

const packageJson = JSON.parse(read("package.json"));
assert.equal(packageJson.scripts["test:area-contracts"], "node scripts/checks/check-area-contracts.mjs");
assert.match(packageJson.scripts.test, /test:area-contracts/);

const servicePackage = JSON.parse(read("service-runtime", "package.json"));
assert.equal(servicePackage.scripts["test:tile-resume"], "node --test area-tile-resume.test.js");

fs.mkdirSync(path.join(repoRoot, ".integration"), { recursive: true });
const root = fs.mkdtempSync(path.join(repoRoot, ".integration", "area-tile-resume-"));
try {
  let timestamp = 2_200_000_000_000;
  const now = () => timestamp++;
  const plan = planDeterministicPolygonTiles({
    boundsCoordinates: [
      { lat: -37.8136, lng: 145.0406 },
      { lat: -37.8136, lng: 145 },
      { lat: -37.84, lng: 145 },
      { lat: -37.84, lng: 145.0406 },
    ],
    targetTileSizeMeters: 1_500,
  });
  const store = createAreaTileCheckpointStore({ rootDir: root, now });
  const settings = {
    strategy: "hybrid",
    crawlingDistanceMeters: 463,
    options: { outdoorOnly: true, searchType: "RPC_PHOTO" },
    filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 0 },
  };
  store.createCheckpoint({ jobId: "resume-contract-job", plan, collectionSettings: settings });
  store.markTileRunning("resume-contract-job", plan.tiles[0].tileId, { plannedProbeCount: 1 });
  const completed = store.persistTileResult("resume-contract-job", plan.tiles[0].tileId, {
    state: "completed",
    result: tileResult(1, 1, ["preserved-pano"]),
  });
  store.markTileRunning("resume-contract-job", plan.tiles[1].tileId, { plannedProbeCount: 2 });
  store.persistTileResult("resume-contract-job", plan.tiles[1].tileId, {
    state: "needs-retry",
    result: tileResult(2, 1, ["partial-pano"]),
  });
  store.cancelCheckpoint("resume-contract-job");
  const merge = store.mergeTileResults("resume-contract-job");
  const result = store.resumeUnfinishedTiles("resume-contract-job");

  assert.equal(result.schemaVersion, AREA_TILE_RESUME_SCHEMA_VERSION);
  assert.equal(result.resumeVersion, AREA_TILE_RESUME_VERSION);
  assert.equal(result.checkpoint.state, "running");
  assert.deepEqual(result.preservedCompletedTileIds, [plan.tiles[0].tileId]);
  assert.deepEqual(result.repeatedCompletedTileIds, []);
  assert.deepEqual(result.checkpoint.tiles[0], completed.tiles[0]);
  assert.equal(result.checkpoint.tiles[1].state, "queued");
  assert.equal(result.checkpoint.tiles[1].attempts, 1);
  assert.equal(result.checkpoint.tiles[1].outputs.length, 1);
  assert.equal(result.checkpoint.tiles[1].plannedProbeCount, 0);
  assert.equal(fs.existsSync(path.join(root, "resume-contract-job", "resume.intent.json")), false);
  assert.equal(fs.existsSync(path.join(root, "resume-contract-job", "merges", "latest.json")), false);
  assert.equal(fs.existsSync(path.join(root, "resume-contract-job", merge.files.manifestJson)), true);
  assert.equal(JSON.stringify(result).includes(root), false);

  store.markTileRunning("resume-contract-job", plan.tiles[1].tileId, { plannedProbeCount: 2 });
  const retried = store.persistTileResult("resume-contract-job", plan.tiles[1].tileId, {
    state: "completed",
    result: tileResult(2, 2, ["retried-pano"]),
  });
  assert.deepEqual(retried.tiles[1].outputs.map((output) => output.attempt), [1, 2]);
  assert.equal(createAreaTileCheckpointStore({ rootDir: root, now }).verifyCheckpoint("resume-contract-job").valid, true);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

const source = read("service-runtime", "area-tile-checkpoint-store.js");
for (const marker of [
  AREA_TILE_RESUME_VERSION,
  "resumeUnfinishedTiles(jobId",
  "resume.intent.json",
  "selectTilesForResume",
  "applyResumeIntent",
  "repeatCompletedTileIds",
  "merge-pointer-invalidated",
  "AREA_TILE_RESUME_INTENT_INVALID",
]) {
  assert.ok(source.includes(marker), `Tile resume implementation must include ${marker}`);
}

const tests = read("service-runtime", "area-tile-resume.test.js");
for (const marker of [
  "preserving completed work and historical attempts",
  "only when their IDs are explicitly requested",
  "cancel a resumed queue and resume it again without consuming an attempt",
  "intent-persisted",
  "tile-reset-persisted",
  "parent-committed",
  "merge-pointer-invalidated",
  "corrupted or forged resume intents",
  "retains the resume intent when target-revision sparse verification fails",
  "10,000-tile checkpoint",
]) {
  assert.ok(tests.includes(marker), `Tile resume tests must cover ${marker}`);
}

const versionSource = read("service-runtime", "http", "version.js");
assert.ok(versionSource.includes("area-tile-resume"), "Configured servers must advertise tile resume support");
assert.ok(versionSource.includes("all-unfinished-plus-explicit-completed"), "Version metadata must describe resume selection");
const dockerfile = read("service-runtime", "Dockerfile");
assert.ok(dockerfile.includes("area-tile-checkpoint-store.js"), "Docker image must include resume-capable checkpoint storage");

const containerSmoke = read("scripts", "smoke", "smoke-area-tile-resume-container.mjs");
for (const marker of [
  "mode === \"prepare\"",
  "mode === \"interrupt\"",
  "mode === \"recover\"",
  "mode === \"version\"",
  "container-simulated-resume-crash",
  "resumeUnfinishedTiles",
  "outputAttempts",
]) {
  assert.ok(containerSmoke.includes(marker), `Container resume smoke must include ${marker}`);
}

const docs = read("docs", "area", "area-tile-resume-schema.md");
for (const marker of [
  AREA_TILE_RESUME_VERSION,
  "repeatCompletedTileIds",
  "resume.intent.json",
  "latest verified output",
  "10,000-tile",
  "No absolute storage path",
]) {
  assert.ok(docs.includes(marker), `Tile resume documentation must include ${marker}`);
}

const p6Plan = read("docs", "plans", "p6-research-grade-area-collection-plan.md");
assert.match(p6Plan, /- \[x\] Add resume unfinished tiles\./);

console.log("area tile resume contract ok: durable unfinished selection, completed preservation, and append-only attempts");

function tileResult(planned, checked, ids) {
  return {
    successResults: ids.map((panoId) => ({ panoId, location: { lat: -37.82, lng: 145.01 } })),
    errorResults: [],
    checkedLocations: checked,
    uniquePanoIds: ids,
    coverageQa: { probeSummary: { plannedProbes: planned, checkedProbes: checked } },
  };
}
}
CONSOLIDATED_CHECKS.push("check-area-tile-resume.mjs", check_area_tile_resume);

async function check_area_tile_retry() {
  // check-area-tile-retry.mjs


const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (...parts) => fs.readFileSync(path.join(repoRoot, ...parts), "utf8");

const packageJson = JSON.parse(read("package.json"));
assert.equal(packageJson.scripts["test:area-contracts"], "node scripts/checks/check-area-contracts.mjs");
assert.match(packageJson.scripts.test, /test:area-contracts/);

const servicePackage = JSON.parse(read("service-runtime", "package.json"));
assert.equal(servicePackage.scripts["test:tile-retry"], "node --test area-tile-retry.test.js");

fs.mkdirSync(path.join(repoRoot, ".integration"), { recursive: true });
const root = fs.mkdtempSync(path.join(repoRoot, ".integration", "area-tile-retry-"));
try {
  let timestamp = 2_500_000_000_000;
  const now = () => timestamp++;
  const plan = planDeterministicPolygonTiles({
    boundsCoordinates: [
      { lat: -37.8136, lng: 145.0406 },
      { lat: -37.8136, lng: 145 },
      { lat: -37.84, lng: 145 },
      { lat: -37.84, lng: 145.0406 },
    ],
    targetTileSizeMeters: 1_500,
  });
  const store = createAreaTileCheckpointStore({ rootDir: root, now });
  const settings = {
    strategy: "hybrid",
    crawlingDistanceMeters: 463,
    options: { outdoorOnly: true, searchType: "RPC_PHOTO" },
    filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 0 },
  };
  const jobId = "retry-contract-job";
  store.createCheckpoint({ jobId, plan, collectionSettings: settings });
  complete(store, jobId, plan.tiles[0].tileId, "healthy", ["covered"]);
  complete(store, jobId, plan.tiles[1].tileId, "quality-gap", ["low-confidence-gap"]);
  store.markTileRunning(jobId, plan.tiles[2].tileId, { plannedProbeCount: 2 });
  store.persistTileResult(jobId, plan.tiles[2].tileId, {
    state: "needs-retry",
    result: tileResult(2, 1, ["partial"], null),
  });
  store.markTileRunning(jobId, plan.tiles[3].tileId, { plannedProbeCount: 2 });
  const cancelled = store.cancelCheckpoint(jobId);
  const healthyBefore = cancelled.tiles[0];
  const qualityOutput = cancelled.tiles[1].outputs[0];
  const historicalMerge = store.mergeTileResults(jobId);

  const result = store.retryFailedOrLowConfidenceTiles(jobId);
  assert.equal(result.schemaVersion, AREA_TILE_RETRY_SCHEMA_VERSION);
  assert.equal(result.retryVersion, AREA_TILE_RETRY_VERSION);
  assert.equal(result.checkpoint.state, "running");
  assert.deepEqual(result.checkpoint.tiles[0], healthyBefore);
  assert.deepEqual(result.repeatedCompletedTileIds, [plan.tiles[1].tileId]);
  assert.deepEqual(result.retryTiles.map((tile) => tile.tileId), [plan.tiles[1].tileId, plan.tiles[2].tileId]);
  assert.deepEqual(result.retryTiles.map((tile) => tile.reasonCodes), [
    ["qa-low-confidence-gap"],
    ["tile-state-needs-retry"],
  ]);
  assert.equal(result.checkpoint.tiles.slice(1).every((tile) => tile.state === "queued"), true);
  assert.equal(fs.existsSync(path.join(root, jobId, "retry.intent.json")), false);
  assert.equal(fs.existsSync(path.join(root, jobId, "merges", "latest.json")), false);
  assert.equal(fs.existsSync(path.join(root, jobId, historicalMerge.files.manifestJson)), true);
  assert.equal(JSON.stringify(result).includes(root), false);

  store.markTileRunning(jobId, plan.tiles[1].tileId, { plannedProbeCount: 1 });
  const appended = store.persistTileResult(jobId, plan.tiles[1].tileId, {
    state: "completed",
    result: tileResult(1, 1, ["quality-retried"], ["covered"]),
  });
  assert.equal(appended.tiles[1].attempts, 2);
  assert.deepEqual(appended.tiles[1].outputs.map((output) => output.attempt), [1, 2]);
  assert.deepEqual(appended.tiles[1].outputs[0], qualityOutput);
  assert.equal(createAreaTileCheckpointStore({ rootDir: root, now }).verifyCheckpoint(jobId).valid, true);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

const source = read("service-runtime", "area-tile-checkpoint-store.js");
for (const marker of [
  AREA_TILE_RETRY_VERSION,
  "retryFailedOrLowConfidenceTiles(jobId",
  "retry.intent.json",
  "selectTilesForRetry",
  "applyRetryIntent",
  "qa-probes-failed",
  "qa-low-confidence-gap",
  "unfinished-companion",
  "AREA_TILE_RETRY_EVIDENCE_INVALID",
]) {
  assert.ok(source.includes(marker), `Tile retry implementation must include ${marker}`);
}

const tests = read("service-runtime", "area-tile-retry.test.js");
for (const marker of [
  "classifier-authoritative completed candidates",
  "every other unfinished tile",
  "without consuming attempts",
  "intent-persisted",
  "tile-reset-persisted",
  "parent-committed",
  "merge-pointer-invalidated",
  "forged retry intents",
  "target-revision sparse history is missing",
  "10,000-tile checkpoint",
]) {
  assert.ok(tests.includes(marker), `Tile retry tests must cover ${marker}`);
}

const versionSource = read("service-runtime", "http", "version.js");
assert.ok(versionSource.includes("area-tile-retry"), "Configured servers must advertise tile retry support");
assert.ok(
  versionSource.includes("all-unfinished-plus-failed-or-low-confidence-completed"),
  "Version metadata must describe retry selection",
);

const containerSmoke = read("scripts", "smoke", "smoke-area-tile-retry-container.mjs");
for (const marker of [
  "mode === \"prepare\"",
  "mode === \"interrupt\"",
  "mode === \"recover\"",
  "mode === \"version\"",
  "container-simulated-retry-crash",
  "retryFailedOrLowConfidenceTiles",
  "retryAttempts",
]) {
  assert.ok(containerSmoke.includes(marker), `Container retry smoke must include ${marker}`);
}

const docs = read("docs", "area", "area-tile-retry-schema.md");
for (const marker of [
  AREA_TILE_RETRY_VERSION,
  "probes-failed",
  "low-confidence-gap",
  "retry.intent.json",
  "unfinished companion",
  "10,000-tile",
  "No absolute storage path",
]) {
  assert.ok(docs.includes(marker), `Tile retry documentation must include ${marker}`);
}

const p6Plan = read("docs", "plans", "p6-research-grade-area-collection-plan.md");
assert.match(p6Plan, /- \[x\] Add retry failed or low-confidence tiles\./);

console.log("area tile retry contract ok: authoritative QA selection, durable recovery, and append-only attempts");

function complete(store, jobId, tileId, panoId, categories) {
  store.markTileRunning(jobId, tileId, { plannedProbeCount: 1 });
  store.persistTileResult(jobId, tileId, {
    state: "completed",
    result: tileResult(1, 1, [panoId], categories),
  });
}

function tileResult(planned, checked, ids, categories) {
  return {
    successResults: ids.map((panoId) => ({ panoId, location: { lat: -37.82, lng: 145.01 } })),
    errorResults: [],
    checkedLocations: checked,
    uniquePanoIds: ids,
    coverageQa: categories === null
      ? { probeSummary: { plannedProbes: planned, checkedProbes: checked } }
      : qualityCoverageQa(planned, checked, categories),
  };
}

function qualityCoverageQa(planned, checked, categories) {
  const cells = categories.map((category, index) => ({
    cellId: `r0-c${index}`,
    category,
    retryRecommended: category === "probes-failed" || category === "low-confidence-gap",
  }));
  return {
    schemaVersion: AREA_COVERAGE_QA_SCHEMA_VERSION,
    probeSummary: { plannedProbes: planned, checkedProbes: checked },
    gapClassification: {
      schemaVersion: AREA_GAP_CLASSIFICATION_SCHEMA_VERSION,
      classifierVersion: AREA_GAP_CLASSIFIER_VERSION,
      summary: { retryRecommendedCells: cells.filter((cell) => cell.retryRecommended).length },
      cells,
    },
  };
}
}
CONSOLIDATED_CHECKS.push("check-area-tile-retry.mjs", check_area_tile_retry);

async function check_area_tile_merge() {
  // check-area-tile-merge.mjs


const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (...parts) => fs.readFileSync(path.join(repoRoot, ...parts), "utf8");

const packageJson = JSON.parse(read("package.json"));
assert.equal(packageJson.scripts["test:area-contracts"], "node scripts/checks/check-area-contracts.mjs");
assert.match(packageJson.scripts.test, /test:area-contracts/);

const servicePackage = JSON.parse(read("service-runtime", "package.json"));
assert.equal(servicePackage.scripts["test:tile-merge"], "node --test area-tile-result-merger.test.js");

fs.mkdirSync(path.join(repoRoot, ".integration"), { recursive: true });
const root = fs.mkdtempSync(path.join(repoRoot, ".integration", "area-tile-merge-"));
try {
  let timestamp = 1_900_000_000_000;
  const plan = planDeterministicPolygonTiles({
    boundsCoordinates: [
      { lat: -37.8136, lng: 145.0406 },
      { lat: -37.8136, lng: 145.0396 },
      { lat: -37.8146, lng: 145.0396 },
      { lat: -37.8146, lng: 145.0406 },
    ],
    targetTileSizeMeters: 2_000,
  });
  assert.equal(plan.tiles.length, 1);
  const store = createAreaTileCheckpointStore({ rootDir: root, now: () => timestamp++ });
  store.createCheckpoint({
    jobId: "merge-contract-job",
    plan,
    collectionSettings: {
      strategy: "hybrid",
      crawlingDistanceMeters: 463,
      options: { outdoorOnly: true, searchType: "RPC_PHOTO" },
      filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 0 },
    },
  });
  store.markTileRunning("merge-contract-job", plan.tiles[0].tileId, { plannedProbeCount: 1 });
  store.persistTileResult("merge-contract-job", plan.tiles[0].tileId, {
    state: "completed",
    result: {
      successResults: [{
        panoId: "merge-contract-pano",
        location: { lat: -37.82, lng: 145.01 },
        date: { year: 2024, month: 1, day: 2 },
        copyright: "Google",
        error: false,
      }],
      errorResults: [],
      checkedLocations: 1,
      uniquePanoIds: ["merge-contract-pano"],
      coverageQa: { probeSummary: { plannedProbes: 1, checkedProbes: 1 } },
    },
  });
  const merged = store.mergeTileResults("merge-contract-job");
  const freshStore = createAreaTileCheckpointStore({ rootDir: root, now: () => timestamp++ });
  const verified = freshStore.verifyMergedResults("merge-contract-job");
  const document = JSON.parse(fs.readFileSync(path.join(root, "merge-contract-job", merged.files.json), "utf8"));
  const txt = fs.readFileSync(path.join(root, "merge-contract-job", merged.files.panoidsTxt), "utf8");
  const csv = fs.readFileSync(path.join(root, "merge-contract-job", merged.files.metadataCsv), "utf8");

  assert.equal(merged.mergeVersion, AREA_TILE_MERGE_VERSION);
  assert.equal(merged.complete, true);
  assert.equal(verified.valid, true);
  assert.equal(verified.mergeId, merged.mergeId);
  assert.deepEqual(document.uniquePanoIds, ["merge-contract-pano"]);
  assert.equal(document.successResults.length, 1);
  assert.equal(txt, "merge-contract-pano\n");
  assert.match(csv, /^panoid,lat,lng,/);
  assert.match(csv, /merge-contract-pano/);
  assert.equal(JSON.stringify({ merged, verified, document }).includes(root), false);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

const source = read("service-runtime", "area-tile-result-merger.js");
for (const marker of [
  AREA_TILE_MERGE_VERSION,
  AREA_TILE_MERGE_MANIFEST_VERSION,
  "sourceTiles",
  "conflictFields",
  "observations",
  "publishAreaTileMergeBundle",
  "AREA_TILE_MERGE_INTEGRITY_FAILED",
  "timingSafeEqual",
]) {
  assert.ok(source.includes(marker), `Tile merge implementation must include ${marker}`);
}

const tests = read("service-runtime", "area-tile-result-merger.test.js");
for (const marker of [
  "deduplicates globally while preserving source tiles",
  "fills unknown best-metadata fields and preserves tile-local error provenance",
  "byte-identical output idempotently",
  "explicit partial merge",
  "control-character panoids",
  "artifact, manifest, and pointer tampering",
  "20,000-ID city-scale sample",
]) {
  assert.ok(tests.includes(marker), `Tile merge tests must cover ${marker}`);
}

const store = read("service-runtime", "area-tile-checkpoint-store.js");
assert.ok(store.includes("mergeTileResults(jobId)"), "Checkpoint store must publish merged tile output");
assert.ok(store.includes("verifyMergedResults(jobId)"), "Checkpoint store must verify the current merge");
assert.ok(store.includes("latestVerifiedPartialResults"), "Merge must use verified latest tile outputs");

const versionSource = read("service-runtime", "http", "version.js");
assert.ok(versionSource.includes("area-tile-result-merge"), "Configured servers must advertise tile merge support");
assert.ok(versionSource.includes("immutable-atomic-bundle"), "Version metadata must describe merge publication semantics");
const dockerfile = read("service-runtime", "Dockerfile");
assert.ok(dockerfile.includes("area-tile-result-merger.js"), "Docker image must include the tile merger");

const containerSmoke = read("scripts", "smoke", "smoke-area-tile-merge-container.mjs");
for (const marker of [
  "mode === \"create\"",
  "mode === \"verify\"",
  "mode === \"version\"",
  "container-merge-smoke",
  "store.mergeTileResults",
  "store.verifyMergedResults",
]) {
  assert.ok(containerSmoke.includes(marker), `Container merge smoke must include ${marker}`);
}

const docs = read("docs", "area", "area-tile-merge-schema.md");
for (const marker of [
  AREA_TILE_MERGE_VERSION,
  AREA_TILE_MERGE_MANIFEST_VERSION,
  "PanoID",
  "source tile",
  "conflicting observations",
  "latest verified output",
  "atomic",
]) {
  assert.ok(docs.includes(marker), `Tile merge documentation must include ${marker}`);
}

const p6Plan = read("docs", "plans", "p6-research-grade-area-collection-plan.md");
assert.match(p6Plan, /- \[x\] Merge tile results into global TXT\/CSV\/JSON outputs\./);

console.log("area tile merge contract ok: deterministic dedupe, conflict provenance, and atomic global outputs");
}
CONSOLIDATED_CHECKS.push("check-area-tile-merge.mjs", check_area_tile_merge);

async function check_area_job_snapshot() {
  // check-area-job-snapshot.mjs

const repoRoot = process.cwd();
const snapshotPath = path.join(repoRoot, "src", "models", "areaJobSnapshot.ts");
const areaJobPath = path.join(repoRoot, "service-runtime", "area", "job.js");
const areaRunnerPath = path.join(repoRoot, "service-runtime", "area", "runner.js");
const areaSnapshotPath = path.join(repoRoot, "service-runtime", "area", "snapshot.js");
const routerPath = path.join(repoRoot, "service-runtime", "http", "router.js");
const snapshotSource = fs.readFileSync(snapshotPath, "utf8");
const areaJobSource = fs.readFileSync(areaJobPath, "utf8");
const areaRunnerSource = fs.readFileSync(areaRunnerPath, "utf8");
const areaSnapshotSource = fs.readFileSync(areaSnapshotPath, "utf8");
const routerSource = fs.readFileSync(routerPath, "utf8");
const snapshotJavaScript = ts.transpileModule(snapshotSource, {
  compilerOptions: {
    module: ts.ModuleKind.ES2022,
    target: ts.ScriptTarget.ES2020,
  },
  fileName: snapshotPath,
}).outputText;
const snapshotModuleUrl = `data:text/javascript;base64,${Buffer.from(snapshotJavaScript).toString("base64")}`;
const { createAreaJobStore, retainUnchangedAreaJobSnapshot } = await import(snapshotModuleUrl);

function areaJob(overrides = {}) {
  return {
    jobId: "area-1",
    revision: 7,
    type: "area-metadata",
    state: "running",
    stage: "probing",
    createdAtMillis: 100,
    startedAtMillis: 110,
    updatedAtMillis: 200,
    finishedAtMillis: null,
    progress: {
      checkedLocations: 10,
      totalLocations: 20,
      uniquePanoIds: 8,
      errorCount: 1,
      requestsPerSecond: 2,
      elapsedMillis: 5_000,
      estimatedRemainingMillis: 5_000,
    },
    coverage: {
      strategy: "dense-rpc-grid",
      probeSpacingMeters: 463,
      concurrency: 8,
    },
    scheduler: {
      version: "p6.2-adaptive-v2",
      mode: "adaptive-concurrency",
      state: "steady",
      activeConcurrency: 8,
      targetConcurrency: 8,
      initialConcurrency: 4,
      minConcurrency: 4,
      maxConcurrency: 16,
      recentFailureRate: 0.1,
      recentSampleCount: 10,
      totalFailures: 1,
      backoffRemainingMillis: 0,
      plannedProbes: 20,
      dispatchedProbes: 18,
      completedProbes: 10,
      remainingProbes: 2,
      skippedProbes: 0,
      stopRequested: false,
      stopReason: null,
      updatedAtMillis: 200,
    },
    result: { outputPath: null, previewLocations: [] },
    recentErrors: ["timeout"],
    ...overrides,
  };
}

function clone(value) {
  return structuredClone(value);
}

let retentionCases = 0;
function expectRetained(current, next, message) {
  retentionCases += 1;
  assert.strictEqual(retainUnchangedAreaJobSnapshot(current, next), current, message);
}

function expectPublished(current, next, message) {
  retentionCases += 1;
  assert.strictEqual(retainUnchangedAreaJobSnapshot(current, next), next, message);
}

const current = areaJob();
const currentBefore = clone(current);
const equalClone = clone(current);
const equalCloneBefore = clone(equalClone);
expectPublished(null, equalClone, "A missing current snapshot must publish the response");
expectRetained(current, current, "The same revisioned object must retain current identity");
expectRetained(current, equalClone, "An equal revisioned transport clone must retain current identity");
expectRetained(current, areaJob({ progress: { ...current.progress, checkedLocations: 11 } }), "Revision is the server-owned equality token");
expectPublished(current, areaJob({ jobId: "area-2" }), "A different job must publish");
expectPublished(current, areaJob({ revision: 8 }), "A higher revision must publish");
expectPublished(current, areaJob({ revision: 6 }), "A revision regression must publish");
expectPublished(current, areaJob({ updatedAtMillis: 201 }), "A timestamp mismatch must publish defensively");
expectPublished(areaJob({ revision: undefined }), equalClone, "A legacy current snapshot must not enable retention");
expectPublished(current, areaJob({ revision: undefined }), "A legacy response must publish");
expectPublished(current, areaJob({ revision: -1 }), "A negative revision must publish");
expectPublished(current, areaJob({ revision: 7.5 }), "A fractional revision must publish");
expectPublished(current, areaJob({ revision: Number.MAX_SAFE_INTEGER + 1 }), "An unsafe revision must publish");
expectPublished(current, areaJob({ revision: Number.NaN }), "A NaN revision must publish");
expectPublished(current, areaJob({ revision: Number.POSITIVE_INFINITY }), "An infinite revision must publish");
assert.deepEqual(current, currentBefore, "Retention must not mutate the current snapshot");
assert.deepEqual(equalClone, equalCloneBefore, "Retention must not mutate the next snapshot");

const store = createAreaJobStore();
const stableStoreMethods = [store.getSnapshot, store.subscribe, store.update];
let storeNotifications = 0;
const unsubscribe = store.subscribe(() => {
  storeNotifications += 1;
});
const firstPublished = store.update(current);
assert.strictEqual(firstPublished, current, "The first store snapshot must publish by exact identity");
assert.strictEqual(store.getSnapshot(), current, "The store getter must expose the published snapshot");
assert.equal(storeNotifications, 1, "The first publication must notify once");
assert.strictEqual(store.update(equalClone), current, "An unchanged transport clone must retain store identity");
assert.equal(storeNotifications, 1, "An unchanged transport clone must not notify");
const changedRevision = areaJob({ revision: 8, updatedAtMillis: 201 });
assert.strictEqual(store.update(changedRevision), changedRevision, "A changed revision must publish through the store");
assert.equal(storeNotifications, 2, "A changed revision must notify once");
const terminalRevision = areaJob({ revision: 9, updatedAtMillis: 202, state: "completed", finishedAtMillis: 202 });
assert.strictEqual(store.update(terminalRevision), terminalRevision, "A terminal revision must publish through the store");
assert.equal(storeNotifications, 3, "A terminal revision must notify once");
assert.deepEqual(
  [store.getSnapshot, store.subscribe, store.update],
  stableStoreMethods,
  "Store methods must retain exact identity across publications",
);
unsubscribe();
store.update(areaJob({ revision: 10, updatedAtMillis: 203 }));
assert.equal(storeNotifications, 3, "An unsubscribed listener must not receive later publications");

assert.equal((snapshotSource.match(/^import /gm) ?? []).length, 0, "The Area snapshot policy must remain dependency-free");
assert.doesNotMatch(snapshotSource, /JSON\.stringify|structuredClone|Object\.keys|sort\(|hash|crypto/);
assert.match(snapshotSource, /revision\?: number;/, "The revision must stay optional for legacy-server compatibility");
assert.match(snapshotSource, /Number\.isSafeInteger\(value\)/, "Revision validation must reject unsafe values");
assert.match(snapshotSource, /export type AreaJobStore = \{[\s\S]*?getSnapshot\(\)[\s\S]*?subscribe\(listener:[\s\S]*?update\(next:/);
assert.match(snapshotSource, /export const areaJobStore = createAreaJobStore\(\);/);

// The Area job lifecycle now lives in three modules: job creation/cancel/reset,
// the execution loop, and the snapshot/progress token helpers. Concatenating
// them in lifecycle order keeps the single-span scan below meaningful.
const areaJobServerSource = [areaJobSource, areaRunnerSource, areaSnapshotSource].join("\n");
const areaJobServerStart = areaJobServerSource.indexOf("function createAreaMetadataJob");
const areaJobServerEnd = areaJobServerSource.indexOf("function sanitizeAreaJobInput", areaJobServerStart);
assert(areaJobServerStart >= 0 && areaJobServerEnd > areaJobServerStart, "Area server lifecycle must be locatable");
const areaJobLifecycleSource = areaJobServerSource.slice(areaJobServerStart, areaJobServerEnd);
const touchOccurrences = areaJobLifecycleSource.match(/touchAreaJobSnapshot\(job,/g) ?? [];
assert(touchOccurrences.length > 0, "Area lifecycle must update snapshot revisions");
assert.match(areaJobLifecycleSource, /revision: 0,/);
assert.match(areaJobLifecycleSource, /onError:[\s\S]*?recentErrors =[\s\S]*?touchAreaJobSnapshot\(job, options\.now\(\)\);/);
assert.match(areaJobLifecycleSource, /job\.snapshot\.revision = revision \+ 1;/);
assert.match(areaJobLifecycleSource, /job\.snapshot\.updatedAtMillis = timestamp;/);
assert.equal(
  (areaJobLifecycleSource.match(/job\.snapshot\.updatedAtMillis =/g) ?? []).length,
  1,
  "The touch helper must own all root Area update-token writes after creation",
);
assert.match(routerSource, /if \(!action && request\.method === "GET"\) \{\s*return sendJson\(response, 200, getAreaJobSnapshot\(job\)\);\s*\}/);

console.log(JSON.stringify({
  contract: "area-job-snapshot-store-v2",
  retentionCases,
  runtimeStoreMethods: stableStoreMethods.length,
  runtimeStorePublicationCases: 4,
  stableRuntimeStoreMethodAssertions: stableStoreMethods.length,
  runtimeStoreNotifications: storeNotifications,
  serverRevisionTouchSites: touchOccurrences.length - 1,
  legacyResponsesPublished: true,
  timestampCollisionSafe: true,
}));
}
CONSOLIDATED_CHECKS.push("check-area-job-snapshot.mjs", check_area_job_snapshot);

async function check_area_retry_export() {
  // check-area-retry-export.mjs

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (...parts) => fs.readFileSync(path.join(repoRoot, ...parts), "utf8");

const packageJson = JSON.parse(read("package.json"));
assert.equal(packageJson.scripts["test:area-contracts"], "node scripts/checks/check-area-contracts.mjs");
assert.match(packageJson.scripts.test, /test:area-contracts/);

const schema = read("docs", "area", "area-retry-candidates-schema.md");
for (const marker of [
  "p6.3-retry-candidates-v1",
  "retryRecommended: true",
  "area-retry-candidates-YYYYMMDD-HHMMSS-SSS.json",
  "GeoJSON",
  "reasonCodes",
  "A write failure removes files",
]) {
  assert.ok(schema.includes(marker), `Retry export schema must document ${marker}`);
}

const rust = readDesktopRustSource(repoRoot);
for (const marker of [
  "fn export_area_retry_candidates",
  "AREA_RETRY_EXPORT_VERSION",
  "AREA_RETRY_CATEGORIES",
  "fn build_area_retry_export_document",
  "fn area_retry_geojson",
  "fn area_retry_csv",
  "fn write_area_retry_export_bundle",
  "AREA_RETRY_COUNT_MISMATCH",
  "area_retry_export_rejects_inconsistent_or_unsupported_worksets",
]) {
  assert.ok(rust.includes(marker), `Tauri retry exporter must include ${marker}`);
}
assert.match(rust, /export_area_retry_candidates,/, "Retry exporter must be registered with Tauri");
assert.match(rust, /"apiKey": "must-not-be-exported"/, "Rust fixture must prove secret fields are not copied");
assert.match(rust, /assert!\(!retry_json_text\.contains\("must-not-be-exported"\)\)/, "Rust test must enforce secret omission");

const errorSource = read("src", "i18n", "errors.ts");
for (const prefix of [
  "AREA_RETRY_SOURCE_INVALID",
  "AREA_RETRY_SCHEMA_UNSUPPORTED",
  "AREA_RETRY_SCHEMA_INVALID",
  "AREA_RETRY_COUNT_MISMATCH",
  "AREA_RETRY_NONE",
  "AREA_RETRY_EXPORT_FAILED",
]) {
  assert.ok(errorSource.includes(prefix), `Retry error ${prefix} must be localized`);
}

const actionKeys = [
  "exportRetryCandidates",
  "exportingRetryCandidates",
  "exportedRetryCandidates",
  "retryCandidateCount",
  "noRetryCandidates",
  "retryFormats",
];
const errorKeys = [
  "areaRetrySourceInvalid",
  "areaRetrySchemaUnsupported",
  "areaRetrySchemaInvalid",
  "areaRetryCountMismatch",
  "areaRetryNone",
  "areaRetryExportFailed",
];
for (const locale of ["en", "es", "ja", "zh"]) {
  const resource = JSON.parse(read("src", "i18n", "locales", `${locale}.json`));
  for (const key of actionKeys) assert.equal(typeof resource.areaResultActions[key], "string", `${locale}.areaResultActions.${key}`);
  for (const key of errorKeys) assert.equal(typeof resource.errors[key], "string", `${locale}.errors.${key}`);
}

console.log("area retry export contract ok");
}
CONSOLIDATED_CHECKS.push("check-area-retry-export.mjs", check_area_retry_export);

async function check_area_baselines() {
  // check-area-baselines.mjs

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

const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
assert(packageJson.scripts?.["test:area-contracts"] === "node scripts/checks/check-area-contracts.mjs", "package.json must expose test:area-contracts");
assert(packageJson.scripts?.test?.includes("npm run test:area-contracts"), "npm test must include test:area-contracts");

assert(AREA_BASELINE_SPEC_VERSION === 1, "Area baseline spec version must be 1");
assert(areaBaselineIds.length >= 2, "P6.1 must include at least two canonical real-world area specs");
assert(new Set(areaBaselineIds).size === areaBaselineIds.length, "Area baseline IDs must be unique");
for (const expectedId of ["melbourne-small", "new-york-medium"]) {
  assert(areaBaselineIds.includes(expectedId), `Area baselines must include ${expectedId}`);
  assert(findAreaBaselineSpec(expectedId)?.id === expectedId, `findAreaBaselineSpec must resolve ${expectedId}`);
}
assert(findAreaBaselineSpec("missing") === null, "Unknown baseline IDs must resolve to null");

for (const spec of areaBaselineSpecs) {
  validateAreaBaselineSpec(spec);
  assert(Object.isFrozen(spec), `${spec.id} must be immutable`);
  assert(Object.isFrozen(spec.boundsCoordinates), `${spec.id} bounds must be immutable`);
  assert(spec.boundsCoordinates.every(Object.isFrozen), `${spec.id} bound points must be immutable`);
  assert(spec.defaultStrategyIds.every((strategyId) => {
    const definition = findAreaStrategyDefinition(strategyId);
    return definition?.implementationStatus === "implemented" && definition.credentialRequirement !== "server-google-key-required";
  }), `${spec.id} defaults must be implemented and not require a Google key`);
  assert(spec.optionalStrategyIds.includes("official-metadata"), `${spec.id} must expose official metadata as opt-in`);
}
const serializedSpecs = JSON.stringify(areaBaselineSpecs);
assert(!/https?:\/\//i.test(serializedSpecs), "Area baseline specs must not contain service endpoints");
assert(!/apiKey|serverUrl|licenseKey/i.test(serializedSpecs), "Area baseline specs must not contain secret-bearing fields");

const melbourne = findAreaBaselineSpec("melbourne-small");
const newYork = findAreaBaselineSpec("new-york-medium");
assert(melbourne.sizeClass === "small", "Melbourne baseline must be small");
assert(melbourne.areaKm2 >= 9.5 && melbourne.areaKm2 <= 11.5, "Melbourne baseline must remain near 10 km2");
assert(newYork.sizeClass === "medium", "New York baseline must be medium");
assert(newYork.areaKm2 >= 55 && newYork.areaKm2 <= 70, "New York baseline must remain near 60 km2");
assert(calculatePolygonAreaKm2([]) === 0, "Invalid polygons must report zero area");

assertThrows(
  () => validateAreaBaselineSpec({ ...melbourne, id: "Bad ID" }),
  "Non-kebab-case baseline IDs must be rejected",
);
assertThrows(
  () => validateAreaBaselineSpec({
    ...melbourne,
    boundsCoordinates: melbourne.boundsCoordinates.map((point, index) => index === 0 ? { ...point, lat: 100 } : point),
  }),
  "Out-of-range coordinates must be rejected",
);
assertThrows(
  () => validateAreaBaselineSpec({ ...melbourne, defaultStrategyIds: ["unknown-strategy"] }),
  "Unknown strategies must be rejected",
);
assertThrows(
  () => validateAreaBaselineSpec({ ...melbourne, defaultStrategyIds: ["official-metadata"], optionalStrategyIds: [] }),
  "Credential-required strategies must be opt-in",
);
assertThrows(
  () => validateAreaBaselineSpec({ ...melbourne, optionalStrategyIds: ["fast-geophoto"] }),
  "Duplicate strategy IDs across default and optional lists must be rejected",
);

const docs = fs.readFileSync(path.join(repoRoot, "docs", "area", "area-baseline-specs.md"), "utf8");
for (const phrase of [
  "`melbourne-small`",
  "`new-york-medium`",
  "npm run test:area-contracts",
  "not a result baseline",
  "explicit opt-in",
]) {
  assert(docs.includes(phrase), `area baseline docs must mention ${phrase}`);
}

console.log(`area baseline specs ok: ${areaBaselineSpecs.map((spec) => `${spec.id}=${spec.areaKm2}km2`).join(", ")}`);
}
CONSOLIDATED_CHECKS.push("check-area-baselines.mjs", check_area_baselines);

const packageJson = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
const groupScript = "test:area-contracts";
const groupCommand = "node scripts/checks/check-area-contracts.mjs";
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
const GROUP_LABEL = "check-area-contracts";
console.log(`${GROUP_LABEL} ok: ${merged.length} merged contracts (${merged.join(", ")})`);
