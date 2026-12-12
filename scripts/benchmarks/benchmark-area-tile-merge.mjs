import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createAreaTileCheckpointStore } from "../../service-runtime/area-tile-checkpoint-store.js";
import { planDeterministicPolygonTiles } from "../../service-runtime/area-polygon-tiler.js";

const uniqueCount = normalizeCount(process.argv[2] ?? 100_000);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "panoon-area-tile-merge-benchmark-"));

try {
  let timestamp = 2_000_000_000_000;
  const plan = planDeterministicPolygonTiles({
    boundsCoordinates: [
      { lat: -37.8136, lng: 145.0406 },
      { lat: -37.8136, lng: 145 },
      { lat: -37.84, lng: 145 },
      { lat: -37.84, lng: 145.0406 },
    ],
    targetTileSizeMeters: 1_500,
  });
  const tileIds = plan.tiles.map(() => []);
  for (let index = 0; index < uniqueCount; index += 1) {
    const panoId = `benchmark-${String(index).padStart(7, "0")}`;
    const owner = index % tileIds.length;
    tileIds[owner].push(panoId);
    if (index % 10 === 0 && tileIds.length > 1) tileIds[(owner + 1) % tileIds.length].push(panoId);
  }

  const store = createAreaTileCheckpointStore({ rootDir: root, now: () => timestamp++ });
  store.createCheckpoint({
    jobId: "benchmark-merge",
    plan,
    collectionSettings: {
      strategy: "hybrid",
      crawlingDistanceMeters: 463,
      options: { outdoorOnly: true, searchType: "RPC_PHOTO" },
      filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 0 },
    },
  });
  for (let index = 0; index < plan.tiles.length; index += 1) {
    const ids = tileIds[index];
    store.markTileRunning("benchmark-merge", plan.tiles[index].tileId, { plannedProbeCount: ids.length });
    store.persistTileResult("benchmark-merge", plan.tiles[index].tileId, {
      state: "completed",
      result: {
        successResults: [],
        errorResults: [],
        checkedLocations: ids.length,
        uniquePanoIds: ids,
        coverageQa: { probeSummary: { plannedProbes: ids.length, checkedProbes: ids.length } },
      },
    });
  }

  const rssBefore = process.memoryUsage().rss;
  const started = performance.now();
  const merged = store.mergeTileResults("benchmark-merge");
  const mergeMillis = performance.now() - started;
  const rssAfter = process.memoryUsage().rss;
  const jobRoot = path.join(root, "benchmark-merge");
  const document = JSON.parse(fs.readFileSync(path.join(jobRoot, merged.files.json), "utf8"));
  const txtCount = fs.readFileSync(path.join(jobRoot, merged.files.panoidsTxt), "utf8").trim().split("\n").filter(Boolean).length;
  const manifest = JSON.parse(fs.readFileSync(path.join(jobRoot, merged.files.manifestJson), "utf8"));
  const verification = store.verifyMergedResults("benchmark-merge");
  if (
    document.uniquePanoIds.length !== uniqueCount
    || document.successResults.length !== uniqueCount
    || txtCount !== uniqueCount
    || !verification.valid
  ) {
    throw new Error("merge benchmark produced inconsistent global output counts");
  }

  process.stdout.write(`${JSON.stringify({
    benchmark: "area-tile-global-merge",
    mergeVersion: merged.mergeVersion,
    tileCount: plan.tiles.length,
    tileLocalPanoIds: tileIds.reduce((sum, ids) => sum + ids.length, 0),
    uniquePanoIds: uniqueCount,
    duplicateReferencesRemoved: tileIds.reduce((sum, ids) => sum + ids.length, 0) - uniqueCount,
    mergeMillis: Number(mergeMillis.toFixed(2)),
    outputBytes: manifest.files.reduce((sum, file) => sum + file.bytes, 0),
    rssDeltaBytes: Math.max(0, rssAfter - rssBefore),
    verifiedFiles: verification.fileCount,
  }, null, 2)}\n`);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

function normalizeCount(value) {
  const count = Number(value);
  if (!Number.isSafeInteger(count) || count < 1 || count > 1_000_000) {
    throw new Error("unique panoid count must be an integer between 1 and 1000000");
  }
  return count;
}
