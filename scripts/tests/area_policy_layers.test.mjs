import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  normalizeAreaSearchMode,
  normalizeAreaStrategy,
  resolveAreaStrategy,
  strategyFromLegacyOptions,
} from "../../plugins/panoone.gsv/collector/geo.mjs";
import { collectAreaMetadata } from "../../service-runtime/area/gsv-collector.js";
import {
  AREA_LEGACY_SEARCH_MODE,
  AREA_LEGACY_SEARCH_TYPE,
  AREA_LEGACY_STRATEGY,
  resolveAreaCollectionPolicy,
} from "../../plugins/panoone.gsv/collector/policy.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const readSource = (relativePath) => fs.readFileSync(path.join(repoRoot, relativePath), "utf8");

// Production code only: test modules intentionally contain explicit "rpc" values.
const productionPart = (source) => {
  const markers = ["#[cfg(test)]", "#[cfg(all(test"].map((marker) => source.indexOf(marker));
  const indexes = markers.filter((index) => index >= 0).sort((left, right) => left - right);
  return indexes.length ? source.slice(0, indexes[0]) : source;
};

const LEGACY_POLICY = {
  strategy: "fast-geophoto",
  searchType: "SVV_TILE_RPC_PHOTO",
  searchMode: "geophoto",
  legacyCompatibility: true,
  usesOfficialMetadata: false,
};

test("an empty request resolves to the legacy grid policy", () => {
  assert.deepEqual(resolveAreaCollectionPolicy({}), LEGACY_POLICY);
  assert.deepEqual(resolveAreaCollectionPolicy({ boundsCoordinates: [] }), LEGACY_POLICY);
});

test("explicit desktop policy fields pass through unchanged", () => {
  const policy = resolveAreaCollectionPolicy({
    strategy: "dense-rpc-grid",
    options: { outdoorOnly: true, searchType: "SVV_TILE_RPC_PHOTO", searchMode: "rpc", legacyCompatibility: false },
  });
  assert.equal(policy.strategy, "dense-rpc-grid");
  assert.equal(policy.searchMode, "rpc");
  assert.equal(policy.legacyCompatibility, false);
});

test("explicit search mode is consumed instead of being re-derived from the strategy", () => {
  const policy = resolveAreaCollectionPolicy({
    strategy: "fast-geophoto",
    options: { searchMode: "rpc", legacyCompatibility: false },
  });
  assert.equal(policy.strategy, "fast-geophoto");
  assert.equal(policy.searchMode, "rpc");
  assert.equal(policy.legacyCompatibility, false);
});

test("explicit legacy compatibility is honored in both directions", () => {
  for (const legacyCompatibility of [true, false]) {
    const policy = resolveAreaCollectionPolicy({
      strategy: "fast-geophoto",
      options: { searchMode: "geophoto", legacyCompatibility },
    });
    assert.equal(policy.legacyCompatibility, legacyCompatibility);
  }
});

test("old requests without policy fields keep their historical scheduler", () => {
  // Pre-policy clients named a strategy/searchType but never the new fields.
  for (const body of [
    { strategy: "fast-geophoto", options: { outdoorOnly: true, searchType: "SVV_TILE_RPC_PHOTO" } },
    { options: { outdoorOnly: true, searchType: "SVV_TILE_RPC_PHOTO", searchMode: "rpc" } },
  ]) {
    assert.equal(resolveAreaCollectionPolicy(body).legacyCompatibility, false);
  }
});

test("official metadata keeps its search contract", () => {
  const policy = resolveAreaCollectionPolicy({ strategy: "official-metadata" });
  assert.equal(policy.searchType, "METADATA_GRID");
  assert.equal(policy.searchMode, "metadata");
  assert.equal(policy.usesOfficialMetadata, true);
});

test("the collector applies the resolved policy to the plan", async () => {
  const boundsCoordinates = [
    { lat: -37.83, lng: 145 },
    { lat: -37.83, lng: 145.002 },
    { lat: -37.832, lng: 145.002 },
    { lat: -37.832, lng: 145 },
  ];
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    async text() {
      return ")]}'\n" + JSON.stringify([null, [null, [
        [[[2, "policy-pano"], null, [[null, null, -37.831, 145.001]]], [0, 2]],
      ]]]);
    },
  });
  const base = {
    boundsCoordinates,
    crawlingDistanceMeters: 100,
    seedPoints: [{ lat: -37.831, lng: 145.001 }],
    filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 0 },
  };
  const legacy = await collectAreaMetadata(
    { ...base, options: {} },
    { fetchImpl, legacyRequestIntervalMs: 0 },
  );
  assert.equal(legacy.input.options.legacyCompatibility, true);
  assert.equal(legacy.coverage.searchMode, "geophoto");
  assert.equal(legacy.coverage.executionStrategy, "streetviewdownload-geophoto");
  assert.equal(legacy.successResults[0].panoId, "policy-pano");

  const explicit = await collectAreaMetadata(
    {
      ...base,
      strategy: "fast-geophoto",
      options: { searchType: "SVV_TILE_RPC_PHOTO", searchMode: "geophoto", legacyCompatibility: false },
    },
    { fetchImpl, legacyRequestIntervalMs: 0 },
  );
  assert.equal(explicit.input.options.legacyCompatibility, false);
  assert.equal(explicit.coverage.searchMode, "geophoto");
  assert.equal(explicit.coverage.executionStrategy, "client-coverage-seeds-geophoto");
});

test("service geo defaults stay on the legacy fast-geophoto contract", () => {
  assert.equal(normalizeAreaStrategy(undefined), "fast-geophoto");
  assert.equal(strategyFromLegacyOptions({}), "fast-geophoto");
  assert.equal(normalizeAreaSearchMode(undefined), "geophoto");
  assert.deepEqual(resolveAreaStrategy("fast-geophoto"), {
    searchType: "SVV_TILE_RPC_PHOTO",
    searchMode: "geophoto",
  });
  assert.equal(AREA_LEGACY_STRATEGY, "fast-geophoto");
  assert.equal(AREA_LEGACY_SEARCH_MODE, "geophoto");
  assert.equal(AREA_LEGACY_SEARCH_TYPE, "SVV_TILE_RPC_PHOTO");
});

test("rust AreaMetadataOptions defaults and serde round-trip contract", () => {
  const source = readSource("src-tauri/src/service.rs");
  const production = productionPart(source);
  assert.match(production, /pub const AREA_DEFAULT_SEARCH_TYPE:\s*&str\s*=\s*"SVV_TILE_RPC_PHOTO";/);
  assert.match(production, /pub const AREA_DEFAULT_SEARCH_MODE:\s*&str\s*=\s*"geophoto";/);
  assert.match(production, /pub const AREA_DEFAULT_LEGACY_COMPATIBILITY:\s*bool\s*=\s*true;/);
  assert.match(production, /#\[serde\(default = "default_area_search_mode"\)\]\s*pub search_mode: String,/);
  assert.match(production, /#\[serde\(default = "default_area_legacy_compatibility"\)\]\s*pub legacy_compatibility: bool,/);
  assert.match(
    production,
    /impl Default for AreaMetadataOptions \{[\s\S]*?search_mode: AREA_DEFAULT_SEARCH_MODE\.to_string\(\),[\s\S]*?legacy_compatibility: AREA_DEFAULT_LEGACY_COMPATIBILITY,/,
  );
  assert.doesNotMatch(production, /AREA_DEFAULT_SEARCH_MODE:\s*&str\s*=\s*"(?:rpc|dense-rpc-grid)"/);
  assert.doesNotMatch(production, /AREA_DEFAULT_LEGACY_COMPATIBILITY:\s*bool\s*=\s*false/);
  // The regression test for the desktop round trip lives in this module.
  assert.match(source, /fn area_metadata_options_round_trip_preserves_policy_fields\(\)/);
  assert.match(source, /fn area_metadata_request_without_options_resolves_to_legacy_defaults\(\)/);
});

test("desktop command forwards the shared policy options instead of its own copy", () => {
  const source = readSource("src-tauri/src/commands/area.rs");
  const production = productionPart(source);
  assert.match(production, /use crate::service::\{normalize_server_url, AreaMetadataOptions\};/);
  assert.doesNotMatch(production, /struct AreaMetadataOptions/);
  assert.match(production, /#\[serde\(default\)\]\s*options: AreaMetadataOptions,/);
  assert.doesNotMatch(production, /"(?:rpc|dense-rpc-grid)"/);
});

test("CLI/TUI flags default through the shared AreaMetadataOptions defaults", () => {
  const source = readSource("src-tauri/src/bin/panoon-tui.rs");
  const production = productionPart(source);
  assert.match(production, /search_mode: Option<String>,/);
  assert.match(production, /legacy_compatibility: Option<bool>,/);
  assert.match(production, /fn area_metadata_options\(/);
  assert.match(production, /service::AreaMetadataOptions::default\(\)/);
  assert.doesNotMatch(production, /search_mode:\s*"(?:rpc|dense-rpc-grid)"/);
  assert.doesNotMatch(production, /legacy_compatibility:\s*false/);
});

test("python resolver keeps the legacy defaults and validates explicit modes", () => {
  const source = readSource("mapillary-runtime/area_policy.py");
  assert.match(source, /^LEGACY_STRATEGY = "fast-geophoto"$/m);
  assert.match(source, /^LEGACY_SEARCH_MODE = "geophoto"$/m);
  assert.match(source, /^SEARCH_TYPE = "SVV_TILE_RPC_PHOTO"$/m);
  assert.match(source, /^ALLOWED_SEARCH_MODES = frozenset\(\{"geophoto", "rpc", "race"\}\)$/m);
  assert.match(source, /raise ValueError\(f"searchMode 必须是/);
  assert.doesNotMatch(source, /LEGACY_[A-Z_]+\s*=\s*"(?:rpc|dense-rpc-grid)"/);
});

test("no layer reintroduces dense-rpc-grid or rpc as an implicit default", () => {
  const policySource = readSource("plugins/panoone.gsv/collector/policy.mjs");
  assert.equal(resolveAreaCollectionPolicy({}).strategy, "fast-geophoto");
  assert.equal(resolveAreaCollectionPolicy({}).searchMode, "geophoto");
  assert.match(policySource, /AREA_LEGACY_STRATEGY = "fast-geophoto"/);
  assert.match(policySource, /AREA_LEGACY_SEARCH_MODE = "geophoto"/);
  for (const relativePath of [
    "src-tauri/src/service.rs",
    "src-tauri/src/commands/area.rs",
    "src-tauri/src/bin/panoon-tui.rs",
  ]) {
    const production = productionPart(readSource(relativePath));
    assert.doesNotMatch(production, /"(?:dense-rpc-grid)"/, `${relativePath} must not default to dense-rpc-grid`);
  }
});
