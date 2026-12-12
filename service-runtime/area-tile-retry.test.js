import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";

import {
  AREA_GAP_CLASSIFICATION_SCHEMA_VERSION,
  AREA_GAP_CLASSIFIER_VERSION,
} from "../plugins/panoone.gsv/collector/gap-classifier.mjs";
import { AREA_COVERAGE_QA_SCHEMA_VERSION } from "../plugins/panoone.gsv/collector/coverage-qa.mjs";
import { planDeterministicPolygonTiles } from "./area-polygon-tiler.js";
import {
  AREA_TILE_RETRY_SCHEMA_VERSION,
  AREA_TILE_RETRY_VERSION,
  createAreaTileCheckpointStore,
} from "./area-tile-checkpoint-store.js";

const MELBOURNE = [
  { lat: -37.8136, lng: 145.0406 },
  { lat: -37.8136, lng: 145 },
  { lat: -37.84, lng: 145 },
  { lat: -37.84, lng: 145.0406 },
];
const SMALL_AREA = [
  { lat: -37.82, lng: 145.01 },
  { lat: -37.82, lng: 145 },
  { lat: -37.83, lng: 145 },
  { lat: -37.83, lng: 145.01 },
];
const SETTINGS = {
  strategy: "hybrid",
  crawlingDistanceMeters: 463,
  options: { outdoorOnly: true, searchType: "RPC_PHOTO" },
  filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 0 },
};

describe("area tile failed and low-confidence retry", () => {
  it("requeues only classifier-authoritative completed candidates and preserves healthy tiles", () => {
    withStore("completed-quality", ({ root, plan, store }) => {
      const jobId = "retry-completed-quality";
      store.createCheckpoint({ jobId, plan, collectionSettings: SETTINGS });
      plan.tiles.forEach((tile, index) => {
        const categories = index === 1
          ? ["probes-failed"]
          : index === 2
            ? ["low-confidence-gap"]
            : index === 3
              ? ["probes-failed", "low-confidence-gap"]
              : ["covered"];
        completeTile(store, jobId, tile.tileId, `before-${index}`, categories);
      });
      const terminal = store.loadCheckpoint(jobId);
      const healthyBefore = clone(terminal.tiles[0]);
      const candidateOutputs = terminal.tiles.slice(1, 4).map((tile) => clone(tile.outputs[0]));
      const firstMerge = store.mergeTileResults(jobId);

      const retried = store.retryFailedOrLowConfidenceTiles(jobId);
      assert.equal(retried.schemaVersion, AREA_TILE_RETRY_SCHEMA_VERSION);
      assert.equal(retried.retryVersion, AREA_TILE_RETRY_VERSION);
      assert.match(retried.operationId, /^retry-[a-f0-9]{32}$/);
      assert.deepEqual(retried.resumedUnfinishedTileIds, []);
      assert.deepEqual(retried.repeatedCompletedTileIds, plan.tiles.slice(1, 4).map((tile) => tile.tileId));
      assert.deepEqual(
        retried.preservedCompletedTileIds,
        [plan.tiles[0], ...plan.tiles.slice(4)].map((tile) => tile.tileId),
      );
      assert.deepEqual(retried.retryTiles.map((tile) => tile.reasonCodes), [
        ["qa-probes-failed"],
        ["qa-low-confidence-gap"],
        ["qa-probes-failed", "qa-low-confidence-gap"],
      ]);
      assert.deepEqual(retried.retryTiles.map((tile) => [tile.failedCellCount, tile.lowConfidenceCellCount]), [
        [1, 0],
        [0, 1],
        [1, 1],
      ]);
      assert.deepEqual(retried.checkpoint.tiles[0], healthyBefore);
      retried.checkpoint.tiles.slice(1, 4).forEach((tile, index) => {
        assert.equal(tile.state, "queued");
        assert.equal(tile.attempts, 1);
        assert.deepEqual(tile.outputs, [candidateOutputs[index]]);
        assertResetCounters(tile);
      });
      assert.equal(existsSync(join(root, jobId, "retry.intent.json")), false);
      assert.equal(existsSync(join(root, jobId, "merges", "latest.json")), false);
      assert.equal(existsSync(join(root, jobId, firstMerge.files.manifestJson)), true);

      for (const [offset, tile] of plan.tiles.slice(1, 4).entries()) {
        store.markTileRunning(jobId, tile.tileId, { plannedProbeCount: 1 });
        store.persistTileResult(jobId, tile.tileId, {
          state: "completed",
          result: tileResult({ planned: 1, checked: 1, ids: [`after-${offset + 1}`], categories: ["covered"] }),
        });
      }
      const completed = store.loadCheckpoint(jobId);
      assert.equal(completed.state, "completed");
      completed.tiles.slice(1, 4).forEach((tile, index) => {
        assert.equal(tile.attempts, 2);
        assert.deepEqual(tile.outputs.map((output) => output.attempt), [1, 2]);
        assert.deepEqual(tile.outputs[0], candidateOutputs[index]);
      });
      const secondMerge = store.mergeTileResults(jobId);
      assert.notEqual(secondMerge.mergeId, firstMerge.mergeId);
      assert.equal(store.verifyCheckpoint(jobId).valid, true);
    });
  });

  it("retries failed tiles while carrying every other unfinished tile into the reopened job", () => {
    withPreparedCancelledJob("companions", ({ root, plan, store, jobId, cleanBefore, historicalMerge }) => {
      const result = store.retryFailedOrLowConfidenceTiles(jobId);
      assert.equal(result.checkpoint.state, "running");
      assert.deepEqual(result.checkpoint.tiles[0], cleanBefore);
      assert.deepEqual(result.preservedCompletedTileIds, [plan.tiles[0].tileId]);
      assert.deepEqual(result.repeatedCompletedTileIds, [plan.tiles[1].tileId]);
      assert.deepEqual(
        result.resumedUnfinishedTileIds,
        plan.tiles.slice(2).map((tile) => tile.tileId),
      );
      assert.deepEqual(result.retryTiles.map((tile) => tile.tileId), [plan.tiles[1].tileId, plan.tiles[2].tileId]);
      assert.deepEqual(result.retryTiles[0].reasonCodes, ["qa-low-confidence-gap"]);
      assert.deepEqual(result.retryTiles[1].reasonCodes, ["tile-state-needs-retry"]);
      assert.equal(result.checkpoint.tiles.slice(1).every((tile) => tile.state === "queued"), true);
      assert.equal(result.checkpoint.summary.queuedTiles, plan.tiles.length - 1);
      assert.equal(result.checkpoint.summary.completedTiles, 1);
      assert.equal(existsSync(join(root, jobId, "merges", "latest.json")), false);
      assert.equal(existsSync(join(root, jobId, historicalMerge.files.manifestJson)), true);
    });
  });

  it("can be cancelled and selected again before workers start without consuming attempts", () => {
    withPreparedCancelledJob("cancel-repeat", ({ plan, store, jobId }) => {
      const first = store.retryFailedOrLowConfidenceTiles(jobId);
      const attempts = first.checkpoint.tiles.map((tile) => tile.attempts);
      const outputs = first.checkpoint.tiles.map((tile) => clone(tile.outputs));
      const cancelled = store.cancelCheckpoint(jobId);
      assert.equal(cancelled.state, "cancelled");

      const second = store.retryFailedOrLowConfidenceTiles(jobId);
      assert.deepEqual(second.checkpoint.tiles.map((tile) => tile.attempts), attempts);
      assert.deepEqual(second.checkpoint.tiles.map((tile) => tile.outputs), outputs);
      assert.deepEqual(second.repeatedCompletedTileIds, []);
      assert.deepEqual(second.retryTiles.map((tile) => tile.tileId), [plan.tiles[1].tileId, plan.tiles[2].tileId]);
      assert.deepEqual(second.retryTiles[1].reasonCodes, ["latest-output-needs-retry"]);
      assert.equal(second.checkpoint.tiles.slice(1).every((tile) => tile.state === "queued"), true);
    });
  });

  it("rejects nonterminal jobs, unsupported options, and terminal jobs without relevant candidates", () => {
    withSmallStore("selection", ({ root, plan, store }) => {
      store.createCheckpoint({ jobId: "retry-running", plan, collectionSettings: SETTINGS });
      expectCode(() => store.retryFailedOrLowConfidenceTiles("retry-running"), "AREA_TILE_RETRY_NOT_TERMINAL");

      store.createCheckpoint({ jobId: "retry-clean", plan, collectionSettings: SETTINGS });
      completeTile(store, "retry-clean", plan.tiles[0].tileId, "clean", ["covered"]);
      expectCode(() => store.retryFailedOrLowConfidenceTiles("retry-clean"), "AREA_TILE_RETRY_NOTHING_TO_DO");

      store.createCheckpoint({ jobId: "retry-other-category", plan, collectionSettings: SETTINGS });
      completeTile(store, "retry-other-category", plan.tiles[0].tileId, "planned-gap", ["no-probes-planned"]);
      expectCode(
        () => store.retryFailedOrLowConfidenceTiles("retry-other-category"),
        "AREA_TILE_RETRY_NOTHING_TO_DO",
      );

      store.createCheckpoint({ jobId: "retry-options", plan, collectionSettings: SETTINGS });
      completeTile(store, "retry-options", plan.tiles[0].tileId, "candidate", ["low-confidence-gap"]);
      expectCode(
        () => store.retryFailedOrLowConfidenceTiles("retry-options", { tileIds: [plan.tiles[0].tileId] }),
        "AREA_TILE_RETRY_SELECTION_INVALID",
      );
      expectCode(
        () => store.retryFailedOrLowConfidenceTiles("retry-options", null),
        "AREA_TILE_RETRY_SELECTION_INVALID",
      );
      expectCode(
        () => createAreaTileCheckpointStore({ rootDir: root, retryFaultInjector: "invalid" }),
        "AREA_TILE_CHECKPOINT_CONFIG_INVALID",
      );
    });
  });

  it("fails closed when classifier evidence is unsupported, duplicated, or internally inconsistent", () => {
    withSmallStore("evidence", ({ plan, store }) => {
      const cases = [
        {
          jobId: "retry-bad-summary",
          mutate(result) {
            result.coverageQa.gapClassification.summary.retryRecommendedCells = 2;
          },
        },
        {
          jobId: "retry-bad-version",
          mutate(result) {
            result.coverageQa.gapClassification.classifierVersion = "future-classifier";
          },
        },
        {
          jobId: "retry-bad-category",
          mutate(result) {
            result.coverageQa.gapClassification.cells[0].category = "future-gap";
          },
        },
        {
          jobId: "retry-duplicate-cell",
          mutate(result) {
            result.coverageQa.gapClassification.cells.push({
              ...result.coverageQa.gapClassification.cells[0],
            });
            result.coverageQa.gapClassification.summary.retryRecommendedCells = 2;
          },
        },
      ];
      for (const testCase of cases) {
        store.createCheckpoint({ jobId: testCase.jobId, plan, collectionSettings: SETTINGS });
        store.markTileRunning(testCase.jobId, plan.tiles[0].tileId, { plannedProbeCount: 1 });
        const result = tileResult({
          planned: 1,
          checked: 1,
          ids: [testCase.jobId],
          categories: ["low-confidence-gap"],
        });
        testCase.mutate(result);
        store.persistTileResult(testCase.jobId, plan.tiles[0].tileId, { state: "completed", result });
        expectCode(
          () => store.retryFailedOrLowConfidenceTiles(testCase.jobId),
          "AREA_TILE_RETRY_EVIDENCE_INVALID",
        );
      }
    });
  });

  for (const phase of [
    "intent-persisted",
    "tile-reset-persisted",
    "parent-committed",
    "merge-pointer-invalidated",
  ]) {
    it(`recovers a durable retry interrupted after ${phase}`, () => {
      const root = mkdtempSync(join(tmpdir(), `panoon-tile-retry-crash-${phase}-`));
      const clock = monotonicClock();
      try {
        const prepared = prepareCancelledJob(root, clock, `retry-crash-${phase}`);
        let injected = false;
        const crashingStore = createAreaTileCheckpointStore({
          rootDir: root,
          now: clock,
          retryFaultInjector(currentPhase) {
            if (!injected && currentPhase === phase) {
              injected = true;
              throw new Error(`stop after ${phase}`);
            }
          },
        });
        assert.throws(
          () => crashingStore.retryFailedOrLowConfidenceTiles(prepared.jobId),
          new RegExp(`stop after ${phase}`),
        );
        assert.equal(injected, true);
        const intentPath = join(root, prepared.jobId, "retry.intent.json");
        assert.equal(existsSync(intentPath), true);
        const intent = JSON.parse(readFileSync(intentPath, "utf8"));
        const recovered = createAreaTileCheckpointStore({ rootDir: root, now: clock }).loadCheckpoint(prepared.jobId);
        assert.equal(recovered.revision, intent.targetRevision);
        assert.equal(recovered.state, "running");
        assert.deepEqual(recovered.tiles[0], prepared.cleanBefore);
        assert.equal(recovered.tiles.slice(1).every((tile) => tile.state === "queued"), true);
        assert.equal(existsSync(intentPath), false);
        assert.equal(existsSync(join(root, prepared.jobId, "merges", "latest.json")), false);
        assert.equal(existsSync(join(root, prepared.jobId, prepared.historicalMerge.files.manifestJson)), true);
        assert.equal(createAreaTileCheckpointStore({ rootDir: root, now: clock }).verifyCheckpoint(prepared.jobId).valid, true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  it("rejects forged retry intents and simultaneous resume/retry transitions", () => {
    for (const mode of ["forged", "conflict"]) {
      const root = mkdtempSync(join(tmpdir(), `panoon-tile-retry-${mode}-`));
      const clock = monotonicClock();
      try {
        const prepared = prepareCancelledJob(root, clock, `retry-${mode}`);
        const crashingStore = createAreaTileCheckpointStore({
          rootDir: root,
          now: clock,
          retryFaultInjector(phase) {
            if (phase === "intent-persisted") throw new Error("stop after intent");
          },
        });
        assert.throws(() => crashingStore.retryFailedOrLowConfidenceTiles(prepared.jobId), /stop after intent/);
        const intentPath = join(root, prepared.jobId, "retry.intent.json");
        if (mode === "forged") {
          const intent = JSON.parse(readFileSync(intentPath, "utf8"));
          intent.tiles[0].reasonCodes = ["qa-probes-failed"];
          writeFileSync(intentPath, `${JSON.stringify(intent, null, 2)}\n`, "utf8");
          expectCode(
            () => createAreaTileCheckpointStore({ rootDir: root, now: clock }).loadCheckpoint(prepared.jobId),
            "AREA_TILE_RETRY_INTENT_INVALID",
          );
        } else {
          writeFileSync(join(root, prepared.jobId, "resume.intent.json"), "{}\n", "utf8");
          expectCode(
            () => createAreaTileCheckpointStore({ rootDir: root, now: clock }).loadCheckpoint(prepared.jobId),
            "AREA_TILE_TRANSITION_CONFLICT",
          );
        }
        assert.equal(existsSync(intentPath), true);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it("retains the retry intent when target-revision sparse history is missing", () => {
    const root = mkdtempSync(join(tmpdir(), "panoon-tile-retry-missing-state-"));
    const clock = monotonicClock();
    try {
      const prepared = prepareCancelledJob(root, clock, "retry-missing-state");
      const crashingStore = createAreaTileCheckpointStore({
        rootDir: root,
        now: clock,
        retryFaultInjector(phase) {
          if (phase === "parent-committed") throw new Error("stop after target parent");
        },
      });
      assert.throws(
        () => crashingStore.retryFailedOrLowConfidenceTiles(prepared.jobId),
        /stop after target parent/,
      );
      const intentPath = join(root, prepared.jobId, "retry.intent.json");
      assert.equal(existsSync(intentPath), true);
      unlinkSync(join(root, prepared.jobId, "tiles", `${prepared.plan.tiles[1].tileId}.checkpoint.json`));
      expectCode(
        () => createAreaTileCheckpointStore({ rootDir: root, now: clock }).loadCheckpoint(prepared.jobId),
        "AREA_TILE_STATE_MISSING",
      );
      assert.equal(existsSync(intentPath), true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("retries one failed tile in a 10,000-tile checkpoint without materializing untouched sparse states", () => {
    const root = mkdtempSync(join(tmpdir(), "panoon-tile-retry-scale-"));
    const clock = monotonicClock();
    try {
      const plan = planDeterministicPolygonTiles({
        boundsCoordinates: [
          { lat: 0, lng: 0 },
          { lat: 0, lng: 0.224 },
          { lat: 0.224, lng: 0.224 },
          { lat: 0.224, lng: 0 },
        ],
        targetTileSizeMeters: 250,
      });
      assert.equal(plan.tiles.length, 10_000);
      const store = createAreaTileCheckpointStore({ rootDir: root, now: clock });
      const jobId = "retry-scale";
      store.createCheckpoint({ jobId, plan, collectionSettings: SETTINGS });
      store.markTileRunning(jobId, plan.tiles[0].tileId, { plannedProbeCount: 1 });
      store.persistTileResult(jobId, plan.tiles[0].tileId, {
        state: "needs-retry",
        result: tileResult({ planned: 1, checked: 1, ids: [], categories: null }),
      });
      store.cancelCheckpoint(jobId);
      const started = performance.now();
      const result = store.retryFailedOrLowConfidenceTiles(jobId);
      const elapsedMillis = performance.now() - started;
      assert.equal(result.retryTiles.length, 1);
      assert.equal(result.retryTiles[0].tileId, plan.tiles[0].tileId);
      assert.equal(result.resumedUnfinishedTileIds.length, 10_000);
      assert.equal(result.checkpoint.summary.queuedTiles, 10_000);
      assert.equal(tileStateFiles(root, jobId).length, 1);
      assert.equal(createAreaTileCheckpointStore({ rootDir: root, now: clock }).verifyCheckpoint(jobId).valid, true);
      assert.ok(elapsedMillis < 15_000, `10,000-tile retry selection took ${elapsedMillis.toFixed(1)} ms`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function withPreparedCancelledJob(label, run) {
  const root = mkdtempSync(join(tmpdir(), `panoon-tile-retry-${label}-`));
  const clock = monotonicClock();
  try {
    run({ ...prepareCancelledJob(root, clock, `retry-${label}`), root });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function prepareCancelledJob(root, clock, jobId) {
  const plan = planDeterministicPolygonTiles({ boundsCoordinates: MELBOURNE, targetTileSizeMeters: 1_500 });
  assert.ok(plan.tiles.length >= 5);
  const store = createAreaTileCheckpointStore({ rootDir: root, now: clock });
  store.createCheckpoint({ jobId, plan, collectionSettings: SETTINGS });
  completeTile(store, jobId, plan.tiles[0].tileId, "healthy", ["covered"]);
  completeTile(store, jobId, plan.tiles[1].tileId, "quality-gap", ["low-confidence-gap"]);
  store.markTileRunning(jobId, plan.tiles[2].tileId, { plannedProbeCount: 2 });
  store.persistTileResult(jobId, plan.tiles[2].tileId, {
    state: "needs-retry",
    error: "transient-timeout",
    result: tileResult({ planned: 2, checked: 1, ids: ["partial"], categories: null }),
  });
  store.markTileRunning(jobId, plan.tiles[3].tileId, { plannedProbeCount: 3 });
  const cancelled = store.cancelCheckpoint(jobId);
  const historicalMerge = store.mergeTileResults(jobId);
  return {
    root,
    clock,
    plan,
    store,
    jobId,
    cancelled,
    cleanBefore: clone(cancelled.tiles[0]),
    historicalMerge,
  };
}

function withStore(label, run) {
  const root = mkdtempSync(join(tmpdir(), `panoon-tile-retry-${label}-`));
  const clock = monotonicClock();
  const plan = planDeterministicPolygonTiles({ boundsCoordinates: MELBOURNE, targetTileSizeMeters: 1_500 });
  try {
    run({ root, clock, plan, store: createAreaTileCheckpointStore({ rootDir: root, now: clock }) });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function withSmallStore(label, run) {
  const root = mkdtempSync(join(tmpdir(), `panoon-tile-retry-${label}-`));
  const clock = monotonicClock();
  const plan = planDeterministicPolygonTiles({ boundsCoordinates: SMALL_AREA, targetTileSizeMeters: 2_000 });
  assert.equal(plan.tiles.length, 1);
  try {
    run({ root, clock, plan, store: createAreaTileCheckpointStore({ rootDir: root, now: clock }) });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function completeTile(store, jobId, tileId, panoId, categories) {
  store.markTileRunning(jobId, tileId, { plannedProbeCount: 1 });
  return store.persistTileResult(jobId, tileId, {
    state: "completed",
    result: tileResult({ planned: 1, checked: 1, ids: [panoId], categories }),
  });
}

function tileResult({ planned, checked, ids, categories }) {
  const coverageQa = categories === null
    ? { probeSummary: { plannedProbes: planned, checkedProbes: checked } }
    : qualityCoverageQa(planned, checked, categories);
  return {
    successResults: ids.map((panoId, index) => ({
      panoId,
      location: { lat: -37.82 - index * 0.001, lng: 145.01 + index * 0.001 },
      date: { year: 2024, month: 1, day: 2 },
      copyright: "Google",
      error: false,
    })),
    errorResults: [],
    checkedLocations: checked,
    uniquePanoIds: ids,
    coverageQa,
  };
}

function qualityCoverageQa(planned, checked, categories) {
  const cells = categories.map((category, index) => ({
    cellId: `r0-c${index}`,
    category,
    retryRecommended: [
      "no-probes-planned",
      "unprocessed",
      "probes-failed",
      "low-confidence-gap",
    ].includes(category),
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

function assertResetCounters(tile) {
  assert.equal(tile.plannedProbeCount, 0);
  assert.equal(tile.checkedProbeCount, 0);
  assert.equal(tile.uniquePanoIdCount, 0);
  assert.equal(tile.startedAtMillis, null);
  assert.equal(tile.finishedAtMillis, null);
  assert.equal(tile.lastError, "");
}

function tileStateFiles(root, jobId) {
  return readdirSync(join(root, jobId, "tiles"))
    .filter((name) => name.endsWith(".checkpoint.json"))
    .sort();
}

function expectCode(action, code) {
  assert.throws(action, (error) => {
    assert.equal(error?.code, code);
    return true;
  });
}

function monotonicClock() {
  let value = 2_400_000_000_000;
  return () => value++;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}
