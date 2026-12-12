import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

const bundle = await build({
  entryPoints: [path.resolve("src/lib/collectionReview.ts")],
  bundle: true, write: false, platform: "node", format: "esm",
});
const { collectionReviewSettings } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);
const sample = { collectionMode: "sample", radiusMultiplier: 2, includeAdjacent: true };
const batch = (source, provider = "google") => ({ id: "saved", provider, source: { kind: "area", ...source } });
const review = (saved) => collectionReviewSettings(saved, sample, 100, true, true);

test("new sample review describes the settings sent by fetch", () => {
  assert.deepEqual(review(undefined), { collectionMode: "sample", spacingMeters: 100,
    searchRadiusMeters: 200, includeHistory: true, includeAdjacent: true, outdoorOnly: true });
});

test("new tile review excludes sample filters even when they remain enabled in form state", () => {
  assert.deepEqual(collectionReviewSettings(undefined, { ...sample, collectionMode: "tile" }, 463, true, true), {
    collectionMode: "tile", spacingMeters: 463, searchRadiusMeters: null,
    includeHistory: false, includeAdjacent: false, outdoorOnly: null,
  });
});

test("resume review uses the saved batch instead of current form values", () => {
  const saved = batch({ collectionMode: "sample", samplingIntervalMeters: 80, crawlingDistanceMeters: 999,
    searchRadiusMeters: 40, radiusMultiplier: 0.5, includeHistory: false, includeAdjacent: false, outdoorOnly: false });
  const before = structuredClone(saved);
  assert.deepEqual(review(saved), { collectionMode: "sample", spacingMeters: 80, searchRadiusMeters: 40,
    includeHistory: false, includeAdjacent: false, outdoorOnly: false });
  assert.deepEqual(saved, before);
});

test("saved tile settings report effective applicability", () => {
  assert.deepEqual(review(batch({ collectionMode: "tile", samplingIntervalMeters: 600,
    outdoorOnly: true, includeHistory: false, includeAdjacent: false })), {
    collectionMode: "tile", spacingMeters: 600, searchRadiusMeters: null,
    includeHistory: false, includeAdjacent: false, outdoorOnly: null,
  });
});

test("Mapillary does not inherit Google-only settings from a persisted source", () => {
  assert.deepEqual(review(batch({ crawlingDistanceMeters: 463, outdoorOnly: true, includeHistory: true }, "mapillary")), {
    collectionMode: null, spacingMeters: null, searchRadiusMeters: null,
    includeHistory: null, includeAdjacent: null, outdoorOnly: null,
  });
});

test("legacy and incomplete sources keep unknown values unknown", () => {
  assert.deepEqual(review(batch({ searchMode: "rpc", crawlingDistanceMeters: 463, includeHistory: false })), {
    collectionMode: null, spacingMeters: 463, searchRadiusMeters: null,
    includeHistory: false, includeAdjacent: null, outdoorOnly: null,
  });
  assert.deepEqual(review(batch({ collectionMode: "sample" })), {
    collectionMode: "sample", spacingMeters: null, searchRadiusMeters: null,
    includeHistory: null, includeAdjacent: null, outdoorOnly: null,
  });
});

test("sample radius derives only from a saved spacing and saved multiplier", () => {
  assert.equal(review(batch({ collectionMode: "sample", crawlingDistanceMeters: 120, radiusMultiplier: 0.5 })).searchRadiusMeters, 60);
  assert.equal(review(batch({ collectionMode: "sample", samplingIntervalMeters: 120 })).searchRadiusMeters, null);
  assert.equal(review(batch({ collectionMode: "sample", samplingIntervalMeters: 120, radiusMultiplier: 2, searchRadiusMeters: null })).searchRadiusMeters, null);
});

test("invalid numeric source or draft values never become NaN in the summary", () => {
  assert.equal(review(batch({ collectionMode: "sample", samplingIntervalMeters: Infinity, searchRadiusMeters: NaN })).spacingMeters, null);
  assert.equal(review(batch({ collectionMode: "sample", samplingIntervalMeters: 120, searchRadiusMeters: NaN })).searchRadiusMeters, null);
  assert.equal(collectionReviewSettings(undefined, sample, NaN, true, true).searchRadiusMeters, null);
});
