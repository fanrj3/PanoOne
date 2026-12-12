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
import { describe, it } from "node:test";

import {
  AREA_TILE_RESUME_SCHEMA_VERSION,
  AREA_TILE_RESUME_VERSION,
  AreaTileCheckpointError,
  createAreaTileCheckpointStore,
} from "./area-tile-checkpoint-store.js";
import { AreaTileMergeError } from "./area-tile-result-merger.js";
import { planDeterministicPolygonTiles } from "./area-polygon-tiler.js";

const MELBOURNE = [
  { lat: -37.8136, lng: 145.0406 },
  { lat: -37.8136, lng: 145 },
  { lat: -37.84, lng: 145 },
  { lat: -37.84, lng: 145.0406 },
];

const SMALL_AREA = [
  { lat: -37.8136, lng: 145.0406 },
  { lat: -37.8136, lng: 145.0396 },
  { lat: -37.8146, lng: 145.0396 },
  { lat: -37.8146, lng: 145.0406 },
];

const SETTINGS = {
  strategy: "hybrid",
  crawlingDistanceMeters: 463,
  options: { outdoorOnly: true, searchType: "RPC_PHOTO" },
  filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 0 },
};

describe("area tile resume", () => {
  it("resumes every unfinished tile while preserving completed work and historical attempts", () => {
    withCancelledJob("default", ({ root, clock, plan, store, cancelled, partialMerge }) => {
      const completedBefore = clone(cancelled.tiles[0]);
      const retryOutputBefore = clone(cancelled.tiles[1].outputs[0]);
      const sparseFilesBefore = tileStateFiles(root, "resume-default");

      const result = store.resumeUnfinishedTiles("resume-default");
      assert.equal(result.schemaVersion, AREA_TILE_RESUME_SCHEMA_VERSION);
      assert.equal(result.resumeVersion, AREA_TILE_RESUME_VERSION);
      assert.match(result.operationId, /^resume-[a-f0-9]{32}$/);
      assert.equal(result.sourceRevision, cancelled.revision);
      assert.equal(result.targetRevision, cancelled.revision + 1);
      assert.deepEqual(result.repeatedCompletedTileIds, []);
      assert.deepEqual(result.preservedCompletedTileIds, [plan.tiles[0].tileId]);
      assert.deepEqual(result.resumedTileIds, plan.tiles.slice(1).map((tile) => tile.tileId));
      assert.equal(result.checkpoint.state, "running");
      assert.deepEqual(result.checkpoint.tiles[0], completedBefore);

      const retryTile = result.checkpoint.tiles[1];
      assert.equal(retryTile.state, "queued");
      assert.equal(retryTile.attempts, 1);
      assert.deepEqual(retryTile.outputs, [retryOutputBefore]);
      assertResetCounters(retryTile);
      const cancelledWithoutOutput = result.checkpoint.tiles[2];
      assert.equal(cancelledWithoutOutput.state, "queued");
      assert.equal(cancelledWithoutOutput.attempts, 1);
      assert.deepEqual(cancelledWithoutOutput.outputs, []);
      assertResetCounters(cancelledWithoutOutput);
      for (const tile of result.checkpoint.tiles.slice(3)) {
        assert.equal(tile.state, "queued");
        assert.equal(tile.attempts, 0);
        assertResetCounters(tile);
      }

      assert.equal(existsSync(join(root, "resume-default", "resume.intent.json")), false);
      assert.equal(existsSync(join(root, "resume-default", "merges", "latest.json")), false);
      assert.equal(existsSync(join(root, "resume-default", partialMerge.files.manifestJson)), true);
      assert.deepEqual(tileStateFiles(root, "resume-default"), sparseFilesBefore);
      expectMergeCode(() => store.mergeTileResults("resume-default"), "AREA_TILE_MERGE_NOT_READY");

      const running = store.markTileRunning("resume-default", plan.tiles[1].tileId, { plannedProbeCount: 2 });
      assert.equal(running.tiles[1].attempts, 2);
      assert.deepEqual(running.tiles[1].outputs, [retryOutputBefore]);
      const completedRetry = store.persistTileResult("resume-default", plan.tiles[1].tileId, {
        state: "completed",
        result: tileResult({ planned: 2, checked: 2, ids: ["retry-success"] }),
      });
      assert.equal(completedRetry.tiles[1].outputs.length, 2);
      assert.deepEqual(completedRetry.tiles[1].outputs[0], retryOutputBefore);
      assert.deepEqual(completedRetry.tiles[1].outputs.map((output) => output.attempt), [1, 2]);
      assert.equal(createAreaTileCheckpointStore({ rootDir: root, now: clock }).verifyCheckpoint("resume-default").valid, true);
    });
  });

  it("repeats completed tiles only when their IDs are explicitly requested", () => {
    withSmallStore("repeat", ({ root, clock, plan, store }) => {
      store.createCheckpoint({ jobId: "resume-repeat", plan, collectionSettings: SETTINGS });
      completeTile(store, "resume-repeat", plan.tiles[0].tileId, "first-version");
      const completed = store.loadCheckpoint("resume-repeat");
      const firstOutput = clone(completed.tiles[0].outputs[0]);
      const firstMerge = store.mergeTileResults("resume-repeat");

      expectCode(() => store.resumeUnfinishedTiles("resume-repeat"), "AREA_TILE_RESUME_NOTHING_TO_DO");
      const resumed = store.resumeUnfinishedTiles("resume-repeat", {
        repeatCompletedTileIds: [plan.tiles[0].tileId],
      });
      assert.deepEqual(resumed.resumedTileIds, []);
      assert.deepEqual(resumed.repeatedCompletedTileIds, [plan.tiles[0].tileId]);
      assert.deepEqual(resumed.preservedCompletedTileIds, []);
      assert.equal(resumed.checkpoint.state, "running");
      assert.equal(resumed.checkpoint.tiles[0].state, "queued");
      assert.equal(resumed.checkpoint.tiles[0].attempts, 1);
      assert.deepEqual(resumed.checkpoint.tiles[0].outputs, [firstOutput]);
      assert.equal(existsSync(join(root, "resume-repeat", "merges", "latest.json")), false);

      store.markTileRunning("resume-repeat", plan.tiles[0].tileId, { plannedProbeCount: 1 });
      const second = store.persistTileResult("resume-repeat", plan.tiles[0].tileId, {
        state: "completed",
        result: tileResult({ planned: 1, checked: 1, ids: ["second-version"] }),
      });
      assert.equal(second.state, "completed");
      assert.equal(second.tiles[0].attempts, 2);
      assert.deepEqual(second.tiles[0].outputs.map((output) => output.attempt), [1, 2]);
      assert.deepEqual(second.tiles[0].outputs[0], firstOutput);
      const secondMerge = createAreaTileCheckpointStore({ rootDir: root, now: clock }).mergeTileResults("resume-repeat");
      assert.notEqual(secondMerge.mergeId, firstMerge.mergeId);
      assert.equal(existsSync(join(root, "resume-repeat", firstMerge.files.manifestJson)), true);
      assert.deepEqual(
        JSON.parse(readFileSync(join(root, "resume-repeat", secondMerge.files.json), "utf8")).uniquePanoIds,
        ["second-version"],
      );
    });
  });

  it("can cancel a resumed queue and resume it again without consuming an attempt", () => {
    withCancelledJob("resume-cancel-resume", ({ plan, store }) => {
      const first = store.resumeUnfinishedTiles("resume-resume-cancel-resume");
      const historical = clone(first.checkpoint.tiles[1].outputs);
      const attempts = first.checkpoint.tiles[1].attempts;
      const cancelledAgain = store.cancelCheckpoint("resume-resume-cancel-resume");
      assert.equal(cancelledAgain.state, "cancelled");
      assert.equal(cancelledAgain.tiles[1].state, "queued");
      assert.equal(cancelledAgain.tiles[1].attempts, attempts);
      assert.deepEqual(cancelledAgain.tiles[1].outputs, historical);

      const second = store.resumeUnfinishedTiles("resume-resume-cancel-resume");
      assert.equal(second.checkpoint.state, "running");
      assert.deepEqual(second.preservedCompletedTileIds, [plan.tiles[0].tileId]);
      assert.equal(second.checkpoint.tiles[1].state, "queued");
      assert.equal(second.checkpoint.tiles[1].attempts, attempts);
      assert.deepEqual(second.checkpoint.tiles[1].outputs, historical);
      assert.notEqual(second.operationId, first.operationId);
    });
  });

  it("rejects nonterminal jobs, implicit completed repeats, and malformed selections", () => {
    withSmallStore("selection", ({ plan, store }) => {
      store.createCheckpoint({ jobId: "resume-selection", plan, collectionSettings: SETTINGS });
      expectCode(() => store.resumeUnfinishedTiles("resume-selection"), "AREA_TILE_RESUME_NOT_TERMINAL");
      store.markTileRunning("resume-selection", plan.tiles[0].tileId, { plannedProbeCount: 1 });
      expectCode(() => store.resumeUnfinishedTiles("resume-selection"), "AREA_TILE_RESUME_NOT_TERMINAL");
      store.persistTileResult("resume-selection", plan.tiles[0].tileId, {
        state: "completed",
        result: tileResult({ planned: 1, checked: 1, ids: ["selection-pano"] }),
      });
      expectCode(
        () => store.resumeUnfinishedTiles("resume-selection", { repeatCompletedTileIds: ["unknown-tile"] }),
        "AREA_TILE_RESUME_SELECTION_INVALID",
      );
      expectCode(
        () => store.resumeUnfinishedTiles("resume-selection", {
          repeatCompletedTileIds: [plan.tiles[0].tileId, plan.tiles[0].tileId],
        }),
        "AREA_TILE_RESUME_SELECTION_INVALID",
      );
      expectCode(
        () => store.resumeUnfinishedTiles("resume-selection", { unfinishedTileIds: [] }),
        "AREA_TILE_RESUME_SELECTION_INVALID",
      );
      expectCode(
        () => store.resumeUnfinishedTiles("resume-selection", null),
        "AREA_TILE_RESUME_SELECTION_INVALID",
      );
      assert.throws(
        () => createAreaTileCheckpointStore({ rootDir: tmpdir(), resumeFaultInjector: "invalid" }),
        (error) => error instanceof AreaTileCheckpointError && error.code === "AREA_TILE_CHECKPOINT_CONFIG_INVALID",
      );
    });

    withCancelledJob("noncompleted-repeat", ({ plan, store }) => {
      expectCode(
        () => store.resumeUnfinishedTiles("resume-noncompleted-repeat", {
          repeatCompletedTileIds: [plan.tiles[1].tileId],
        }),
        "AREA_TILE_RESUME_SELECTION_INVALID",
      );
    });
  });

  for (const phase of [
    "intent-persisted",
    "tile-reset-persisted",
    "parent-committed",
    "merge-pointer-invalidated",
  ]) {
    it(`recovers a durable resume interrupted after ${phase}`, () => {
      withCancelledJob(`crash-${phase}`, ({ root, clock, plan, cancelled, partialMerge }) => {
        let injected = false;
        const crashingStore = createAreaTileCheckpointStore({
          rootDir: root,
          now: clock,
          resumeFaultInjector(currentPhase) {
            if (!injected && currentPhase === phase) {
              injected = true;
              throw new Error(`simulated resume crash after ${phase}`);
            }
          },
        });
        assert.throws(
          () => crashingStore.resumeUnfinishedTiles(`resume-crash-${phase}`),
          new RegExp(`simulated resume crash after ${phase}`),
        );
        assert.equal(injected, true);
        assert.equal(existsSync(join(root, `resume-crash-${phase}`, "resume.intent.json")), true);

        const recoveredStore = createAreaTileCheckpointStore({ rootDir: root, now: clock });
        const recovered = recoveredStore.loadCheckpoint(`resume-crash-${phase}`);
        assert.equal(recovered.state, "running");
        assert.equal(recovered.revision, cancelled.revision + 1);
        assert.equal(recovered.tiles[0].state, "completed");
        assert.deepEqual(recovered.tiles.slice(1).map((tile) => tile.state), Array(plan.tiles.length - 1).fill("queued"));
        assert.equal(existsSync(join(root, `resume-crash-${phase}`, "resume.intent.json")), false);
        assert.equal(existsSync(join(root, `resume-crash-${phase}`, "merges", "latest.json")), false);
        assert.equal(existsSync(join(root, `resume-crash-${phase}`, partialMerge.files.manifestJson)), true);
        assert.equal(recoveredStore.verifyCheckpoint(`resume-crash-${phase}`).valid, true);
        assert.deepEqual(temporaryFiles(join(root, `resume-crash-${phase}`)), []);
      });
    });
  }

  it("fails closed on corrupted or forged resume intents", () => {
    for (const variant of ["unknown-field", "operation-id"]) {
      withCancelledJob(`corrupt-${variant}`, ({ root, clock, cancelled }) => {
        const jobId = `resume-corrupt-${variant}`;
        const crashingStore = createAreaTileCheckpointStore({
          rootDir: root,
          now: clock,
          resumeFaultInjector(phase) {
            if (phase === "intent-persisted") throw new Error("stop after intent");
          },
        });
        assert.throws(() => crashingStore.resumeUnfinishedTiles(jobId), /stop after intent/);
        const intentPath = join(root, jobId, "resume.intent.json");
        const intent = JSON.parse(readFileSync(intentPath, "utf8"));
        if (variant === "unknown-field") intent.untrusted = true;
        else intent.operationId = "resume-00000000000000000000000000000000";
        writeFileSync(intentPath, `${JSON.stringify(intent, null, 2)}\n`, "utf8");

        expectCode(
          () => createAreaTileCheckpointStore({ rootDir: root, now: clock }).loadCheckpoint(jobId),
          "AREA_TILE_RESUME_INTENT_INVALID",
        );
        const parent = JSON.parse(readFileSync(join(root, jobId, "checkpoint.json"), "utf8"));
        assert.equal(parent.state, "cancelled");
        assert.equal(parent.revision, cancelled.revision);
      });
    }
  });

  it("requires sparse state files for resumed queued tiles with attempt history", () => {
    withCancelledJob("missing-state", ({ root, clock, plan, store }) => {
      store.resumeUnfinishedTiles("resume-missing-state");
      unlinkSync(join(root, "resume-missing-state", "tiles", `${plan.tiles[1].tileId}.checkpoint.json`));
      expectCode(
        () => createAreaTileCheckpointStore({ rootDir: root, now: clock }).loadCheckpoint("resume-missing-state"),
        "AREA_TILE_STATE_MISSING",
      );
    });
  });

  it("retains the resume intent when target-revision sparse verification fails", () => {
    withCancelledJob("target-missing-state", ({ root, clock, plan }) => {
      let injected = false;
      const crashingStore = createAreaTileCheckpointStore({
        rootDir: root,
        now: clock,
        resumeFaultInjector(phase) {
          if (!injected && phase === "parent-committed") {
            injected = true;
            throw new Error("stop after target parent");
          }
        },
      });
      assert.throws(() => crashingStore.resumeUnfinishedTiles("resume-target-missing-state"), /stop after target parent/);
      const intentPath = join(root, "resume-target-missing-state", "resume.intent.json");
      assert.equal(existsSync(intentPath), true);
      unlinkSync(join(root, "resume-target-missing-state", "tiles", `${plan.tiles[1].tileId}.checkpoint.json`));
      expectCode(
        () => createAreaTileCheckpointStore({ rootDir: root, now: clock }).loadCheckpoint("resume-target-missing-state"),
        "AREA_TILE_STATE_MISSING",
      );
      assert.equal(existsSync(intentPath), true);
    });
  });

  it("resumes a 10,000-tile checkpoint without materializing untouched sparse tile files", () => {
    const root = mkdtempSync(join(tmpdir(), "panoon-tile-resume-scale-"));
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
      store.createCheckpoint({ jobId: "resume-scale", plan, collectionSettings: SETTINGS });
      store.markTileRunning("resume-scale", plan.tiles[0].tileId, { plannedProbeCount: 1 });
      store.cancelCheckpoint("resume-scale");
      const started = performance.now();
      const result = store.resumeUnfinishedTiles("resume-scale");
      const elapsedMillis = performance.now() - started;
      assert.equal(result.resumedTileIds.length, 10_000);
      assert.equal(result.checkpoint.summary.queuedTiles, 10_000);
      assert.equal(result.checkpoint.state, "running");
      assert.equal(tileStateFiles(root, "resume-scale").length, 1);
      assert.equal(createAreaTileCheckpointStore({ rootDir: root, now: clock }).verifyCheckpoint("resume-scale").valid, true);
      assert.ok(elapsedMillis < 15_000, `10,000-tile resume took ${elapsedMillis.toFixed(1)} ms`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function withCancelledJob(label, run) {
  const root = mkdtempSync(join(tmpdir(), `panoon-tile-resume-${label}-`));
  const clock = monotonicClock();
  const plan = planDeterministicPolygonTiles({ boundsCoordinates: MELBOURNE, targetTileSizeMeters: 1_500 });
  const jobId = `resume-${label}`;
  const store = createAreaTileCheckpointStore({ rootDir: root, now: clock });
  try {
    store.createCheckpoint({ jobId, plan, collectionSettings: SETTINGS });
    completeTile(store, jobId, plan.tiles[0].tileId, "completed-pano");
    store.markTileRunning(jobId, plan.tiles[1].tileId, { plannedProbeCount: 2 });
    store.persistTileResult(jobId, plan.tiles[1].tileId, {
      state: "needs-retry",
      error: "transient-timeout",
      result: tileResult({ planned: 2, checked: 1, ids: ["partial-pano"] }),
    });
    store.markTileRunning(jobId, plan.tiles[2].tileId, { plannedProbeCount: 3 });
    const cancelled = store.cancelCheckpoint(jobId);
    const partialMerge = store.mergeTileResults(jobId);
    run({ root, clock, plan, store, cancelled, partialMerge });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function withSmallStore(label, run) {
  const root = mkdtempSync(join(tmpdir(), `panoon-tile-resume-${label}-`));
  const clock = monotonicClock();
  const plan = planDeterministicPolygonTiles({ boundsCoordinates: SMALL_AREA, targetTileSizeMeters: 2_000 });
  assert.equal(plan.tiles.length, 1);
  const store = createAreaTileCheckpointStore({ rootDir: root, now: clock });
  try {
    run({ root, clock, plan, store });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function completeTile(store, jobId, tileId, panoId) {
  store.markTileRunning(jobId, tileId, { plannedProbeCount: 1 });
  return store.persistTileResult(jobId, tileId, {
    state: "completed",
    result: tileResult({ planned: 1, checked: 1, ids: [panoId] }),
  });
}

function tileResult({ planned, checked, ids }) {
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
    coverageQa: { probeSummary: { plannedProbes: planned, checkedProbes: checked } },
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

function temporaryFiles(root) {
  const output = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.name.endsWith(".tmp")) output.push(path);
    }
  };
  visit(root);
  return output;
}

function monotonicClock() {
  let timestamp = 2_200_000_000_000;
  return () => timestamp++;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function expectCode(run, code) {
  assert.throws(
    run,
    (error) => error instanceof AreaTileCheckpointError
      && error.code === code
      && error.message.startsWith(`${code}:`),
  );
}

function expectMergeCode(run, code) {
  assert.throws(
    run,
    (error) => error instanceof AreaTileMergeError
      && error.code === code
      && error.message.startsWith(`${code}:`),
  );
}
