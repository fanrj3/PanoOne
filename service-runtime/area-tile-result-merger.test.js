import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createAreaTileCheckpointStore } from "./area-tile-checkpoint-store.js";
import {
  AREA_TILE_MERGE_MANIFEST_VERSION,
  AREA_TILE_MERGE_VERSION,
  AreaTileMergeError,
} from "./area-tile-result-merger.js";
import { planDeterministicPolygonTiles } from "./area-polygon-tiler.js";

const SMALL_AREA = [
  { lat: -37.8136, lng: 145.0406 },
  { lat: -37.8136, lng: 145.0396 },
  { lat: -37.8146, lng: 145.0396 },
  { lat: -37.8146, lng: 145.0406 },
];

const MULTI_TILE_AREA = [
  { lat: -37.8136, lng: 145.0406 },
  { lat: -37.8136, lng: 145 },
  { lat: -37.84, lng: 145 },
  { lat: -37.84, lng: 145.0406 },
];

describe("area tile result merger", () => {
  it("deduplicates globally while preserving source tiles, best metadata, and conflicts", () => {
    withStore("complete", ({ root, store, plan }) => {
      store.createCheckpoint(checkpointInput("merge-complete", plan));
      for (const tile of plan.tiles) {
        const successResults = tile.index === 0
          ? [
            observation("shared-pano", -37.82, 145.01, { year: 2020, month: 0, day: 0, copyright: "" }),
            observation("tile-a", -37.821, 145.011, { year: 2021, month: 2, day: 3 }),
          ]
          : tile.index === 1
            ? [
              observation("shared-pano", -37.822, 145.012, { year: 2022, month: 4, day: 5, copyright: "Google" }),
              observation("tile-b", -37.823, 145.013, { year: 2023, month: 6, day: 7 }),
            ]
            : [observation(`tile-${tile.index}`, -37.82 - tile.index * 0.001, 145.01, { year: 2024, month: 1, day: 1 })];
        completeTile(store, "merge-complete", tile.tileId, successResults);
      }

      const merged = store.mergeTileResults("merge-complete");
      assert.equal(merged.complete, true);
      assert.equal(merged.state, "complete");
      assert.equal(merged.mergeVersion, AREA_TILE_MERGE_VERSION);
      assert.match(merged.mergeId, /^merge-[a-f0-9]{32}$/);
      assert.equal(JSON.stringify(merged).includes(root), false);

      const document = readJson(root, "merge-complete", merged.files.json);
      assert.equal(document.successResults.length, document.uniquePanoIds.length);
      assert.deepEqual(document.uniquePanoIds, [...document.uniquePanoIds].sort());
      assert.equal(document.checkedLocations, plan.tiles.length);
      assert.equal(document.mergeSummary.counts.tileUniquePanoIdSum, plan.tiles.length + 2);
      assert.equal(document.mergeSummary.counts.uniquePanoIds, plan.tiles.length + 1);
      const shared = document.successResults.find((item) => item.panoId === "shared-pano");
      assert.ok(shared);
      assert.equal(shared.copyright, "Google");
      assert.equal(shared.date.year, 2022);
      assert.equal(shared.observationCount, 2);
      assert.equal(shared.sourceTiles.length, 2);
      assert.equal(shared.observations.length, 2);
      assert.ok(shared.conflictFields.includes("date.year"));
      assert.ok(shared.conflictFields.includes("location.lat"));
      const ordinary = document.successResults.find((item) => item.panoId === "tile-a");
      assert.deepEqual(ordinary.observations, []);

      const txtIds = readText(root, "merge-complete", merged.files.panoidsTxt).trim().split("\n");
      assert.deepEqual(txtIds, document.uniquePanoIds);
      const csvRows = parseCsv(readText(root, "merge-complete", merged.files.metadataCsv));
      assert.equal(csvRows.length, document.uniquePanoIds.length + 1);
      assert.deepEqual(csvRows[0], [
        "panoid", "lat", "lng", "year", "month", "day", "copyright", "source", "status", "error",
        "source_tiles", "observation_count", "conflict_fields",
      ]);
      assert.deepEqual(csvRows.slice(1).map((row) => row[0]), document.uniquePanoIds);

      const tiles = readJson(root, "merge-complete", merged.files.tilesJson);
      const summary = readJson(root, "merge-complete", merged.files.summaryJson);
      const manifest = readJson(root, "merge-complete", merged.files.manifestJson);
      assert.equal(tiles.tiles.length, plan.tiles.length);
      assert.equal(summary.counts.uniquePanoIds, document.uniquePanoIds.length);
      assert.equal(manifest.manifestVersion, AREA_TILE_MERGE_MANIFEST_VERSION);
      assert.equal(manifest.files.length, 5);
      for (const file of manifest.files) {
        const bytes = readFileSync(join(root, "merge-complete", "merges", merged.mergeId, file.fileName));
        assert.equal(file.bytes, bytes.length);
        assert.equal(file.sha256, `sha256:${sha256(bytes)}`);
      }
      assert.equal(JSON.stringify({ document, tiles, summary, manifest }).includes(root), false);
      assert.deepEqual(store.verifyMergedResults("merge-complete"), {
        valid: true,
        mergeId: merged.mergeId,
        checkpointRevision: merged.checkpointRevision,
        fileCount: 6,
        totalBytes: manifest.files.reduce((sum, file) => sum + file.bytes, readFileSync(join(root, "merge-complete", merged.files.manifestJson)).length),
        jobId: "merge-complete",
        planId: plan.planId,
      });
    });
  });

  it("fills unknown best-metadata fields and preserves tile-local error provenance", () => {
    withStore("complementary", ({ root, store, plan }) => {
      store.createCheckpoint(checkpointInput("merge-complementary", plan));
      for (const tile of plan.tiles) {
        let successResults = [];
        let errorResults = [];
        if (tile.index === 0) {
          successResults = [{
            ...observation("complementary-pano", -37.82, 145.01, { year: 2024, month: 0, day: 0, copyright: "" }),
            heading: 120,
            elevation: 14,
            adjacentPanoramas: ["a", "b"],
            capture: { source: "rich-observation", quality: "high", sequence: 7 },
          }];
          errorResults = [{ location: { lat: -37.83, lng: 145.02 }, message: "tile timeout" }];
        } else if (tile.index === 1) {
          successResults = [
            observation("complementary-pano", -37.82, 145.01, { year: 2024, month: 7, day: 8, copyright: "Provider" }),
          ];
        }
        store.markTileRunning("merge-complementary", tile.tileId, { plannedProbeCount: 1 });
        store.persistTileResult("merge-complementary", tile.tileId, {
          state: "completed",
          result: resultPayload({
            planned: 1,
            successResults,
            uniquePanoIds: [...new Set(successResults.map((item) => item.panoId))],
            errorResults,
          }),
        });
      }

      const merged = store.mergeTileResults("merge-complementary");
      const document = readJson(root, "merge-complementary", merged.files.json);
      const item = document.successResults[0];
      assert.equal(item.panoId, "complementary-pano");
      assert.equal(item.heading, 120);
      assert.equal(item.capture.source, "rich-observation");
      assert.equal(item.date.year, 2024);
      assert.equal(item.date.month, 7);
      assert.equal(item.date.day, 8);
      assert.equal(item.copyright, "Provider");
      assert.equal(item.sourceTiles.length, 2);
      assert.equal(item.observations.length, 2);
      assert.ok(item.conflictFields.includes("date.month"));
      assert.equal(document.errorResults.length, 1);
      assert.equal(document.errorResults[0].message, "tile timeout");
      assert.equal(document.errorResults[0].sourceTile, plan.tiles[0].tileId);
      assert.equal(document.errorResults[0].sourceTileIndex, 0);
      assert.equal(document.errorResults[0].sourceAttempt, 1);
    });
  });

  it("publishes byte-identical output idempotently and verifies it from a fresh store", () => {
    withStore("idempotent", ({ root, store, plan, nextStore }) => {
      store.createCheckpoint(checkpointInput("merge-idempotent", plan));
      for (const tile of plan.tiles) {
        completeTile(store, "merge-idempotent", tile.tileId, [
          observation(`stable-${tile.index}`, -37.82, 145.01, { year: 2024, month: 1, day: 2 }),
        ]);
      }
      const first = store.mergeTileResults("merge-idempotent");
      const before = bundleBytes(root, "merge-idempotent", first);
      const second = nextStore().mergeTileResults("merge-idempotent");
      assert.deepEqual(second, first);
      assert.deepEqual(bundleBytes(root, "merge-idempotent", second), before);
      assert.equal(temporaryPaths(join(root, "merge-idempotent")).length, 0);
      assert.equal(readdirSync(join(root, "merge-idempotent", "merges")).filter((name) => name.startsWith("merge-")).length, 1);
      assert.equal(nextStore().verifyMergedResults("merge-idempotent").valid, true);
    });
  });

  it("creates an explicit partial merge for a cancelled checkpoint without inventing missing results", () => {
    withStore("partial", ({ root, store, plan }) => {
      store.createCheckpoint(checkpointInput("merge-partial", plan));
      completeTile(store, "merge-partial", plan.tiles[0].tileId, [
        observation("completed-before-cancel", -37.82, 145.01, { year: 2020, month: 2, day: 1 }),
      ]);
      if (plan.tiles.length > 1) store.markTileRunning("merge-partial", plan.tiles[1].tileId, { plannedProbeCount: 4 });
      store.cancelCheckpoint("merge-partial");

      const merged = store.mergeTileResults("merge-partial");
      const document = readJson(root, "merge-partial", merged.files.json);
      assert.equal(merged.complete, false);
      assert.equal(merged.state, "partial");
      assert.deepEqual(document.uniquePanoIds, ["completed-before-cancel"]);
      assert.equal(document.tileSummaries.length, plan.tiles.length);
      assert.equal(document.mergeSummary.tileStates.completed, 1);
      assert.ok(document.mergeSummary.tileStates.cancelled >= (plan.tiles.length > 1 ? 1 : 0));
      assert.ok(document.mergeSummary.tileStates.queued >= Math.max(0, plan.tiles.length - 2));
    });
  });

  it("represents ID-only tile output in every global format", () => {
    withSmallStore("id-only", ({ root, store, plan }) => {
      store.createCheckpoint(checkpointInput("merge-id-only", plan));
      store.markTileRunning("merge-id-only", plan.tiles[0].tileId, { plannedProbeCount: 1 });
      store.persistTileResult("merge-id-only", plan.tiles[0].tileId, {
        state: "completed",
        result: resultPayload({ planned: 1, successResults: [], uniquePanoIds: ["id-without-metadata"] }),
      });
      const merged = store.mergeTileResults("merge-id-only");
      const document = readJson(root, "merge-id-only", merged.files.json);
      assert.deepEqual(document.uniquePanoIds, ["id-without-metadata"]);
      assert.deepEqual(document.successResults[0], {
        panoId: "id-without-metadata",
        sourceTiles: [plan.tiles[0].tileId],
        observationCount: 0,
        conflictFields: [],
        observations: [],
      });
      assert.equal(readText(root, "merge-id-only", merged.files.panoidsTxt), "id-without-metadata\n");
      assert.equal(parseCsv(readText(root, "merge-id-only", merged.files.metadataCsv)).length, 2);
    });
  });

  it("rejects nonterminal checkpoints and inconsistent tile-local unique sets", () => {
    withSmallStore("not-ready", ({ store, plan }) => {
      store.createCheckpoint(checkpointInput("merge-not-ready", plan));
      expectMergeCode(() => store.mergeTileResults("merge-not-ready"), "AREA_TILE_MERGE_NOT_READY");
      store.markTileRunning("merge-not-ready", plan.tiles[0].tileId, { plannedProbeCount: 1 });
      expectMergeCode(() => store.mergeTileResults("merge-not-ready"), "AREA_TILE_MERGE_NOT_READY");
    });

    withSmallStore("inconsistent", ({ root, store, plan }) => {
      store.createCheckpoint(checkpointInput("merge-inconsistent", plan));
      store.markTileRunning("merge-inconsistent", plan.tiles[0].tileId, { plannedProbeCount: 1 });
      store.persistTileResult("merge-inconsistent", plan.tiles[0].tileId, {
        state: "completed",
        result: resultPayload({
          planned: 1,
          successResults: [observation("observed-id", -37.82, 145.01, { year: 2024, month: 1, day: 1 })],
          uniquePanoIds: ["different-id"],
        }),
      });
      expectMergeCode(() => store.mergeTileResults("merge-inconsistent"), "AREA_TILE_MERGE_INPUT_INVALID");
      assert.equal(existsSync(join(root, "merge-inconsistent", "merges")), false);
    });
  });

  it("rejects control-character panoids and prototype-affecting metadata", () => {
    withSmallStore("unsafe-id", ({ store, plan }) => {
      store.createCheckpoint(checkpointInput("merge-unsafe-id", plan));
      store.markTileRunning("merge-unsafe-id", plan.tiles[0].tileId, { plannedProbeCount: 1 });
      store.persistTileResult("merge-unsafe-id", plan.tiles[0].tileId, {
        state: "completed",
        result: resultPayload({ planned: 1, successResults: [], uniquePanoIds: ["unsafe\nrow"] }),
      });
      expectMergeCode(() => store.mergeTileResults("merge-unsafe-id"), "AREA_TILE_MERGE_INPUT_INVALID");
    });

    withSmallStore("unsafe-key", ({ store, plan }) => {
      store.createCheckpoint(checkpointInput("merge-unsafe-key", plan));
      store.markTileRunning("merge-unsafe-key", plan.tiles[0].tileId, { plannedProbeCount: 1 });
      const unsafe = JSON.parse('{"panoId":"safe-id","location":{"lat":-37.82,"lng":145.01},"__proto__":{"polluted":true}}');
      store.persistTileResult("merge-unsafe-key", plan.tiles[0].tileId, {
        state: "completed",
        result: resultPayload({ planned: 1, successResults: [unsafe], uniquePanoIds: ["safe-id"] }),
      });
      expectMergeCode(() => store.mergeTileResults("merge-unsafe-key"), "AREA_TILE_MERGE_INPUT_INVALID");
      assert.equal({}.polluted, undefined);
    });
  });

  it("escapes CSV metadata without changing the merged JSON values", () => {
    withSmallStore("csv", ({ root, store, plan }) => {
      store.createCheckpoint(checkpointInput("merge-csv", plan));
      completeTile(store, "merge-csv", plan.tiles[0].tileId, [{
        ...observation("csv-id", -37.82, 145.01, { year: 2024, month: 1, day: 1 }),
        copyright: "Example, \"quoted\"\nprovider",
      }]);
      const merged = store.mergeTileResults("merge-csv");
      const document = readJson(root, "merge-csv", merged.files.json);
      const csv = parseCsv(readText(root, "merge-csv", merged.files.metadataCsv));
      assert.equal(csv[1][6], document.successResults[0].copyright);
      assert.equal(csv[1][0], "csv-id");
    });
  });

  it("detects artifact, manifest, and pointer tampering and never overwrites an immutable bundle", () => {
    withSmallStore("tamper", ({ root, store, plan, nextStore }) => {
      store.createCheckpoint(checkpointInput("merge-tamper", plan));
      completeTile(store, "merge-tamper", plan.tiles[0].tileId, [
        observation("tamper-id", -37.82, 145.01, { year: 2024, month: 1, day: 1 }),
      ]);
      const merged = store.mergeTileResults("merge-tamper");
      const txtPath = join(root, "merge-tamper", merged.files.panoidsTxt);
      const originalTxt = readFileSync(txtPath);
      writeFileSync(txtPath, "changed-id\n", "utf8");
      expectMergeCode(() => nextStore().verifyMergedResults("merge-tamper"), "AREA_TILE_MERGE_INTEGRITY_FAILED");
      expectMergeCode(() => nextStore().mergeTileResults("merge-tamper"), "AREA_TILE_MERGE_INTEGRITY_FAILED");
      assert.equal(readFileSync(txtPath, "utf8"), "changed-id\n");
      writeFileSync(txtPath, originalTxt);

      const manifestPath = join(root, "merge-tamper", merged.files.manifestJson);
      const originalManifest = readFileSync(manifestPath);
      const forged = JSON.parse(originalManifest);
      forged.counts.uniquePanoIds = 999;
      writeFileSync(manifestPath, `${JSON.stringify(forged, null, 2)}\n`, "utf8");
      expectMergeCode(() => nextStore().verifyMergedResults("merge-tamper"), "AREA_TILE_MERGE_INTEGRITY_FAILED");
      writeFileSync(manifestPath, originalManifest);

      const pointerPath = join(root, "merge-tamper", "merges", "latest.json");
      const pointer = JSON.parse(readFileSync(pointerPath, "utf8"));
      pointer.checkpointRevision += 1;
      writeFileSync(pointerPath, `${JSON.stringify(pointer, null, 2)}\n`, "utf8");
      expectMergeCode(() => nextStore().verifyMergedResults("merge-tamper"), "AREA_TILE_MERGE_INTEGRITY_FAILED");
      assert.deepEqual(nextStore().mergeTileResults("merge-tamper"), merged);
      assert.equal(nextStore().verifyMergedResults("merge-tamper").valid, true);
    });
  });

  it("merges a deterministic 20,000-ID city-scale sample without sparse temp artifacts", () => {
    withSmallStore("scale", ({ root, store, plan }) => {
      const ids = Array.from({ length: 20_000 }, (_, index) => `scale-${String(index).padStart(5, "0")}`);
      store.createCheckpoint(checkpointInput("merge-scale", plan));
      store.markTileRunning("merge-scale", plan.tiles[0].tileId, { plannedProbeCount: ids.length });
      store.persistTileResult("merge-scale", plan.tiles[0].tileId, {
        state: "completed",
        result: resultPayload({ planned: ids.length, successResults: [], uniquePanoIds: ids }),
      });
      const started = performance.now();
      const merged = store.mergeTileResults("merge-scale");
      const elapsedMillis = performance.now() - started;
      const document = readJson(root, "merge-scale", merged.files.json);
      assert.equal(document.uniquePanoIds.length, ids.length);
      assert.equal(document.successResults.length, ids.length);
      assert.deepEqual(document.uniquePanoIds, ids);
      assert.equal(parseCsv(readText(root, "merge-scale", merged.files.metadataCsv)).length, ids.length + 1);
      assert.equal(temporaryPaths(join(root, "merge-scale")).length, 0);
      assert.ok(elapsedMillis < 15_000, `20,000-ID merge took ${elapsedMillis.toFixed(1)} ms`);
    });
  });
});

function withStore(label, run) {
  withPlan(label, multiTilePlan(), run);
}

function withSmallStore(label, run) {
  withPlan(label, smallPlan(), run);
}

function withPlan(label, plan, run) {
  const root = mkdtempSync(join(tmpdir(), `panoon-tile-merge-${label}-`));
  const clock = monotonicClock();
  const store = createAreaTileCheckpointStore({ rootDir: root, now: clock });
  try {
    run({
      root,
      store,
      plan,
      nextStore: () => createAreaTileCheckpointStore({ rootDir: root, now: clock }),
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function smallPlan() {
  const plan = planDeterministicPolygonTiles({ boundsCoordinates: SMALL_AREA, targetTileSizeMeters: 2_000 });
  assert.equal(plan.tiles.length, 1);
  return plan;
}

function multiTilePlan() {
  const plan = planDeterministicPolygonTiles({ boundsCoordinates: MULTI_TILE_AREA, targetTileSizeMeters: 1_500 });
  assert.ok(plan.tiles.length > 1);
  return plan;
}

function checkpointInput(jobId, plan) {
  return {
    jobId,
    plan,
    collectionSettings: {
      strategy: "hybrid",
      crawlingDistanceMeters: 463,
      options: { outdoorOnly: true, searchType: "RPC_PHOTO" },
      filters: { date: { from: "2020-01-01", to: "" }, copyright: "", sampleSize: 0 },
      serverUrl: "https://secret.invalid",
    },
  };
}

function completeTile(store, jobId, tileId, successResults) {
  store.markTileRunning(jobId, tileId, { plannedProbeCount: 1 });
  store.persistTileResult(jobId, tileId, {
    state: "completed",
    result: resultPayload({
      planned: 1,
      successResults,
      uniquePanoIds: [...new Set(successResults.map((item) => item.panoId))],
    }),
  });
}

function resultPayload({ planned, successResults, uniquePanoIds, errorResults = [] }) {
  return {
    successResults,
    errorResults,
    checkedLocations: planned,
    uniquePanoIds,
    coverageQa: {
      probeSummary: {
        plannedProbes: planned,
        checkedProbes: planned,
      },
    },
  };
}

function observation(panoId, lat, lng, { year, month, day, copyright = "Google" }) {
  return {
    panoId,
    location: { lat, lng },
    date: { year, month, day },
    copyright,
    adjacentPanoramas: [],
    historicPanoramas: [],
    error: false,
  };
}

function readText(root, jobId, relativePath) {
  return readFileSync(join(root, jobId, relativePath), "utf8");
}

function readJson(root, jobId, relativePath) {
  return JSON.parse(readText(root, jobId, relativePath));
}

function bundleBytes(root, jobId, merged) {
  return Object.values(merged.files).map((path) => readFileSync(join(root, jobId, path)));
}

function temporaryPaths(root) {
  const paths = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.name.endsWith(".tmp")) paths.push(path);
      if (entry.isDirectory()) visit(path);
    }
  };
  visit(root);
  return paths;
}

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
    } else if (char === '"') {
      quoted = true;
    } else if (char === ",") {
      row.push(field);
      field = "";
    } else if (char === "\r" && text[index + 1] === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      index += 1;
    } else {
      field += char;
    }
  }
  if (field || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function monotonicClock() {
  let timestamp = 1_900_000_000_000;
  return () => timestamp++;
}

function expectMergeCode(run, code) {
  assert.throws(
    run,
    (error) => error instanceof AreaTileMergeError
      && error.code === code
      && error.message.startsWith(`${code}:`),
  );
}
