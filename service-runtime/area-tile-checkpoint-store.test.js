import assert from "node:assert/strict";
import crypto from "node:crypto";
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

import { planDeterministicPolygonTiles } from "./area-polygon-tiler.js";
import {
  AREA_TILE_CHECKPOINT_SCHEMA_VERSION,
  AREA_TILE_CHECKPOINT_STORE_VERSION,
  AREA_TILE_PARTIAL_RESULT_SCHEMA_VERSION,
  AREA_TILE_PARTIAL_RESULT_VERSION,
  AreaTileCheckpointError,
  createAreaTileCheckpointStore,
} from "./area-tile-checkpoint-store.js";

const MELBOURNE = [
  { lat: -37.8136, lng: 145.0406 },
  { lat: -37.8136, lng: 145 },
  { lat: -37.84, lng: 145 },
  { lat: -37.84, lng: 145.0406 },
];

const COLLECTION_SETTINGS = {
  strategy: "dense-rpc-grid",
  crawlingDistanceMeters: 463,
  options: { outdoorOnly: true, searchType: "SVV_TILE_RPC_PHOTO" },
  filters: { date: { from: "2020-01", to: "2025-12" }, copyright: "Google", sampleSize: 0 },
};

describe("area tile checkpoint store", () => {
  it("creates an immutable canonical checkpoint with relocatable queued tiles", () => {
    withStore("create", ({ root, store, plan, nextStore }) => {
      const checkpoint = store.createCheckpoint({
        jobId: "area-city-001",
        plan,
        collectionSettings: { ...COLLECTION_SETTINGS, serverUrl: "must-not-persist" },
      });
      const checkpointPath = join(root, "area-city-001", "checkpoint.json");
      const serialized = readFileSync(checkpointPath, "utf8");

      assert.equal(checkpoint.schemaVersion, AREA_TILE_CHECKPOINT_SCHEMA_VERSION);
      assert.equal(checkpoint.storeVersion, AREA_TILE_CHECKPOINT_STORE_VERSION);
      assert.equal(checkpoint.taskType, "area-tile-harvest");
      assert.equal(checkpoint.state, "queued");
      assert.equal(checkpoint.revision, 1);
      assert.equal(checkpoint.plan.planId, plan.planId);
      assert.equal(checkpoint.plan.tiles, undefined);
      assert.equal(checkpoint.tiles.length, plan.tiles.length);
      assert.deepEqual(checkpoint.tiles.map((tile) => tile.state), Array(plan.tiles.length).fill("queued"));
      assert.equal(checkpoint.summary.queuedTiles, plan.tiles.length);
      assert.equal(checkpoint.summary.partialOutputCount, 0);
      assert.ok(checkpoint.tiles.every((tile) => tile.strategy === "dense-rpc-grid"));
      assert.ok(checkpoint.tiles.every((tile) => tile.crawlingDistanceMeters === 463));
      assert.match(checkpoint.collectionSettingsFingerprint, /^sha256:[a-f0-9]{64}$/);
      assert.equal(serialized.includes(root), false);
      assert.equal(serialized.includes("must-not-persist"), false);
      assert.equal(serialized.includes("serverUrl"), false);
      assert.ok(Object.isFrozen(checkpoint));
      assert.ok(Object.isFrozen(checkpoint.tiles[0]));
      assert.throws(() => checkpoint.tiles.push({}), TypeError);
      assert.deepEqual(store.loadCheckpoint("area-city-001"), checkpoint);
      expectCode(
        () => nextStore().createCheckpoint({
          jobId: "area-city-001",
          plan,
          collectionSettings: COLLECTION_SETTINGS,
        }),
        "AREA_TILE_CHECKPOINT_EXISTS",
      );
      assert.deepEqual(store.loadCheckpoint("area-city-001"), checkpoint);
      assert.deepEqual(temporaryFiles(root), []);
    });
  });

  it("persists an immutable completed partial result and authoritative tile counters", () => {
    withStore("complete", ({ root, store, plan }) => {
      store.createCheckpoint({ jobId: "area-complete", plan, collectionSettings: COLLECTION_SETTINGS });
      const tileId = plan.tiles[0].tileId;
      const running = store.markTileRunning("area-complete", tileId, { plannedProbeCount: 3 });
      const repeatedRunning = store.markTileRunning("area-complete", tileId, { plannedProbeCount: 3 });
      assert.equal(running.tiles[0].attempts, 1);
      assert.equal(repeatedRunning.revision, running.revision);

      const result = tileResult({ planned: 3, checked: 3, ids: ["pano-a", "pano-b"] });
      const completed = store.persistTileResult("area-complete", tileId, {
        state: "completed",
        result,
      });
      const tile = completed.tiles[0];
      const output = tile.outputs[0];
      const outputPath = join(root, "area-complete", ...output.relativePath.split("/"));
      const bytes = readFileSync(outputPath);
      const wrapper = JSON.parse(bytes.toString("utf8"));

      assert.equal(completed.state, "running");
      assert.equal(tile.state, "completed");
      assert.equal(tile.plannedProbeCount, 3);
      assert.equal(tile.checkedProbeCount, 3);
      assert.equal(tile.uniquePanoIdCount, 2);
      assert.equal(completed.summary.completedTiles, 1);
      assert.equal(completed.summary.plannedProbes, 3);
      assert.equal(completed.summary.checkedProbes, 3);
      assert.equal(completed.summary.tileUniquePanoIdSum, 2);
      assert.equal(completed.summary.partialOutputCount, 1);
      assert.equal(output.relativePath, `tiles/${tileId}-attempt-0001.partial.json`);
      assert.equal(output.sha256, `sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}`);
      assert.equal(output.bytes, bytes.length);
      assert.equal(wrapper.schemaVersion, AREA_TILE_PARTIAL_RESULT_SCHEMA_VERSION);
      assert.equal(wrapper.resultVersion, AREA_TILE_PARTIAL_RESULT_VERSION);
      assert.equal(wrapper.jobId, "area-complete");
      assert.equal(wrapper.planId, plan.planId);
      assert.equal(wrapper.tileId, tileId);
      assert.equal(wrapper.attempt, 1);
      assert.equal(wrapper.state, "completed");
      assert.equal(wrapper.error, "");
      assert.deepEqual(wrapper.result, result);
      assert.deepEqual(wrapper.summary, output.summary);
      assert.deepEqual(store.persistTileResult("area-complete", tileId, { state: "completed", result }), completed);
      expectCode(
        () => store.persistTileResult("area-complete", tileId, {
          state: "completed",
          error: "different finalization",
          result,
        }),
        "AREA_TILE_PARTIAL_CONFLICT",
      );
      assert.deepEqual(store.verifyCheckpoint("area-complete"), {
        valid: true,
        jobId: "area-complete",
        planId: plan.planId,
        revision: completed.revision,
        tileCount: plan.tiles.length,
        outputCount: 1,
        outputBytes: bytes.length,
      });
      assert.deepEqual(temporaryFiles(root), []);
    });
  });

  it("cancels unfinished work without modifying completed tile outputs", () => {
    withStore("cancel", ({ root, store, plan, nextStore }) => {
      store.createCheckpoint({ jobId: "area-cancel", plan, collectionSettings: COLLECTION_SETTINGS });
      const completedTileId = plan.tiles[0].tileId;
      const runningTileId = plan.tiles[1].tileId;
      store.markTileRunning("area-cancel", completedTileId, { plannedProbeCount: 2 });
      const beforeCancel = store.persistTileResult("area-cancel", completedTileId, {
        state: "completed",
        result: tileResult({ planned: 2, checked: 2, ids: ["kept-pano"] }),
      });
      store.markTileRunning("area-cancel", runningTileId, { plannedProbeCount: 4 });
      const output = beforeCancel.tiles[0].outputs[0];
      const outputPath = join(root, "area-cancel", ...output.relativePath.split("/"));
      const outputBefore = readFileSync(outputPath);

      const cancelled = store.cancelCheckpoint("area-cancel");
      const cancelledAgain = store.cancelCheckpoint("area-cancel");
      const reloaded = nextStore().loadCheckpoint("area-cancel");

      assert.equal(cancelled.state, "cancelled");
      assert.equal(cancelled.tiles[0].state, "completed");
      assert.equal(cancelled.tiles[0].outputs[0].sha256, output.sha256);
      assert.equal(cancelled.tiles[1].state, "cancelled");
      assert.equal(cancelled.tiles[1].lastError, "job-cancelled-before-partial-output");
      assert.ok(cancelled.tiles.slice(2).every((tile) => tile.state === "queued"));
      assert.equal(cancelled.summary.completedTiles, 1);
      assert.equal(cancelled.summary.cancelledTiles, 1);
      assert.equal(cancelled.summary.queuedTiles, plan.tiles.length - 2);
      assert.equal(cancelled.summary.partialOutputCount, 1);
      assert.equal(cancelledAgain.revision, cancelled.revision);
      assert.deepEqual(reloaded, cancelled);
      assert.deepEqual(readFileSync(outputPath), outputBefore);
      assert.deepEqual(temporaryFiles(root), []);
    });
  });

  it("recovers a partial result written before a stale checkpoint could be committed", () => {
    withStore("reconcile", ({ root, store, plan, nextStore }) => {
      store.createCheckpoint({ jobId: "area-reconcile", plan, collectionSettings: COLLECTION_SETTINGS });
      const tileId = plan.tiles[0].tileId;
      store.markTileRunning("area-reconcile", tileId, { plannedProbeCount: 3 });
      const checkpointPath = join(root, "area-reconcile", "checkpoint.json");
      const runningCheckpoint = readFileSync(checkpointPath);
      store.persistTileResult("area-reconcile", tileId, {
        state: "needs-retry",
        error: "one probe timed out",
        result: tileResult({ planned: 3, checked: 2, ids: ["partial-pano"], errors: 1 }),
      });

      writeFileSync(checkpointPath, runningCheckpoint);
      const recovered = nextStore().loadCheckpoint("area-reconcile");
      const tile = recovered.tiles[0];

      assert.equal(tile.state, "needs-retry");
      assert.equal(tile.checkedProbeCount, 2);
      assert.equal(tile.uniquePanoIdCount, 1);
      assert.equal(tile.lastError, "one probe timed out");
      assert.equal(tile.outputs.length, 1);
      assert.equal(recovered.summary.needsRetryTiles, 1);
      assert.equal(recovered.summary.partialOutputCount, 1);
      assert.ok(recovered.revision > JSON.parse(runningCheckpoint.toString("utf8")).revision);
      assert.equal(nextStore().verifyCheckpoint("area-reconcile").valid, true);
      assert.deepEqual(temporaryFiles(root), []);
    });
  });

  it("recovers a newer tile state and finishes a durable cancellation intent", () => {
    withStore("state-recovery", ({ root, store, plan, nextStore }) => {
      store.createCheckpoint({ jobId: "area-state-recovery", plan, collectionSettings: COLLECTION_SETTINGS });
      const checkpointPath = join(root, "area-state-recovery", "checkpoint.json");
      const queuedCheckpoint = readFileSync(checkpointPath);
      const tileId = plan.tiles[0].tileId;
      store.markTileRunning("area-state-recovery", tileId, { plannedProbeCount: 5 });

      writeFileSync(checkpointPath, queuedCheckpoint);
      const recoveredRunning = nextStore().loadCheckpoint("area-state-recovery");
      assert.equal(recoveredRunning.state, "running");
      assert.equal(recoveredRunning.tiles[0].state, "running");
      assert.equal(recoveredRunning.tiles[0].plannedProbeCount, 5);

      const cancellationIntent = JSON.parse(readFileSync(checkpointPath, "utf8"));
      cancellationIntent.state = "cancelled";
      cancellationIntent.revision += 1;
      cancellationIntent.updatedAtMillis += 1;
      writeJson(checkpointPath, cancellationIntent);
      const cancelled = nextStore().loadCheckpoint("area-state-recovery");
      const tileStatePath = join(root, "area-state-recovery", "tiles", `${tileId}.checkpoint.json`);
      const tileState = JSON.parse(readFileSync(tileStatePath, "utf8"));

      assert.equal(cancelled.state, "cancelled");
      assert.equal(cancelled.tiles[0].state, "cancelled");
      assert.equal(cancelled.tiles[0].lastError, "job-cancelled-before-partial-output");
      assert.equal(cancelled.summary.cancelledTiles, 1);
      assert.equal(tileState.tile.state, "cancelled");
      assert.equal(nextStore().verifyCheckpoint("area-state-recovery").valid, true);
      assert.deepEqual(temporaryFiles(root), []);
    });
  });

  it("detects missing and corrupted referenced partial outputs instead of trusting counters", () => {
    withStore("integrity", ({ root, store, plan, nextStore }) => {
      const persist = (jobId, tileIndex) => {
        store.createCheckpoint({ jobId, plan, collectionSettings: COLLECTION_SETTINGS });
        const tileId = plan.tiles[tileIndex].tileId;
        store.markTileRunning(jobId, tileId, { plannedProbeCount: 1 });
        const checkpoint = store.persistTileResult(jobId, tileId, {
          state: "completed",
          result: tileResult({ planned: 1, checked: 1, ids: [`${jobId}-pano`] }),
        });
        const output = checkpoint.tiles[tileIndex].outputs[0];
        return join(root, jobId, ...output.relativePath.split("/"));
      };

      const corruptPath = persist("area-corrupt", 0);
      writeFileSync(corruptPath, `${readFileSync(corruptPath, "utf8")} `);
      expectCode(() => nextStore().loadCheckpoint("area-corrupt"), "AREA_TILE_PARTIAL_HASH_MISMATCH");
      assert.equal(nextStore().loadCheckpoint("area-corrupt", { verifyOutputs: false }).tiles[0].state, "completed");

      const missingPath = persist("area-missing", 1);
      unlinkSync(missingPath);
      expectCode(() => nextStore().loadCheckpoint("area-missing"), "AREA_TILE_PARTIAL_MISSING");
    });
  });

  it("rejects rewritten checkpoint counters and unsupported partial fields even with matching hashes", () => {
    withStore("tamper", ({ root, store, plan, nextStore }) => {
      const persist = (jobId, tileIndex) => {
        store.createCheckpoint({ jobId, plan, collectionSettings: COLLECTION_SETTINGS });
        const tileId = plan.tiles[tileIndex].tileId;
        store.markTileRunning(jobId, tileId, { plannedProbeCount: 2 });
        return store.persistTileResult(jobId, tileId, {
          state: "completed",
          result: tileResult({ planned: 2, checked: 2, ids: [`${jobId}-pano`] }),
        });
      };

      persist("area-counter-tamper", 0);
      const counterCheckpointPath = join(root, "area-counter-tamper", "checkpoint.json");
      const counterCheckpoint = JSON.parse(readFileSync(counterCheckpointPath, "utf8"));
      counterCheckpoint.tiles[0].checkedProbeCount = 1;
      counterCheckpoint.summary.checkedProbes = 1;
      writeJson(counterCheckpointPath, counterCheckpoint);
      expectCode(
        () => nextStore().loadCheckpoint("area-counter-tamper", { verifyOutputs: false }),
        "AREA_TILE_CHECKPOINT_INVALID",
      );

      const partialCheckpoint = persist("area-wrapper-tamper", 1);
      const partialCheckpointPath = join(root, "area-wrapper-tamper", "checkpoint.json");
      const output = partialCheckpoint.tiles[1].outputs[0];
      const outputPath = join(root, "area-wrapper-tamper", ...output.relativePath.split("/"));
      const wrapper = JSON.parse(readFileSync(outputPath, "utf8"));
      wrapper.apiKey = "forged-secret";
      const rewritten = Buffer.from(`${JSON.stringify(wrapper, null, 2)}\n`, "utf8");
      writeFileSync(outputPath, rewritten);
      const checkpointJson = JSON.parse(readFileSync(partialCheckpointPath, "utf8"));
      checkpointJson.tiles[1].outputs[0].bytes = rewritten.length;
      checkpointJson.tiles[1].outputs[0].sha256 = `sha256:${crypto.createHash("sha256").update(rewritten).digest("hex")}`;
      writeJson(partialCheckpointPath, checkpointJson);
      const tileStatePath = join(root, "area-wrapper-tamper", "tiles", `${partialCheckpoint.tiles[1].tileId}.checkpoint.json`);
      const tileState = JSON.parse(readFileSync(tileStatePath, "utf8"));
      tileState.tile.outputs[0].bytes = rewritten.length;
      tileState.tile.outputs[0].sha256 = checkpointJson.tiles[1].outputs[0].sha256;
      writeJson(tileStatePath, tileState);
      expectCode(() => nextStore().loadCheckpoint("area-wrapper-tamper"), "AREA_TILE_PARTIAL_INVALID");
    });
  });

  it("rejects forged plans, traversal ids, invalid transitions, malformed payloads, and secrets", () => {
    withStore("reject", ({ root, store, plan }) => {
      const forgedPlan = JSON.parse(JSON.stringify(plan));
      forgedPlan.tiles[0].bounds.west += 0.01;
      expectCode(
        () => store.createCheckpoint({ jobId: "forged-plan", plan: forgedPlan, collectionSettings: COLLECTION_SETTINGS }),
        "AREA_TILE_CHECKPOINT_PLAN_INVALID",
      );
      expectCode(
        () => store.createCheckpoint({ jobId: "../escape", plan, collectionSettings: COLLECTION_SETTINGS }),
        "AREA_TILE_CHECKPOINT_ID_INVALID",
      );
      assert.equal(existsSync(join(root, "escape")), false);

      store.createCheckpoint({ jobId: "area-reject", plan, collectionSettings: COLLECTION_SETTINGS });
      const tileId = plan.tiles[0].tileId;
      expectCode(
        () => store.markTileRunning("area-reject", tileId, { plannedProbeCount: -1 }),
        "AREA_TILE_CHECKPOINT_INVALID",
      );
      store.markTileRunning("area-reject", tileId, { plannedProbeCount: 2 });
      expectCode(
        () => store.markTileRunning("area-reject", tileId, { plannedProbeCount: 3 }),
        "AREA_TILE_CHECKPOINT_TRANSITION_INVALID",
      );
      expectCode(
        () => store.persistTileResult("area-reject", tileId, {
          state: "completed",
          result: { ...tileResult({ planned: 2, checked: 2, ids: ["secret"] }), apiKey: "must-not-persist" },
        }),
        "AREA_TILE_PARTIAL_SECRET_REJECTED",
      );
      expectCode(
        () => store.persistTileResult("area-reject", tileId, {
          state: "completed",
          result: {
            ...tileResult({ planned: 2, checked: 2, ids: ["nested-secret"] }),
            transport: { clientSecret: "must-not-persist" },
          },
        }),
        "AREA_TILE_PARTIAL_SECRET_REJECTED",
      );
      expectCode(
        () => store.persistTileResult("area-reject", tileId, {
          state: "completed",
          result: {
            ...tileResult({ planned: 2, checked: 2, ids: ["bearer-secret"] }),
            message: "Bearer abc.def.ghi",
          },
        }),
        "AREA_TILE_PARTIAL_SECRET_REJECTED",
      );
      expectCode(
        () => store.persistTileResult("area-reject", tileId, {
          state: "completed",
          result: tileResult({ planned: 2, checked: 1, ids: ["incomplete"] }),
        }),
        "AREA_TILE_PARTIAL_INVALID",
      );
      expectCode(
        () => store.persistTileResult("area-reject", tileId, {
          state: "completed",
          result: { ...tileResult({ planned: 2, checked: 2, ids: ["dup", "dup"] }) },
        }),
        "AREA_TILE_PARTIAL_INVALID",
      );
      const circular = tileResult({ planned: 2, checked: 2, ids: ["circle"] });
      circular.circular = circular;
      expectCode(
        () => store.persistTileResult("area-reject", tileId, { state: "completed", result: circular }),
        "AREA_TILE_PARTIAL_INVALID",
      );
      assert.deepEqual(temporaryFiles(root), []);
    });
  });

  it("redacts URLs and credential-shaped values from persisted tile errors", () => {
    withStore("error-redaction", ({ store, plan }) => {
      store.createCheckpoint({ jobId: "area-error-redaction", plan, collectionSettings: COLLECTION_SETTINGS });
      const tileId = plan.tiles[0].tileId;
      store.markTileRunning("area-error-redaction", tileId, { plannedProbeCount: 2 });
      const checkpoint = store.persistTileResult("area-error-redaction", tileId, {
        state: "needs-retry",
        error: "POST https://private.example/v1 failed with Bearer abc.def and AIza12345678901234567890123456789012",
        result: tileResult({ planned: 2, checked: 1, ids: ["safe-pano"], errors: 1 }),
      });
      const error = checkpoint.tiles[0].lastError;
      assert.equal(error.includes("private.example"), false);
      assert.equal(error.includes("abc.def"), false);
      assert.equal(error.includes("AIza"), false);
      assert.ok(error.includes("<redacted-url>"));
      assert.ok(error.includes("Bearer <redacted>"));
      assert.ok(error.includes("<redacted-google-key>"));
      assert.equal(store.loadCheckpoint("area-error-redaction").tiles[0].lastError, error);
    });
  });

  it("enforces the configured partial result byte ceiling before creating an output", () => {
    const root = mkdtempSync(join(tmpdir(), "panoon-tile-checkpoint-limit-"));
    try {
      const store = createAreaTileCheckpointStore({ rootDir: root, now: monotonicClock(), maxPartialResultBytes: 600 });
      const plan = areaPlan();
      store.createCheckpoint({ jobId: "area-limit", plan, collectionSettings: COLLECTION_SETTINGS });
      const tileId = plan.tiles[0].tileId;
      store.markTileRunning("area-limit", tileId, { plannedProbeCount: 1 });
      expectCode(
        () => store.persistTileResult("area-limit", tileId, {
          state: "completed",
          result: { ...tileResult({ planned: 1, checked: 1, ids: ["large"] }), payload: "x".repeat(2_000) },
        }),
        "AREA_TILE_PARTIAL_TOO_LARGE",
      );
      assert.equal(
        readdirSync(join(root, "area-limit", "tiles")).filter((name) => name.endsWith(".partial.json")).length,
        0,
      );
      assert.deepEqual(temporaryFiles(root), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function withStore(label, run) {
  const root = mkdtempSync(join(tmpdir(), `panoon-tile-checkpoint-${label}-`));
  const clock = monotonicClock();
  const store = createAreaTileCheckpointStore({ rootDir: root, now: clock });
  try {
    run({
      root,
      store,
      plan: areaPlan(),
      nextStore: () => createAreaTileCheckpointStore({ rootDir: root, now: clock }),
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function areaPlan() {
  return planDeterministicPolygonTiles({
    boundsCoordinates: MELBOURNE,
    targetTileSizeMeters: 1_500,
  });
}

function tileResult({ planned, checked, ids, errors = 0 }) {
  return {
    successResults: ids.map((panoId, index) => ({
      panoId,
      location: { lat: -37.82 - index * 0.001, lng: 145.01 + index * 0.001 },
      date: { year: 2022, month: 3, day: 1 },
      copyright: "Google",
      error: false,
    })),
    errorResults: Array.from({ length: errors }, (_, index) => ({
      point: { lat: -37.83, lng: 145.02 + index * 0.001 },
      message: "timeout",
    })),
    checkedLocations: checked,
    uniquePanoIds: ids,
    coverageQa: {
      probeSummary: {
        plannedProbes: planned,
        checkedProbes: checked,
      },
    },
  };
}

function monotonicClock() {
  let timestamp = 1_800_000_000_000;
  return () => timestamp++;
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

function expectCode(run, code) {
  assert.throws(
    run,
    (error) => error instanceof AreaTileCheckpointError
      && error.code === code
      && error.message.startsWith(`${code}:`),
  );
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}
