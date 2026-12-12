import crypto from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import {
  AREA_POLYGON_TILING_GENERATOR_VERSION,
  AREA_POLYGON_TILING_SCHEMA_VERSION,
  AREA_REGION_TILING_SCHEMA_VERSION,
  AREA_REGION_TILING_GENERATOR_VERSION,
  planDeterministicPolygonTiles,
} from "./area-polygon-tiler.js";
import {
  AREA_COVERAGE_QA_SCHEMA_VERSION,
  AREA_GAP_CATEGORIES,
  AREA_GAP_CLASSIFICATION_SCHEMA_VERSION,
  AREA_GAP_CLASSIFIER_VERSION,
} from "./area/gsv-collector.js";
import {
  buildAreaTileMergeBundle,
  publishAreaTileMergeBundle,
  verifyPublishedAreaTileMerge,
} from "./area-tile-result-merger.js";

export const AREA_TILE_CHECKPOINT_SCHEMA_VERSION = 1;
export const AREA_TILE_PARTIAL_RESULT_SCHEMA_VERSION = 1;
export const AREA_TILE_RESUME_SCHEMA_VERSION = 1;
export const AREA_TILE_RETRY_SCHEMA_VERSION = 1;
export const AREA_TILE_STATE_SCHEMA_VERSION = 1;
export const AREA_TILE_CHECKPOINT_STORE_VERSION = "p6.4-tile-checkpoint-store-v1";
export const AREA_TILE_PARTIAL_RESULT_VERSION = "p6.4-tile-partial-result-v1";
export const AREA_TILE_RESUME_VERSION = "p6.4-unfinished-tile-resume-v1";
export const AREA_TILE_RETRY_VERSION = "p6.4-failed-low-confidence-tile-retry-v1";
export const AREA_TILE_STATE_VERSION = "p6.4-tile-state-v1";

export const AREA_TILE_STATES = Object.freeze([
  "queued",
  "running",
  "completed",
  "cancelled",
  "failed",
  "needs-retry",
]);

const JOB_STATES = Object.freeze(["queued", "running", "completed", "cancelled", "failed"]);
const PARTIAL_RESULT_STATES = Object.freeze(["completed", "cancelled", "failed", "needs-retry"]);
const RESUMABLE_JOB_STATES = Object.freeze(["cancelled", "failed", "completed"]);
const RESUME_INTENT_FILE = "resume.intent.json";
const RETRY_INTENT_FILE = "retry.intent.json";
const RETRY_SELECTION_POLICY = Object.freeze({
  selectionModel: "all-unfinished-plus-failed-or-low-confidence-completed",
  coverageQaSchemaVersion: AREA_COVERAGE_QA_SCHEMA_VERSION,
  gapClassificationSchemaVersion: AREA_GAP_CLASSIFICATION_SCHEMA_VERSION,
  classifierVersion: AREA_GAP_CLASSIFIER_VERSION,
  qualityCategories: Object.freeze(["probes-failed", "low-confidence-gap"]),
});
const RETRY_REASON_CODES = Object.freeze([
  "tile-state-failed",
  "tile-state-needs-retry",
  "latest-output-failed",
  "latest-output-needs-retry",
  "qa-probes-failed",
  "qa-low-confidence-gap",
  "unfinished-companion",
]);
const MAX_RETRY_CLASSIFICATION_CELLS = 4_096;
export const DEFAULT_AREA_TILE_PARTIAL_RESULT_MAX_BYTES = 256 * 1024 * 1024;
const MAX_ERROR_LENGTH = 2_000;
const MAX_STRING_LENGTH = 8 * 1024 * 1024;
const MAX_JSON_DEPTH = 64;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const SECRET_KEYS = new Set([
  "apikey",
  "authorization",
  "devicetoken",
  "googlemapskey",
  "licensekey",
  "nodetoken",
  "outputdir",
  "outputpath",
  "password",
  "secret",
  "serverurl",
  "signingsecret",
  "token",
]);
const SECRET_KEY_SUFFIXES = Object.freeze([
  "apikey",
  "credential",
  "credentials",
  "outputdir",
  "outputpath",
  "password",
  "secret",
  "serverurl",
  "token",
]);
const GOOGLE_API_KEY_PATTERN = /AIza[0-9A-Za-z_-]{30,}/g;
const BEARER_PATTERN = /\bBearer\s+[0-9A-Za-z._~+\/-]+=*/gi;
const URL_PATTERN = /\bhttps?:\/\/[^\s"'<>]+/gi;

export class AreaTileCheckpointError extends Error {
  constructor(code, message, options) {
    super(`${code}: ${message}`, options);
    this.name = "AreaTileCheckpointError";
    this.code = code;
  }
}

export function createAreaTileCheckpointStore({
  rootDir,
  now = () => Date.now(),
  maxPartialResultBytes = DEFAULT_AREA_TILE_PARTIAL_RESULT_MAX_BYTES,
  resumeFaultInjector = null,
  retryFaultInjector = null,
} = {}) {
  const root = normalizeRootDirectory(rootDir);
  if (typeof now !== "function") fail("AREA_TILE_CHECKPOINT_CONFIG_INVALID", "now must be a function");
  if (resumeFaultInjector !== null && typeof resumeFaultInjector !== "function") {
    fail("AREA_TILE_CHECKPOINT_CONFIG_INVALID", "resumeFaultInjector must be a function or null");
  }
  if (retryFaultInjector !== null && typeof retryFaultInjector !== "function") {
    fail("AREA_TILE_CHECKPOINT_CONFIG_INVALID", "retryFaultInjector must be a function or null");
  }
  const resultLimit = normalizePositiveInteger(
    maxPartialResultBytes,
    "maxPartialResultBytes",
    DEFAULT_AREA_TILE_PARTIAL_RESULT_MAX_BYTES,
  );

  const store = {
    createCheckpoint(input) {
      const jobId = normalizeId(input?.jobId, "jobId");
      const plan = validateAuthoritativePlan(input?.plan);
      const collectionSettings = normalizeCollectionSettings(input?.collectionSettings);
      const createdAtMillis = readClock(now);
      const directory = jobDirectory(root, jobId);
      const checkpointPath = join(directory, "checkpoint.json");
      if (existsSync(directory)) fail("AREA_TILE_CHECKPOINT_EXISTS", "checkpoint job already exists");

      try {
        mkdirSync(directory, { recursive: false, mode: 0o700 });
      } catch (error) {
        if (error?.code === "EEXIST") fail("AREA_TILE_CHECKPOINT_EXISTS", "checkpoint job already exists");
        throw asCheckpointError(error, "AREA_TILE_CHECKPOINT_WRITE_FAILED", "checkpoint directory could not be created");
      }
      try {
        mkdirSync(join(directory, "tiles"), { recursive: false, mode: 0o700 });
        const checkpoint = {
          schemaVersion: plan.schemaVersion === 2 ? 2 : AREA_TILE_CHECKPOINT_SCHEMA_VERSION,
          storeVersion: plan.schemaVersion === 2 ? "polygon-components-v2" : AREA_TILE_CHECKPOINT_STORE_VERSION,
          taskType: "area-tile-harvest",
          jobId,
          state: "queued",
          revision: 1,
          createdAtMillis,
          updatedAtMillis: createdAtMillis,
          plan: checkpointPlanMetadata(plan),
          collectionSettings,
          collectionSettingsFingerprint: sha256Json(collectionSettings),
          summary: null,
          tiles: plan.tiles.map((tile) => ({
            tileId: tile.tileId,
            index: tile.index,
            row: tile.row,
            column: tile.column,
            bounds: tile.bounds,
            ...(plan.schemaVersion === 2 ? { componentId: tile.componentId, regionGeometry: tile.regionGeometry } : {}),
            strategy: collectionSettings.strategy,
            crawlingDistanceMeters: collectionSettings.crawlingDistanceMeters,
            state: "queued",
            attempts: 0,
            plannedProbeCount: 0,
            checkedProbeCount: 0,
            uniquePanoIdCount: 0,
            createdAtMillis,
            updatedAtMillis: createdAtMillis,
            startedAtMillis: null,
            finishedAtMillis: null,
            lastError: "",
            outputs: [],
          })),
        };
        checkpoint.summary = summarizeCheckpoint(checkpoint.tiles);
        validateCheckpoint(checkpoint);
        atomicWriteJson(checkpointPath, checkpoint, { exclusive: true });
        return deepFreeze(checkpoint);
      } catch (error) {
        rmSync(directory, { recursive: true, force: true });
        throw asCheckpointError(error, "AREA_TILE_CHECKPOINT_WRITE_FAILED", "checkpoint could not be created");
      }
    },

    loadCheckpoint(jobId, options = {}) {
      const checkpoint = readCheckpoint(root, normalizeId(jobId, "jobId"), {
        now,
        maxPartialResultBytes: resultLimit,
        recoverOrphans: options.recoverOrphans !== false,
        verifyOutputs: options.verifyOutputs !== false,
      });
      return deepFreeze(checkpoint);
    },

    markTileRunning(jobId, tileId, { plannedProbeCount = 0 } = {}) {
      const normalizedJobId = normalizeId(jobId, "jobId");
      const checkpoint = readCheckpoint(root, normalizedJobId, {
        now,
        maxPartialResultBytes: resultLimit,
        recoverOrphans: true,
        verifyOutputs: true,
      });
      if (checkpoint.state === "cancelled" || checkpoint.state === "completed" || checkpoint.state === "failed") {
        fail("AREA_TILE_CHECKPOINT_TRANSITION_INVALID", `job state ${checkpoint.state} cannot start another tile`);
      }
      const tile = findTile(checkpoint, tileId);
      const planned = normalizeNonNegativeInteger(plannedProbeCount, "plannedProbeCount");
      if (tile.state === "running") {
        if (tile.plannedProbeCount !== planned) {
          fail("AREA_TILE_CHECKPOINT_TRANSITION_INVALID", "running tile has a different planned probe count");
        }
        return deepFreeze(checkpoint);
      }
      if (tile.state !== "queued") {
        fail("AREA_TILE_CHECKPOINT_TRANSITION_INVALID", `tile state ${tile.state} cannot transition to running in this phase`);
      }

      const timestamp = nextTimestamp(checkpoint, now);
      checkpoint.state = "running";
      checkpoint.revision += 1;
      checkpoint.updatedAtMillis = timestamp;
      tile.state = "running";
      tile.attempts += 1;
      tile.plannedProbeCount = planned;
      tile.checkedProbeCount = 0;
      tile.uniquePanoIdCount = 0;
      tile.startedAtMillis = timestamp;
      tile.finishedAtMillis = null;
      tile.updatedAtMillis = timestamp;
      tile.lastError = "";
      checkpoint.summary = summarizeCheckpoint(checkpoint.tiles);
      validateCheckpoint(checkpoint);
      writeTileCheckpoint(root, checkpoint, tile);
      writeCheckpoint(root, checkpoint);
      return deepFreeze(checkpoint);
    },

    persistTileResult(jobId, tileId, input = {}) {
      const normalizedJobId = normalizeId(jobId, "jobId");
      const normalizedState = normalizePartialState(input.state);
      const errorMessage = normalizeError(input.error);
      const checkpoint = readCheckpoint(root, normalizedJobId, {
        now,
        maxPartialResultBytes: resultLimit,
        recoverOrphans: true,
        verifyOutputs: true,
      });
      const tile = findTile(checkpoint, tileId);
      if (tile.state !== "running") {
        const latest = tile.outputs.at(-1);
        if (latest && latest.attempt === tile.attempts && latest.state === normalizedState) {
          const existing = readAndValidatePartial(root, checkpoint, tile, latest, resultLimit);
          validateJsonPayload(input.result, "result");
          if (
            existing.wrapper.error === errorMessage
            && JSON.stringify(existing.wrapper.result) === JSON.stringify(input.result)
          ) {
            return deepFreeze(checkpoint);
          }
          fail("AREA_TILE_PARTIAL_CONFLICT", "the finalized tile already has different partial output content");
        }
        fail("AREA_TILE_CHECKPOINT_TRANSITION_INVALID", `tile state ${tile.state} cannot persist a new partial result`);
      }

      validateJsonPayload(input.result, "result");
      const timestamp = nextTimestamp(checkpoint, now);
      const summary = summarizePartialResult(input.result, tile, normalizedState);
      const wrapper = {
        schemaVersion: AREA_TILE_PARTIAL_RESULT_SCHEMA_VERSION,
        resultVersion: AREA_TILE_PARTIAL_RESULT_VERSION,
        resultType: "area-tile-partial-result",
        jobId: checkpoint.jobId,
        planId: checkpoint.plan.planId,
        tileId: tile.tileId,
        attempt: tile.attempts,
        state: normalizedState,
        savedAtMillis: timestamp,
        error: errorMessage,
        summary,
        result: input.result,
      };
      const bytes = serializeJson(wrapper);
      if (bytes.length > resultLimit) {
        fail("AREA_TILE_PARTIAL_TOO_LARGE", `partial result exceeds the configured ${resultLimit}-byte limit`);
      }
      const relativePath = partialResultRelativePath(tile.tileId, tile.attempts);
      const outputPath = join(jobDirectory(root, checkpoint.jobId), relativePath);
      let persistedBytes = bytes;
      let persistedWrapper = wrapper;

      if (existsSync(outputPath)) {
        const existing = readAndValidatePartial(root, checkpoint, tile, null, resultLimit, tile.attempts);
        if (
          existing.wrapper.state !== normalizedState
          || existing.wrapper.error !== errorMessage
          || JSON.stringify(existing.wrapper.result) !== JSON.stringify(input.result)
        ) {
          fail("AREA_TILE_PARTIAL_CONFLICT", "an immutable partial result already exists for this tile attempt");
        }
        persistedBytes = existing.bytes;
        persistedWrapper = existing.wrapper;
      } else {
        atomicWriteBytes(outputPath, bytes, { exclusive: true });
      }

      const output = outputRecord(relativePath, persistedBytes, persistedWrapper);
      tile.state = persistedWrapper.state;
      tile.plannedProbeCount = persistedWrapper.summary.plannedProbeCount;
      tile.checkedProbeCount = persistedWrapper.summary.checkedProbeCount;
      tile.uniquePanoIdCount = persistedWrapper.summary.uniquePanoIdCount;
      tile.updatedAtMillis = persistedWrapper.savedAtMillis;
      tile.finishedAtMillis = persistedWrapper.savedAtMillis;
      tile.lastError = persistedWrapper.error;
      tile.outputs.push(output);
      checkpoint.revision += 1;
      checkpoint.updatedAtMillis = Math.max(timestamp, persistedWrapper.savedAtMillis);
      if (checkpoint.state !== "cancelled") {
        checkpoint.state = checkpoint.tiles.every((item) => item.state === "completed") ? "completed" : "running";
      }
      checkpoint.summary = summarizeCheckpoint(checkpoint.tiles);
      validateCheckpoint(checkpoint);

      try {
        writeTileCheckpoint(root, checkpoint, tile);
        writeCheckpoint(root, checkpoint);
      } catch (error) {
        throw asCheckpointError(
          error,
          "AREA_TILE_CHECKPOINT_WRITE_FAILED",
          "partial output was saved but checkpoint commit failed; the next load can reconcile it",
        );
      }
      return deepFreeze(checkpoint);
    },

    cancelCheckpoint(jobId) {
      const normalizedJobId = normalizeId(jobId, "jobId");
      const checkpoint = readCheckpoint(root, normalizedJobId, {
        now,
        maxPartialResultBytes: resultLimit,
        recoverOrphans: true,
        verifyOutputs: true,
      });
      if (checkpoint.state === "cancelled") return deepFreeze(checkpoint);
      if (checkpoint.state === "completed") {
        fail("AREA_TILE_CHECKPOINT_TRANSITION_INVALID", "completed tile job cannot be cancelled");
      }
      const timestamp = nextTimestamp(checkpoint, now);
      checkpoint.state = "cancelled";
      checkpoint.revision += 1;
      checkpoint.updatedAtMillis = timestamp;
      validateCheckpoint(checkpoint);
      writeCheckpoint(root, checkpoint);

      let changedTiles = false;
      for (const tile of checkpoint.tiles) {
        if (tile.state !== "running") continue;
        tile.state = "cancelled";
        tile.updatedAtMillis = timestamp;
        tile.finishedAtMillis = timestamp;
        tile.lastError = "job-cancelled-before-partial-output";
        writeTileCheckpoint(root, checkpoint, tile);
        changedTiles = true;
      }
      if (changedTiles) checkpoint.revision += 1;
      checkpoint.summary = summarizeCheckpoint(checkpoint.tiles);
      validateCheckpoint(checkpoint);
      writeCheckpoint(root, checkpoint);
      return deepFreeze(checkpoint);
    },

    resumeUnfinishedTiles(jobId, options = {}) {
      const normalizedJobId = normalizeId(jobId, "jobId");
      const checkpoint = readCheckpoint(root, normalizedJobId, {
        now,
        maxPartialResultBytes: resultLimit,
        recoverOrphans: true,
        verifyOutputs: true,
      });
      const selection = selectTilesForResume(checkpoint, options);
      const intent = createResumeIntent(checkpoint, selection, nextTimestamp(checkpoint, now));
      const intentPath = resumeIntentPath(root, checkpoint.jobId);
      if (existsSync(retryIntentPath(root, checkpoint.jobId))) {
        fail("AREA_TILE_TRANSITION_CONFLICT", "retry intent must finish before resume can start");
      }
      if (existsSync(intentPath)) fail("AREA_TILE_RESUME_IN_PROGRESS", "another durable resume intent already exists");
      try {
        atomicWriteJson(intentPath, intent, { exclusive: true });
      } catch (error) {
        throw asCheckpointError(error, "AREA_TILE_RESUME_WRITE_FAILED", "resume intent could not be persisted");
      }
      injectResumeFault(resumeFaultInjector, "intent-persisted", intent, null);
      const resumed = applyResumeIntent(root, checkpoint, intent, {
        faultInjector: resumeFaultInjector,
        recovering: false,
      });
      return deepFreeze(resumeResult(intent, resumed));
    },

    retryFailedOrLowConfidenceTiles(jobId, options = {}) {
      const normalizedJobId = normalizeId(jobId, "jobId");
      const checkpoint = readCheckpoint(root, normalizedJobId, {
        now,
        maxPartialResultBytes: resultLimit,
        recoverOrphans: true,
        verifyOutputs: true,
      });
      const selection = selectTilesForRetry(root, checkpoint, options, resultLimit);
      const intent = createRetryIntent(checkpoint, selection, nextTimestamp(checkpoint, now));
      const intentPath = retryIntentPath(root, checkpoint.jobId);
      if (existsSync(resumeIntentPath(root, checkpoint.jobId))) {
        fail("AREA_TILE_TRANSITION_CONFLICT", "resume intent must finish before retry can start");
      }
      if (existsSync(intentPath)) fail("AREA_TILE_RETRY_IN_PROGRESS", "another durable retry intent already exists");
      try {
        atomicWriteJson(intentPath, intent, { exclusive: true });
      } catch (error) {
        throw asCheckpointError(error, "AREA_TILE_RETRY_WRITE_FAILED", "retry intent could not be persisted");
      }
      injectRetryFault(retryFaultInjector, "intent-persisted", intent, null);
      const retried = applyRetryIntent(root, checkpoint, intent, {
        maxPartialResultBytes: resultLimit,
        faultInjector: retryFaultInjector,
        recovering: false,
      });
      return deepFreeze(retryResult(intent, retried));
    },

    mergeTileResults(jobId) {
      const normalizedJobId = normalizeId(jobId, "jobId");
      const checkpoint = readCheckpoint(root, normalizedJobId, {
        now,
        maxPartialResultBytes: resultLimit,
        recoverOrphans: true,
        verifyOutputs: true,
      });
      const bundle = buildAreaTileMergeBundle({
        checkpoint,
        partialResults: latestVerifiedPartialResults(root, checkpoint, resultLimit),
      });
      const result = publishAreaTileMergeBundle({
        jobDirectory: jobDirectory(root, checkpoint.jobId),
        bundle,
      });
      return deepFreeze(result);
    },

    verifyMergedResults(jobId) {
      const normalizedJobId = normalizeId(jobId, "jobId");
      const checkpoint = readCheckpoint(root, normalizedJobId, {
        now,
        maxPartialResultBytes: resultLimit,
        recoverOrphans: true,
        verifyOutputs: true,
      });
      const bundle = buildAreaTileMergeBundle({
        checkpoint,
        partialResults: latestVerifiedPartialResults(root, checkpoint, resultLimit),
      });
      const verification = verifyPublishedAreaTileMerge({
        jobDirectory: jobDirectory(root, checkpoint.jobId),
        bundle,
      });
      return deepFreeze({
        ...verification,
        jobId: checkpoint.jobId,
        planId: checkpoint.plan.planId,
      });
    },

    verifyCheckpoint(jobId) {
      const checkpoint = readCheckpoint(root, normalizeId(jobId, "jobId"), {
        now,
        maxPartialResultBytes: resultLimit,
        recoverOrphans: true,
        verifyOutputs: true,
      });
      return deepFreeze({
        valid: true,
        jobId: checkpoint.jobId,
        planId: checkpoint.plan.planId,
        revision: checkpoint.revision,
        tileCount: checkpoint.tiles.length,
        outputCount: checkpoint.summary.partialOutputCount,
        outputBytes: checkpoint.tiles
          .flatMap((tile) => tile.outputs)
          .reduce((sum, output) => sum + output.bytes, 0),
      });
    },
  };

  return Object.freeze(store);
}

function latestVerifiedPartialResults(root, checkpoint, maxPartialResultBytes) {
  const selected = [];
  for (const tile of checkpoint.tiles) {
    const output = tile.outputs.at(-1);
    if (!output) continue;
    const verified = readAndValidatePartial(
      root,
      checkpoint,
      tile,
      output,
      maxPartialResultBytes,
    );
    selected.push({ tile, output, wrapper: verified.wrapper });
  }
  return selected;
}

function selectTilesForResume(checkpoint, options) {
  if (!isPlainObject(options)) fail("AREA_TILE_RESUME_SELECTION_INVALID", "resume options must be an object");
  const allowedOptions = new Set(["repeatCompletedTileIds"]);
  if (Object.keys(options).some((key) => !allowedOptions.has(key))) {
    fail("AREA_TILE_RESUME_SELECTION_INVALID", "resume options contain unsupported fields");
  }
  if (!RESUMABLE_JOB_STATES.includes(checkpoint.state)) {
    fail("AREA_TILE_RESUME_NOT_TERMINAL", `checkpoint state ${checkpoint.state} cannot be resumed`);
  }
  const byId = new Map(checkpoint.tiles.map((tile) => [tile.tileId, tile]));
  const unfinishedIds = checkpoint.tiles.filter((tile) => tile.state !== "completed").map((tile) => tile.tileId);
  const repeatedIds = normalizeResumeTileIds(
    options.repeatCompletedTileIds ?? [],
    "repeatCompletedTileIds",
    checkpoint.tiles.length,
  );
  const unfinishedSet = new Set(unfinishedIds);
  const repeatedSet = new Set(repeatedIds);
  for (const tileId of unfinishedIds) {
    const tile = byId.get(tileId);
    if (!tile) fail("AREA_TILE_RESUME_SELECTION_INVALID", `unknown unfinished tile ${tileId}`);
    if (tile.state === "completed") {
      fail("AREA_TILE_RESUME_SELECTION_INVALID", `completed tile ${tileId} requires explicit repeatCompletedTileIds`);
    }
  }
  for (const tileId of repeatedIds) {
    const tile = byId.get(tileId);
    if (!tile) fail("AREA_TILE_RESUME_SELECTION_INVALID", `unknown completed tile ${tileId}`);
    if (tile.state !== "completed") {
      fail("AREA_TILE_RESUME_SELECTION_INVALID", `tile ${tileId} is not completed and cannot be explicitly repeated`);
    }
    if (unfinishedSet.has(tileId)) fail("AREA_TILE_RESUME_SELECTION_INVALID", `tile ${tileId} was selected twice`);
  }
  const tiles = checkpoint.tiles
    .filter((tile) => unfinishedSet.has(tile.tileId) || repeatedSet.has(tile.tileId))
    .map((tile) => ({
      tileId: tile.tileId,
      sourceState: tile.state,
      repeatCompleted: repeatedSet.has(tile.tileId),
    }));
  if (tiles.length === 0) fail("AREA_TILE_RESUME_NOTHING_TO_DO", "no unfinished or explicitly repeated completed tiles were selected");
  return tiles;
}

function normalizeResumeTileIds(value, label, maximum) {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length > maximum) {
    fail("AREA_TILE_RESUME_SELECTION_INVALID", `${label} must be a bounded tile id array`);
  }
  const output = [];
  const seen = new Set();
  for (const raw of value) {
    const tileId = String(raw ?? "").trim();
    if (!SAFE_ID.test(tileId)) fail("AREA_TILE_RESUME_SELECTION_INVALID", `${label} contains an invalid tile id`);
    if (seen.has(tileId)) fail("AREA_TILE_RESUME_SELECTION_INVALID", `${label} contains duplicate tile ${tileId}`);
    seen.add(tileId);
    output.push(tileId);
  }
  return output;
}

function createResumeIntent(checkpoint, tiles, createdAtMillis) {
  const payload = resumeIntentIdentity({
    jobId: checkpoint.jobId,
    planId: checkpoint.plan.planId,
    sourceRevision: checkpoint.revision,
    targetRevision: checkpoint.revision + 1,
    sourceCheckpointState: checkpoint.state,
    createdAtMillis,
    tiles,
  });
  return {
    schemaVersion: AREA_TILE_RESUME_SCHEMA_VERSION,
    resumeVersion: AREA_TILE_RESUME_VERSION,
    recordType: "area-tile-resume-intent",
    operationId: `resume-${sha256Json(payload).slice(7, 39)}`,
    ...payload,
  };
}

function resumeIntentIdentity({
  jobId,
  planId,
  sourceRevision,
  targetRevision,
  sourceCheckpointState,
  createdAtMillis,
  tiles,
}) {
  return {
    jobId,
    planId,
    sourceRevision,
    targetRevision,
    sourceCheckpointState,
    createdAtMillis,
    tiles: tiles.map((tile) => ({
      tileId: tile.tileId,
      sourceState: tile.sourceState,
      repeatCompleted: tile.repeatCompleted,
    })),
  };
}

function readResumeIntent(root, checkpoint) {
  const path = resumeIntentPath(root, checkpoint.jobId);
  let value;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw asCheckpointError(error, "AREA_TILE_RESUME_INTENT_INVALID", "resume intent could not be read");
  }
  return validateResumeIntent(value, checkpoint);
}

function validateResumeIntent(value, checkpoint) {
  if (!isPlainObject(value)) fail("AREA_TILE_RESUME_INTENT_INVALID", "resume intent must be an object");
  assertExactKeys(value, [
    "schemaVersion",
    "resumeVersion",
    "recordType",
    "operationId",
    "jobId",
    "planId",
    "sourceRevision",
    "targetRevision",
    "sourceCheckpointState",
    "createdAtMillis",
    "tiles",
  ], "AREA_TILE_RESUME_INTENT_INVALID", "resume intent");
  if (
    value.schemaVersion !== AREA_TILE_RESUME_SCHEMA_VERSION
    || value.resumeVersion !== AREA_TILE_RESUME_VERSION
    || value.recordType !== "area-tile-resume-intent"
  ) {
    fail("AREA_TILE_RESUME_INTENT_INVALID", "resume intent schema or version is unsupported");
  }
  if (value.jobId !== checkpoint.jobId || value.planId !== checkpoint.plan.planId) {
    fail("AREA_TILE_RESUME_INTENT_INVALID", "resume intent identity does not match its checkpoint");
  }
  if (
    !Number.isSafeInteger(value.sourceRevision) || value.sourceRevision < 1
    || value.targetRevision !== value.sourceRevision + 1
    || !RESUMABLE_JOB_STATES.includes(value.sourceCheckpointState)
    || !Number.isSafeInteger(value.createdAtMillis) || value.createdAtMillis < 0
  ) {
    fail("AREA_TILE_RESUME_INTENT_INVALID", "resume intent revision, state, or timestamp is invalid");
  }
  if (checkpoint.revision !== value.sourceRevision && checkpoint.revision !== value.targetRevision) {
    fail("AREA_TILE_RESUME_INTENT_STALE", "resume intent does not target the current checkpoint revision");
  }
  if (!Array.isArray(value.tiles) || value.tiles.length < 1 || value.tiles.length > checkpoint.tiles.length) {
    fail("AREA_TILE_RESUME_INTENT_INVALID", "resume intent tile selection is invalid");
  }
  const byId = new Map(checkpoint.tiles.map((tile) => [tile.tileId, tile]));
  const seen = new Set();
  let previousIndex = -1;
  const tiles = value.tiles.map((entry) => {
    if (!isPlainObject(entry)) fail("AREA_TILE_RESUME_INTENT_INVALID", "resume intent tile entry must be an object");
    assertExactKeys(
      entry,
      ["tileId", "sourceState", "repeatCompleted"],
      "AREA_TILE_RESUME_INTENT_INVALID",
      "resume intent tile",
    );
    const tile = byId.get(entry.tileId);
    if (!tile || seen.has(entry.tileId) || tile.index <= previousIndex) {
      fail("AREA_TILE_RESUME_INTENT_INVALID", "resume intent tiles must be unique and plan ordered");
    }
    if (!AREA_TILE_STATES.includes(entry.sourceState) || typeof entry.repeatCompleted !== "boolean") {
      fail("AREA_TILE_RESUME_INTENT_INVALID", `resume intent tile ${entry.tileId} state is invalid`);
    }
    if ((entry.sourceState === "completed") !== entry.repeatCompleted) {
      fail("AREA_TILE_RESUME_INTENT_INVALID", `resume intent tile ${entry.tileId} completed-repeat flag is invalid`);
    }
    seen.add(entry.tileId);
    previousIndex = tile.index;
    return {
      tileId: entry.tileId,
      sourceState: entry.sourceState,
      repeatCompleted: entry.repeatCompleted,
    };
  });
  const payload = resumeIntentIdentity({ ...value, tiles });
  const operationId = `resume-${sha256Json(payload).slice(7, 39)}`;
  if (value.operationId !== operationId) fail("AREA_TILE_RESUME_INTENT_INVALID", "resume intent operation id does not match");

  if (checkpoint.revision === value.sourceRevision) {
    if (checkpoint.state !== value.sourceCheckpointState || value.createdAtMillis <= checkpoint.updatedAtMillis) {
      fail("AREA_TILE_RESUME_INTENT_INVALID", "resume intent source snapshot does not match the checkpoint");
    }
    for (const entry of tiles) {
      if (byId.get(entry.tileId).state !== entry.sourceState) {
        fail("AREA_TILE_RESUME_INTENT_INVALID", `resume intent tile ${entry.tileId} source state changed`);
      }
    }
  } else {
    if (checkpoint.state !== "running" || checkpoint.updatedAtMillis !== value.createdAtMillis) {
      fail("AREA_TILE_RESUME_INTENT_INVALID", "resume intent target snapshot does not match the checkpoint");
    }
    for (const entry of tiles) {
      const tile = byId.get(entry.tileId);
      if (!isResetQueuedTile(tile)) {
        fail("AREA_TILE_RESUME_INTENT_INVALID", `resume intent tile ${entry.tileId} target state is incomplete`);
      }
    }
  }
  return {
    schemaVersion: AREA_TILE_RESUME_SCHEMA_VERSION,
    resumeVersion: AREA_TILE_RESUME_VERSION,
    recordType: "area-tile-resume-intent",
    operationId,
    ...payload,
  };
}

function applyResumeIntent(root, checkpoint, rawIntent, { faultInjector, recovering }) {
  const intent = validateResumeIntent(rawIntent, checkpoint);
  if (checkpoint.revision === intent.sourceRevision) {
    const tileById = new Map(checkpoint.tiles.map((tile) => [tile.tileId, tile]));
    for (let index = 0; index < intent.tiles.length; index += 1) {
      const entry = intent.tiles[index];
      const tile = tileById.get(entry.tileId);
      resetTileForResume(tile, intent.createdAtMillis);
      if (tile.attempts > 0 || tile.outputs.length > 0) writeTileCheckpoint(root, checkpoint, tile);
      injectResumeFault(faultInjector, "tile-reset-persisted", intent, {
        tileId: tile.tileId,
        tileIndex: tile.index,
        selectionIndex: index,
        recovering,
      });
    }
    checkpoint.state = "running";
    checkpoint.revision = intent.targetRevision;
    checkpoint.updatedAtMillis = intent.createdAtMillis;
    checkpoint.summary = summarizeCheckpoint(checkpoint.tiles);
    validateCheckpoint(checkpoint, checkpoint.jobId);
    writeCheckpoint(root, checkpoint);
    injectResumeFault(faultInjector, "parent-committed", intent, { recovering });
  }
  verifyResumedSparseStates(root, checkpoint, intent);
  invalidateLatestMergePointer(root, checkpoint.jobId);
  injectResumeFault(faultInjector, "merge-pointer-invalidated", intent, { recovering });
  removeResumeIntent(root, checkpoint.jobId);
  return checkpoint;
}

function verifyResumedSparseStates(root, checkpoint, intent) {
  const tileById = new Map(checkpoint.tiles.map((tile) => [tile.tileId, tile]));
  for (const entry of intent.tiles) {
    const tile = tileById.get(entry.tileId);
    if (tile.attempts === 0 && tile.outputs.length === 0) continue;
    const path = join(jobDirectory(root, checkpoint.jobId), tileCheckpointRelativePath(tile.tileId));
    if (!existsSync(path)) fail("AREA_TILE_STATE_MISSING", `resumed tile checkpoint ${tile.tileId} is missing`);
    const persisted = readAndValidateTileCheckpoint(path, checkpoint, tile);
    if (JSON.stringify(persisted.tile) !== JSON.stringify(tile)) {
      fail("AREA_TILE_STATE_CONFLICT", `resumed tile checkpoint ${tile.tileId} conflicts with the parent checkpoint`);
    }
  }
}

function resetTileForResume(tile, timestamp) {
  tile.state = "queued";
  tile.plannedProbeCount = 0;
  tile.checkedProbeCount = 0;
  tile.uniquePanoIdCount = 0;
  tile.updatedAtMillis = timestamp;
  tile.startedAtMillis = null;
  tile.finishedAtMillis = null;
  tile.lastError = "";
}

function isResetQueuedTile(tile) {
  return tile.state === "queued"
    && tile.plannedProbeCount === 0
    && tile.checkedProbeCount === 0
    && tile.uniquePanoIdCount === 0
    && tile.startedAtMillis === null
    && tile.finishedAtMillis === null
    && tile.lastError === "";
}

function resumeResult(intent, checkpoint) {
  return {
    schemaVersion: AREA_TILE_RESUME_SCHEMA_VERSION,
    resumeVersion: AREA_TILE_RESUME_VERSION,
    operationId: intent.operationId,
    sourceRevision: intent.sourceRevision,
    targetRevision: intent.targetRevision,
    resumedTileIds: intent.tiles.filter((tile) => !tile.repeatCompleted).map((tile) => tile.tileId),
    repeatedCompletedTileIds: intent.tiles.filter((tile) => tile.repeatCompleted).map((tile) => tile.tileId),
    preservedCompletedTileIds: checkpoint.tiles.filter((tile) => tile.state === "completed").map((tile) => tile.tileId),
    checkpoint,
  };
}

function selectTilesForRetry(root, checkpoint, options, maxPartialResultBytes) {
  if (!isPlainObject(options) || Object.keys(options).length > 0) {
    fail("AREA_TILE_RETRY_SELECTION_INVALID", "retry options must be an empty object");
  }
  if (!RESUMABLE_JOB_STATES.includes(checkpoint.state)) {
    fail("AREA_TILE_RETRY_NOT_TERMINAL", `checkpoint state ${checkpoint.state} cannot be retried`);
  }

  const selected = [];
  let retryCandidateCount = 0;
  for (const tile of checkpoint.tiles) {
    const evidence = retryEvidenceForTile(root, checkpoint, tile, maxPartialResultBytes);
    const retryCandidate = evidence.reasonCodes.length > 0;
    if (!retryCandidate && tile.state === "completed") continue;
    if (retryCandidate) retryCandidateCount += 1;
    selected.push(retrySelectionEntry(tile, tile.state, evidence));
  }
  if (retryCandidateCount === 0) {
    fail("AREA_TILE_RETRY_NOTHING_TO_DO", "no failed or low-confidence tile was found");
  }
  return selected;
}

function retrySelectionEntry(tile, sourceState, evidence) {
  const retryCandidate = evidence.reasonCodes.length > 0;
  return {
    tileId: tile.tileId,
    sourceState,
    selectionRole: retryCandidate ? "retry-candidate" : "unfinished-companion",
    repeatCompleted: sourceState === "completed",
    reasonCodes: retryCandidate ? evidence.reasonCodes : ["unfinished-companion"],
    sourceOutputAttempt: retryCandidate ? evidence.sourceOutputAttempt : null,
    sourceOutputState: retryCandidate ? evidence.sourceOutputState : null,
    sourceOutputSha256: retryCandidate ? evidence.sourceOutputSha256 : null,
    failedCellCount: retryCandidate ? evidence.failedCellCount : 0,
    lowConfidenceCellCount: retryCandidate ? evidence.lowConfidenceCellCount : 0,
  };
}

function retryEvidenceForTile(root, checkpoint, tile, maxPartialResultBytes, sourceState = tile.state) {
  const reasonCodes = [];
  const latest = tile.outputs.at(-1);
  const currentOutput = latest?.attempt === tile.attempts ? latest : null;
  let wrapper = null;
  if (currentOutput) {
    wrapper = readAndValidatePartial(root, checkpoint, tile, currentOutput, maxPartialResultBytes).wrapper;
  }

  if (sourceState === "failed") reasonCodes.push("tile-state-failed");
  else if (sourceState === "needs-retry") reasonCodes.push("tile-state-needs-retry");
  else if (currentOutput?.state === "failed") reasonCodes.push("latest-output-failed");
  else if (currentOutput?.state === "needs-retry") reasonCodes.push("latest-output-needs-retry");

  const quality = inspectRetryQuality(wrapper?.result?.coverageQa);
  if (quality.failedCellCount > 0) reasonCodes.push("qa-probes-failed");
  if (quality.lowConfidenceCellCount > 0) reasonCodes.push("qa-low-confidence-gap");
  return {
    reasonCodes,
    sourceOutputAttempt: currentOutput?.attempt ?? null,
    sourceOutputState: currentOutput?.state ?? null,
    sourceOutputSha256: currentOutput?.sha256 ?? null,
    ...quality,
  };
}

function inspectRetryQuality(coverageQa) {
  if (coverageQa?.gapClassification === undefined) {
    return { failedCellCount: 0, lowConfidenceCellCount: 0 };
  }
  if (!isPlainObject(coverageQa) || ![AREA_COVERAGE_QA_SCHEMA_VERSION, 2].includes(coverageQa.schemaVersion)) {
    fail("AREA_TILE_RETRY_EVIDENCE_INVALID", "coverage QA schema is unsupported");
  }
  const classification = coverageQa.gapClassification;
  if (
    !isPlainObject(classification)
    || ![AREA_GAP_CLASSIFICATION_SCHEMA_VERSION, 2].includes(classification.schemaVersion)
    || classification.classifierVersion !== (classification.schemaVersion === 2 ? "polygon-components-v2" : AREA_GAP_CLASSIFIER_VERSION)
    || !isPlainObject(classification.summary)
    || !Array.isArray(classification.cells)
    || classification.cells.length > MAX_RETRY_CLASSIFICATION_CELLS
  ) {
    fail("AREA_TILE_RETRY_EVIDENCE_INVALID", "gap classification schema is unsupported");
  }
  const expectedRetryCells = normalizeNonNegativeInteger(
    classification.summary.retryRecommendedCells,
    "gapClassification.summary.retryRecommendedCells",
  );
  const seen = new Set();
  let actualRetryCells = 0;
  let failedCellCount = 0;
  let lowConfidenceCellCount = 0;
  for (const cell of classification.cells) {
    if (!isPlainObject(cell) || !SAFE_ID.test(cell.cellId) || seen.has(cell.cellId)) {
      fail("AREA_TILE_RETRY_EVIDENCE_INVALID", "gap classification cells must have unique non-empty IDs");
    }
    if (!AREA_GAP_CATEGORIES.includes(cell.category) || typeof cell.retryRecommended !== "boolean") {
      fail("AREA_TILE_RETRY_EVIDENCE_INVALID", `gap classification cell ${cell.cellId} is invalid`);
    }
    seen.add(cell.cellId);
    if (cell.retryRecommended) actualRetryCells += 1;
    if (cell.category === "probes-failed") {
      if (!cell.retryRecommended) fail("AREA_TILE_RETRY_EVIDENCE_INVALID", `failed cell ${cell.cellId} is not retryable`);
      failedCellCount += 1;
    } else if (cell.category === "low-confidence-gap") {
      if (!cell.retryRecommended) fail("AREA_TILE_RETRY_EVIDENCE_INVALID", `low-confidence cell ${cell.cellId} is not retryable`);
      lowConfidenceCellCount += 1;
    }
  }
  if (actualRetryCells !== expectedRetryCells) {
    fail("AREA_TILE_RETRY_EVIDENCE_INVALID", "gap classification retry summary does not match its cells");
  }
  return { failedCellCount, lowConfidenceCellCount };
}

function createRetryIntent(checkpoint, tiles, createdAtMillis) {
  const payload = retryIntentIdentity({
    jobId: checkpoint.jobId,
    planId: checkpoint.plan.planId,
    sourceRevision: checkpoint.revision,
    targetRevision: checkpoint.revision + 1,
    sourceCheckpointState: checkpoint.state,
    createdAtMillis,
    policy: RETRY_SELECTION_POLICY,
    tiles,
  });
  return {
    schemaVersion: AREA_TILE_RETRY_SCHEMA_VERSION,
    retryVersion: AREA_TILE_RETRY_VERSION,
    recordType: "area-tile-retry-intent",
    operationId: `retry-${sha256Json(payload).slice(7, 39)}`,
    ...payload,
  };
}

function retryIntentIdentity({
  jobId,
  planId,
  sourceRevision,
  targetRevision,
  sourceCheckpointState,
  createdAtMillis,
  policy,
  tiles,
}) {
  return {
    jobId,
    planId,
    sourceRevision,
    targetRevision,
    sourceCheckpointState,
    createdAtMillis,
    policy: retryPolicyIdentity(policy),
    tiles: tiles.map((tile) => ({
      tileId: tile.tileId,
      sourceState: tile.sourceState,
      selectionRole: tile.selectionRole,
      repeatCompleted: tile.repeatCompleted,
      reasonCodes: [...tile.reasonCodes],
      sourceOutputAttempt: tile.sourceOutputAttempt,
      sourceOutputState: tile.sourceOutputState,
      sourceOutputSha256: tile.sourceOutputSha256,
      failedCellCount: tile.failedCellCount,
      lowConfidenceCellCount: tile.lowConfidenceCellCount,
    })),
  };
}

function retryPolicyIdentity(policy) {
  return {
    selectionModel: policy.selectionModel,
    coverageQaSchemaVersion: policy.coverageQaSchemaVersion,
    gapClassificationSchemaVersion: policy.gapClassificationSchemaVersion,
    classifierVersion: policy.classifierVersion,
    qualityCategories: [...policy.qualityCategories],
  };
}

function readRetryIntent(root, checkpoint, maxPartialResultBytes) {
  const path = retryIntentPath(root, checkpoint.jobId);
  let value;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw asCheckpointError(error, "AREA_TILE_RETRY_INTENT_INVALID", "retry intent could not be read");
  }
  return validateRetryIntent(root, value, checkpoint, maxPartialResultBytes);
}

function validateRetryIntent(root, value, checkpoint, maxPartialResultBytes) {
  if (!isPlainObject(value)) fail("AREA_TILE_RETRY_INTENT_INVALID", "retry intent must be an object");
  assertExactKeys(value, [
    "schemaVersion",
    "retryVersion",
    "recordType",
    "operationId",
    "jobId",
    "planId",
    "sourceRevision",
    "targetRevision",
    "sourceCheckpointState",
    "createdAtMillis",
    "policy",
    "tiles",
  ], "AREA_TILE_RETRY_INTENT_INVALID", "retry intent");
  if (
    value.schemaVersion !== AREA_TILE_RETRY_SCHEMA_VERSION
    || value.retryVersion !== AREA_TILE_RETRY_VERSION
    || value.recordType !== "area-tile-retry-intent"
  ) {
    fail("AREA_TILE_RETRY_INTENT_INVALID", "retry intent schema or version is unsupported");
  }
  if (value.jobId !== checkpoint.jobId || value.planId !== checkpoint.plan.planId) {
    fail("AREA_TILE_RETRY_INTENT_INVALID", "retry intent identity does not match its checkpoint");
  }
  if (
    !Number.isSafeInteger(value.sourceRevision) || value.sourceRevision < 1
    || value.targetRevision !== value.sourceRevision + 1
    || !RESUMABLE_JOB_STATES.includes(value.sourceCheckpointState)
    || !Number.isSafeInteger(value.createdAtMillis) || value.createdAtMillis < 0
  ) {
    fail("AREA_TILE_RETRY_INTENT_INVALID", "retry intent revision, state, or timestamp is invalid");
  }
  if (checkpoint.revision !== value.sourceRevision && checkpoint.revision !== value.targetRevision) {
    fail("AREA_TILE_RETRY_INTENT_STALE", "retry intent does not target the current checkpoint revision");
  }
  if (JSON.stringify(value.policy) !== JSON.stringify(retryPolicyIdentity(RETRY_SELECTION_POLICY))) {
    fail("AREA_TILE_RETRY_INTENT_INVALID", "retry intent policy is unsupported");
  }
  if (!Array.isArray(value.tiles) || value.tiles.length < 1 || value.tiles.length > checkpoint.tiles.length) {
    fail("AREA_TILE_RETRY_INTENT_INVALID", "retry intent tile selection is invalid");
  }

  const byId = new Map(checkpoint.tiles.map((tile) => [tile.tileId, tile]));
  const seen = new Set();
  let previousIndex = -1;
  let retryCandidateCount = 0;
  const tiles = value.tiles.map((entry) => {
    const normalized = validateRetryIntentTile(entry, byId, seen, previousIndex);
    previousIndex = normalized.index;
    if (normalized.entry.selectionRole === "retry-candidate") retryCandidateCount += 1;
    return normalized.entry;
  });
  if (retryCandidateCount < 1) fail("AREA_TILE_RETRY_INTENT_INVALID", "retry intent has no retry candidate");

  const payload = retryIntentIdentity({ ...value, tiles });
  const operationId = `retry-${sha256Json(payload).slice(7, 39)}`;
  if (value.operationId !== operationId) fail("AREA_TILE_RETRY_INTENT_INVALID", "retry intent operation id does not match");

  if (checkpoint.revision === value.sourceRevision) {
    if (checkpoint.state !== value.sourceCheckpointState || value.createdAtMillis <= checkpoint.updatedAtMillis) {
      fail("AREA_TILE_RETRY_INTENT_INVALID", "retry intent source snapshot does not match the checkpoint");
    }
    const expected = selectTilesForRetry(root, checkpoint, {}, maxPartialResultBytes);
    if (JSON.stringify(tiles) !== JSON.stringify(expected)) {
      fail("AREA_TILE_RETRY_INTENT_INVALID", "retry intent selection does not match source evidence");
    }
  } else {
    if (checkpoint.state !== "running" || checkpoint.updatedAtMillis !== value.createdAtMillis) {
      fail("AREA_TILE_RETRY_INTENT_INVALID", "retry intent target snapshot does not match the checkpoint");
    }
    const selectedIds = new Set(tiles.map((entry) => entry.tileId));
    for (const tile of checkpoint.tiles) {
      if (selectedIds.has(tile.tileId)) {
        if (!isResetQueuedTile(tile)) {
          fail("AREA_TILE_RETRY_INTENT_INVALID", `retry intent tile ${tile.tileId} target state is incomplete`);
        }
      } else if (tile.state !== "completed") {
        fail("AREA_TILE_RETRY_INTENT_INVALID", `retry intent stranded unselected tile ${tile.tileId}`);
      }
    }
    for (const entry of tiles) {
      const tile = byId.get(entry.tileId);
      validateRetryOutputBinding(tile, entry);
      const evidence = retryEvidenceForTile(
        root,
        checkpoint,
        tile,
        maxPartialResultBytes,
        entry.sourceState,
      );
      const expected = retrySelectionEntry(tile, entry.sourceState, evidence);
      if (JSON.stringify(entry) !== JSON.stringify(expected)) {
        fail("AREA_TILE_RETRY_INTENT_INVALID", `retry intent tile ${entry.tileId} evidence changed`);
      }
    }
  }
  return {
    schemaVersion: AREA_TILE_RETRY_SCHEMA_VERSION,
    retryVersion: AREA_TILE_RETRY_VERSION,
    recordType: "area-tile-retry-intent",
    operationId,
    ...payload,
  };
}

function validateRetryIntentTile(value, tilesById, seen, previousIndex) {
  if (!isPlainObject(value)) fail("AREA_TILE_RETRY_INTENT_INVALID", "retry intent tile entry must be an object");
  assertExactKeys(value, [
    "tileId",
    "sourceState",
    "selectionRole",
    "repeatCompleted",
    "reasonCodes",
    "sourceOutputAttempt",
    "sourceOutputState",
    "sourceOutputSha256",
    "failedCellCount",
    "lowConfidenceCellCount",
  ], "AREA_TILE_RETRY_INTENT_INVALID", "retry intent tile");
  const tile = tilesById.get(value.tileId);
  if (!tile || seen.has(value.tileId) || tile.index <= previousIndex) {
    fail("AREA_TILE_RETRY_INTENT_INVALID", "retry intent tiles must be unique and plan ordered");
  }
  if (!AREA_TILE_STATES.includes(value.sourceState)) {
    fail("AREA_TILE_RETRY_INTENT_INVALID", `retry intent tile ${value.tileId} source state is invalid`);
  }
  if (value.selectionRole !== "retry-candidate" && value.selectionRole !== "unfinished-companion") {
    fail("AREA_TILE_RETRY_INTENT_INVALID", `retry intent tile ${value.tileId} selection role is invalid`);
  }
  if (typeof value.repeatCompleted !== "boolean" || value.repeatCompleted !== (value.sourceState === "completed")) {
    fail("AREA_TILE_RETRY_INTENT_INVALID", `retry intent tile ${value.tileId} completed-repeat flag is invalid`);
  }
  const reasonCodes = normalizeRetryReasonCodes(value.reasonCodes, value.tileId);
  const failedCellCount = normalizeNonNegativeInteger(value.failedCellCount, `retry tile ${value.tileId}.failedCellCount`);
  const lowConfidenceCellCount = normalizeNonNegativeInteger(
    value.lowConfidenceCellCount,
    `retry tile ${value.tileId}.lowConfidenceCellCount`,
  );
  if (value.selectionRole === "unfinished-companion") {
    if (
      value.sourceState === "completed"
      || JSON.stringify(reasonCodes) !== JSON.stringify(["unfinished-companion"])
      || value.sourceOutputAttempt !== null
      || value.sourceOutputState !== null
      || value.sourceOutputSha256 !== null
      || failedCellCount !== 0
      || lowConfidenceCellCount !== 0
    ) {
      fail("AREA_TILE_RETRY_INTENT_INVALID", `retry companion ${value.tileId} is not canonical`);
    }
  } else {
    if (reasonCodes.includes("unfinished-companion") || reasonCodes.length < 1) {
      fail("AREA_TILE_RETRY_INTENT_INVALID", `retry candidate ${value.tileId} has invalid reasons`);
    }
    if (reasonCodes.includes("qa-probes-failed") !== (failedCellCount > 0)) {
      fail("AREA_TILE_RETRY_INTENT_INVALID", `retry candidate ${value.tileId} failed-cell evidence is inconsistent`);
    }
    if (reasonCodes.includes("qa-low-confidence-gap") !== (lowConfidenceCellCount > 0)) {
      fail("AREA_TILE_RETRY_INTENT_INVALID", `retry candidate ${value.tileId} low-confidence evidence is inconsistent`);
    }
    validateRetryOutputBinding(tile, {
      ...value,
      reasonCodes,
      failedCellCount,
      lowConfidenceCellCount,
    });
  }
  seen.add(value.tileId);
  return {
    index: tile.index,
    entry: {
      tileId: value.tileId,
      sourceState: value.sourceState,
      selectionRole: value.selectionRole,
      repeatCompleted: value.repeatCompleted,
      reasonCodes,
      sourceOutputAttempt: value.sourceOutputAttempt,
      sourceOutputState: value.sourceOutputState,
      sourceOutputSha256: value.sourceOutputSha256,
      failedCellCount,
      lowConfidenceCellCount,
    },
  };
}

function normalizeRetryReasonCodes(value, tileId) {
  if (!Array.isArray(value) || value.length < 1 || value.length > RETRY_REASON_CODES.length) {
    fail("AREA_TILE_RETRY_INTENT_INVALID", `retry tile ${tileId} reason codes are invalid`);
  }
  const seen = new Set();
  let previous = -1;
  const normalized = value.map((item) => {
    const index = RETRY_REASON_CODES.indexOf(item);
    if (index < 0 || seen.has(item) || index <= previous) {
      fail("AREA_TILE_RETRY_INTENT_INVALID", `retry tile ${tileId} reason codes are not canonical`);
    }
    seen.add(item);
    previous = index;
    return item;
  });
  return normalized;
}

function validateRetryOutputBinding(tile, entry) {
  const hasOutput = entry.sourceOutputAttempt !== null
    || entry.sourceOutputState !== null
    || entry.sourceOutputSha256 !== null;
  if (!hasOutput) {
    if (
      entry.sourceOutputAttempt !== null
      || entry.sourceOutputState !== null
      || entry.sourceOutputSha256 !== null
      || entry.failedCellCount > 0
      || entry.lowConfidenceCellCount > 0
      || entry.reasonCodes.some((reason) => reason.startsWith("latest-output-") || reason.startsWith("qa-"))
    ) {
      fail("AREA_TILE_RETRY_INTENT_INVALID", `retry tile ${tile.tileId} output evidence is incomplete`);
    }
    return;
  }
  if (
    !Number.isSafeInteger(entry.sourceOutputAttempt) || entry.sourceOutputAttempt < 1
    || !PARTIAL_RESULT_STATES.includes(entry.sourceOutputState)
    || !/^sha256:[a-f0-9]{64}$/.test(entry.sourceOutputSha256)
  ) {
    fail("AREA_TILE_RETRY_INTENT_INVALID", `retry tile ${tile.tileId} output binding is invalid`);
  }
  const output = tile.outputs.find((item) => item.attempt === entry.sourceOutputAttempt);
  if (!output || output.state !== entry.sourceOutputState || output.sha256 !== entry.sourceOutputSha256) {
    fail("AREA_TILE_RETRY_INTENT_INVALID", `retry tile ${tile.tileId} output binding does not match history`);
  }
}

function applyRetryIntent(root, checkpoint, rawIntent, { maxPartialResultBytes, faultInjector, recovering }) {
  const intent = validateRetryIntent(root, rawIntent, checkpoint, maxPartialResultBytes);
  if (checkpoint.revision === intent.sourceRevision) {
    const tileById = new Map(checkpoint.tiles.map((tile) => [tile.tileId, tile]));
    for (let index = 0; index < intent.tiles.length; index += 1) {
      const entry = intent.tiles[index];
      const tile = tileById.get(entry.tileId);
      resetTileForResume(tile, intent.createdAtMillis);
      if (tile.attempts > 0 || tile.outputs.length > 0) writeTileCheckpoint(root, checkpoint, tile);
      injectRetryFault(faultInjector, "tile-reset-persisted", intent, {
        tileId: tile.tileId,
        tileIndex: tile.index,
        selectionIndex: index,
        recovering,
      });
    }
    checkpoint.state = "running";
    checkpoint.revision = intent.targetRevision;
    checkpoint.updatedAtMillis = intent.createdAtMillis;
    checkpoint.summary = summarizeCheckpoint(checkpoint.tiles);
    validateCheckpoint(checkpoint, checkpoint.jobId);
    writeCheckpoint(root, checkpoint);
    injectRetryFault(faultInjector, "parent-committed", intent, { recovering });
  }
  verifyResumedSparseStates(root, checkpoint, intent);
  invalidateLatestMergePointer(root, checkpoint.jobId, "AREA_TILE_RETRY_WRITE_FAILED");
  injectRetryFault(faultInjector, "merge-pointer-invalidated", intent, { recovering });
  removeRetryIntent(root, checkpoint.jobId);
  return checkpoint;
}

function retryResult(intent, checkpoint) {
  const retryTiles = intent.tiles
    .filter((tile) => tile.selectionRole === "retry-candidate")
    .map((tile) => ({
      tileId: tile.tileId,
      sourceState: tile.sourceState,
      reasonCodes: [...tile.reasonCodes],
      failedCellCount: tile.failedCellCount,
      lowConfidenceCellCount: tile.lowConfidenceCellCount,
    }));
  return {
    schemaVersion: AREA_TILE_RETRY_SCHEMA_VERSION,
    retryVersion: AREA_TILE_RETRY_VERSION,
    operationId: intent.operationId,
    sourceRevision: intent.sourceRevision,
    targetRevision: intent.targetRevision,
    retryTiles,
    resumedUnfinishedTileIds: intent.tiles
      .filter((tile) => tile.sourceState !== "completed")
      .map((tile) => tile.tileId),
    repeatedCompletedTileIds: intent.tiles
      .filter((tile) => tile.repeatCompleted)
      .map((tile) => tile.tileId),
    preservedCompletedTileIds: checkpoint.tiles
      .filter((tile) => tile.state === "completed")
      .map((tile) => tile.tileId),
    checkpoint,
  };
}

function injectRetryFault(faultInjector, phase, intent, details) {
  if (!faultInjector) return;
  faultInjector(phase, {
    operationId: intent.operationId,
    sourceRevision: intent.sourceRevision,
    targetRevision: intent.targetRevision,
    ...(details ?? {}),
  });
}

function retryIntentPath(root, jobId) {
  return join(jobDirectory(root, jobId), RETRY_INTENT_FILE);
}

function removeRetryIntent(root, jobId) {
  try {
    rmSync(retryIntentPath(root, jobId), { force: true });
    syncDirectoryBestEffort(jobDirectory(root, jobId));
  } catch (error) {
    throw asCheckpointError(error, "AREA_TILE_RETRY_WRITE_FAILED", "retry intent could not be finalized");
  }
}

function injectResumeFault(faultInjector, phase, intent, details) {
  if (!faultInjector) return;
  faultInjector(phase, {
    operationId: intent.operationId,
    sourceRevision: intent.sourceRevision,
    targetRevision: intent.targetRevision,
    ...(details ?? {}),
  });
}

function resumeIntentPath(root, jobId) {
  return join(jobDirectory(root, jobId), RESUME_INTENT_FILE);
}

function invalidateLatestMergePointer(root, jobId, errorCode = "AREA_TILE_RESUME_WRITE_FAILED") {
  const mergesDirectory = join(jobDirectory(root, jobId), "merges");
  const pointer = join(mergesDirectory, "latest.json");
  if (!existsSync(pointer)) return;
  try {
    rmSync(pointer, { force: true });
    syncDirectoryBestEffort(mergesDirectory);
  } catch (error) {
    throw asCheckpointError(error, errorCode, "stale merge pointer could not be invalidated");
  }
}

function removeResumeIntent(root, jobId) {
  try {
    rmSync(resumeIntentPath(root, jobId), { force: true });
    syncDirectoryBestEffort(jobDirectory(root, jobId));
  } catch (error) {
    throw asCheckpointError(error, "AREA_TILE_RESUME_WRITE_FAILED", "resume intent could not be finalized");
  }
}

function readCheckpoint(root, jobId, options) {
  const path = join(jobDirectory(root, jobId), "checkpoint.json");
  let checkpoint;
  try {
    checkpoint = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (!existsSync(path)) fail("AREA_TILE_CHECKPOINT_NOT_FOUND", "checkpoint does not exist");
    throw asCheckpointError(error, "AREA_TILE_CHECKPOINT_INVALID", "checkpoint JSON could not be read");
  }
  const plan = validateCheckpoint(checkpoint, jobId);
  const resumePath = resumeIntentPath(root, checkpoint.jobId);
  const retryPath = retryIntentPath(root, checkpoint.jobId);
  if (existsSync(resumePath) && existsSync(retryPath)) {
    fail("AREA_TILE_TRANSITION_CONFLICT", "resume and retry intents cannot coexist");
  }
  if (existsSync(resumePath)) {
    checkpoint = applyResumeIntent(root, checkpoint, readResumeIntent(root, checkpoint), {
      faultInjector: null,
      recovering: true,
    });
  } else if (existsSync(retryPath)) {
    checkpoint = applyRetryIntent(
      root,
      checkpoint,
      readRetryIntent(root, checkpoint, options.maxPartialResultBytes),
      {
        maxPartialResultBytes: options.maxPartialResultBytes,
        faultInjector: null,
        recovering: true,
      },
    );
  }

  let recovered = false;
  for (let index = 0; index < checkpoint.tiles.length; index += 1) {
    const tile = checkpoint.tiles[index];
    const statePath = join(
      jobDirectory(root, checkpoint.jobId),
      tileCheckpointRelativePath(tile.tileId),
    );
    if (existsSync(statePath)) {
      const persisted = readAndValidateTileCheckpoint(statePath, checkpoint, plan.tiles[index]);
      if (persisted.tile.updatedAtMillis > tile.updatedAtMillis) {
        checkpoint.tiles[index] = persisted.tile;
        recovered = true;
      } else if (persisted.tile.updatedAtMillis === tile.updatedAtMillis) {
        if (JSON.stringify(persisted.tile) !== JSON.stringify(tile)) {
          fail("AREA_TILE_STATE_CONFLICT", `tile checkpoint ${tile.tileId} conflicts with the parent checkpoint`);
        }
      } else {
        fail("AREA_TILE_STATE_STALE", `tile checkpoint ${tile.tileId} is older than the parent checkpoint`);
      }
    } else if (tile.state !== "queued" || tile.attempts > 0) {
      fail("AREA_TILE_STATE_MISSING", `tile checkpoint ${tile.tileId} is missing`);
    }
  }

  for (const tile of checkpoint.tiles) {
    const recordedAttempts = new Set(tile.outputs.map((output) => output.attempt));
    if (tile.attempts > 0 && !recordedAttempts.has(tile.attempts)) {
      const candidate = join(
        jobDirectory(root, checkpoint.jobId),
        partialResultRelativePath(tile.tileId, tile.attempts),
      );
      if (existsSync(candidate) && options.recoverOrphans) {
        const recoveredPartial = readAndValidatePartial(
          root,
          checkpoint,
          tile,
          null,
          options.maxPartialResultBytes,
          tile.attempts,
        );
        applyRecoveredPartial(tile, recoveredPartial.output, recoveredPartial.wrapper);
        writeTileCheckpoint(root, checkpoint, tile);
        recovered = true;
      }
    }
  }

  if (checkpoint.state === "cancelled") {
    const cancellationTimestamp = nextTimestamp(checkpoint, options.now);
    for (const tile of checkpoint.tiles) {
      if (tile.state !== "running") continue;
      tile.state = "cancelled";
      tile.updatedAtMillis = cancellationTimestamp;
      tile.finishedAtMillis = cancellationTimestamp;
      tile.lastError = "job-cancelled-before-partial-output";
      writeTileCheckpoint(root, checkpoint, tile);
      recovered = true;
    }
  }

  if (recovered) {
    checkpoint.revision += 1;
    checkpoint.updatedAtMillis = nextTimestamp(checkpoint, options.now);
    checkpoint.state = deriveJobState(checkpoint);
    checkpoint.summary = summarizeCheckpoint(checkpoint.tiles);
    validateCheckpoint(checkpoint, jobId);
    writeCheckpoint(root, checkpoint);
  }

  if (options.verifyOutputs) {
    for (const tile of checkpoint.tiles) {
      for (const output of tile.outputs) {
        readAndValidatePartial(root, checkpoint, tile, output, options.maxPartialResultBytes);
      }
    }
  }
  return checkpoint;
}

function validateCheckpoint(checkpoint, expectedJobId = null) {
  if (!isPlainObject(checkpoint)) fail("AREA_TILE_CHECKPOINT_INVALID", "checkpoint must be an object");
  assertExactKeys(checkpoint, [
    "schemaVersion",
    "storeVersion",
    "taskType",
    "jobId",
    "state",
    "revision",
    "createdAtMillis",
    "updatedAtMillis",
    "plan",
    "collectionSettings",
    "collectionSettingsFingerprint",
    "summary",
    "tiles",
  ], "AREA_TILE_CHECKPOINT_INVALID", "checkpoint");
  if (![AREA_TILE_CHECKPOINT_SCHEMA_VERSION, 2].includes(checkpoint.schemaVersion)) {
    fail("AREA_TILE_CHECKPOINT_SCHEMA_UNSUPPORTED", `checkpoint schema ${checkpoint.schemaVersion} is unsupported`);
  }
  if (checkpoint.storeVersion !== (checkpoint.schemaVersion === 2 ? "polygon-components-v2" : AREA_TILE_CHECKPOINT_STORE_VERSION)
    || checkpoint.taskType !== "area-tile-harvest" || checkpoint.plan?.schemaVersion !== checkpoint.schemaVersion) {
    fail("AREA_TILE_CHECKPOINT_SCHEMA_UNSUPPORTED", "checkpoint store or task type is unsupported");
  }
  const jobId = normalizeId(checkpoint.jobId, "checkpoint.jobId");
  if (expectedJobId && jobId !== expectedJobId) fail("AREA_TILE_CHECKPOINT_INVALID", "checkpoint jobId does not match its directory");
  if (!JOB_STATES.includes(checkpoint.state)) fail("AREA_TILE_CHECKPOINT_INVALID", `unsupported job state ${checkpoint.state}`);
  normalizePositiveInteger(checkpoint.revision, "checkpoint.revision");
  normalizeTimestamp(checkpoint.createdAtMillis, "checkpoint.createdAtMillis");
  normalizeTimestamp(checkpoint.updatedAtMillis, "checkpoint.updatedAtMillis");
  if (checkpoint.updatedAtMillis < checkpoint.createdAtMillis) {
    fail("AREA_TILE_CHECKPOINT_INVALID", "checkpoint updated time precedes creation time");
  }

  const plan = validateCheckpointPlan(checkpoint.plan);
  const settings = normalizeCollectionSettings(checkpoint.collectionSettings);
  if (JSON.stringify(settings) !== JSON.stringify(checkpoint.collectionSettings)) {
    fail("AREA_TILE_CHECKPOINT_INVALID", "collection settings are not canonical");
  }
  if (checkpoint.collectionSettingsFingerprint !== sha256Json(settings)) {
    fail("AREA_TILE_CHECKPOINT_INVALID", "collection settings fingerprint does not match");
  }
  if (!Array.isArray(checkpoint.tiles) || checkpoint.tiles.length !== plan.tiles.length) {
    fail("AREA_TILE_CHECKPOINT_INVALID", "checkpoint tile count does not match the deterministic plan");
  }

  const seenTileIds = new Set();
  for (let index = 0; index < checkpoint.tiles.length; index += 1) {
    validateCheckpointTile(checkpoint.tiles[index], plan.tiles[index], settings, checkpoint);
    if (seenTileIds.has(checkpoint.tiles[index].tileId)) {
      fail("AREA_TILE_CHECKPOINT_INVALID", `duplicate checkpoint tile ${checkpoint.tiles[index].tileId}`);
    }
    seenTileIds.add(checkpoint.tiles[index].tileId);
  }
  const summary = summarizeCheckpoint(checkpoint.tiles);
  if (JSON.stringify(summary) !== JSON.stringify(checkpoint.summary)) {
    fail("AREA_TILE_CHECKPOINT_INVALID", "checkpoint summary does not match tile records");
  }
  if (checkpoint.state === "queued" && checkpoint.tiles.some((tile) => tile.state !== "queued")) {
    fail("AREA_TILE_CHECKPOINT_INVALID", "queued job contains non-queued tiles");
  }
  if (checkpoint.state === "completed" && checkpoint.tiles.some((tile) => tile.state !== "completed")) {
    fail("AREA_TILE_CHECKPOINT_INVALID", "completed job contains unfinished tiles");
  }
  return plan;
}

function validateCheckpointPlan(value) {
  if (!isPlainObject(value)) fail("AREA_TILE_CHECKPOINT_INVALID", "checkpoint plan must be an object");
  if (
    ![AREA_POLYGON_TILING_SCHEMA_VERSION, AREA_REGION_TILING_SCHEMA_VERSION].includes(value.schemaVersion)
    || value.generatorVersion !== (value.schemaVersion === 2 ? AREA_REGION_TILING_GENERATOR_VERSION : AREA_POLYGON_TILING_GENERATOR_VERSION)
  ) {
    fail("AREA_TILE_CHECKPOINT_SCHEMA_UNSUPPORTED", "checkpoint references an unsupported tile plan");
  }
  let plan;
  try {
    plan = planDeterministicPolygonTiles({
      ...(value.schemaVersion === 2 ? { regionGeometry: value.regionGeometry } : { boundsCoordinates: value.canonicalPolygon }),
      targetTileSizeMeters: value.options?.targetTileSizeMeters,
    });
  } catch (error) {
    throw asCheckpointError(error, "AREA_TILE_CHECKPOINT_INVALID", "checkpoint tile plan is invalid");
  }
  if (JSON.stringify(checkpointPlanMetadata(plan)) !== JSON.stringify(value)) {
    fail("AREA_TILE_CHECKPOINT_INVALID", "checkpoint plan metadata does not match the authoritative tiler");
  }
  return plan;
}

function validateCheckpointTile(tile, plannedTile, settings, checkpoint) {
  if (!isPlainObject(tile)) fail("AREA_TILE_CHECKPOINT_INVALID", "tile record must be an object");
  assertExactKeys(tile, [
    "tileId",
    "index",
    "row",
    "column",
    "bounds",
    "strategy",
    "crawlingDistanceMeters",
    "state",
    "attempts",
    "plannedProbeCount",
    "checkedProbeCount",
    "uniquePanoIdCount",
    "createdAtMillis",
    "updatedAtMillis",
    "startedAtMillis",
    "finishedAtMillis",
    "lastError",
    "outputs",
    ...(checkpoint.schemaVersion === 2 ? ["componentId", "regionGeometry"] : []),
  ], "AREA_TILE_CHECKPOINT_INVALID", `tile ${plannedTile.tileId}`);
  for (const field of ["tileId", "index", "row", "column", "bounds", ...(checkpoint.schemaVersion === 2 ? ["componentId", "regionGeometry"] : [])]) {
    if (JSON.stringify(tile[field]) !== JSON.stringify(plannedTile[field])) {
      fail("AREA_TILE_CHECKPOINT_INVALID", `tile ${plannedTile.tileId} ${field} does not match its plan`);
    }
  }
  if (tile.strategy !== settings.strategy || tile.crawlingDistanceMeters !== settings.crawlingDistanceMeters) {
    fail("AREA_TILE_CHECKPOINT_INVALID", `tile ${tile.tileId} collection settings do not match the job`);
  }
  if (!AREA_TILE_STATES.includes(tile.state)) fail("AREA_TILE_CHECKPOINT_INVALID", `tile ${tile.tileId} has unsupported state`);
  const attempts = normalizeNonNegativeInteger(tile.attempts, `tile ${tile.tileId}.attempts`);
  const planned = normalizeNonNegativeInteger(tile.plannedProbeCount, `tile ${tile.tileId}.plannedProbeCount`);
  const checked = normalizeNonNegativeInteger(tile.checkedProbeCount, `tile ${tile.tileId}.checkedProbeCount`);
  normalizeNonNegativeInteger(tile.uniquePanoIdCount, `tile ${tile.tileId}.uniquePanoIdCount`);
  if (checked > planned) fail("AREA_TILE_CHECKPOINT_INVALID", `tile ${tile.tileId} checked probes exceed planned probes`);
  normalizeTimestamp(tile.createdAtMillis, `tile ${tile.tileId}.createdAtMillis`);
  normalizeTimestamp(tile.updatedAtMillis, `tile ${tile.tileId}.updatedAtMillis`);
  normalizeNullableTimestamp(tile.startedAtMillis, `tile ${tile.tileId}.startedAtMillis`);
  normalizeNullableTimestamp(tile.finishedAtMillis, `tile ${tile.tileId}.finishedAtMillis`);
  if (typeof tile.lastError !== "string" || tile.lastError.length > MAX_ERROR_LENGTH) {
    fail("AREA_TILE_CHECKPOINT_INVALID", `tile ${tile.tileId} lastError is invalid`);
  }
  if (!Array.isArray(tile.outputs) || tile.outputs.length > attempts) {
    fail("AREA_TILE_CHECKPOINT_INVALID", `tile ${tile.tileId} outputs exceed attempts`);
  }
  const outputAttempts = new Set();
  for (const output of tile.outputs) {
    validateOutputRecord(output, tile);
    if (outputAttempts.has(output.attempt)) fail("AREA_TILE_CHECKPOINT_INVALID", `tile ${tile.tileId} repeats output attempt`);
    outputAttempts.add(output.attempt);
  }
  for (let index = 1; index < tile.outputs.length; index += 1) {
    if (tile.outputs[index].attempt <= tile.outputs[index - 1].attempt) {
      fail("AREA_TILE_CHECKPOINT_INVALID", `tile ${tile.tileId} outputs are not ordered by attempt`);
    }
  }
  if (tile.state === "queued" && !isResetQueuedTile(tile)) {
    fail("AREA_TILE_CHECKPOINT_INVALID", `queued tile ${tile.tileId} retains current-attempt state`);
  }
  if (tile.state === "running" && attempts < 1) fail("AREA_TILE_CHECKPOINT_INVALID", `running tile ${tile.tileId} has no attempt`);
  const latest = tile.outputs.at(-1);
  if (tile.state !== "queued" && latest?.attempt === attempts) {
    if (latest.state !== tile.state) fail("AREA_TILE_CHECKPOINT_INVALID", `tile ${tile.tileId} state differs from its latest output`);
    if (
      latest.summary.plannedProbeCount !== tile.plannedProbeCount
      || latest.summary.checkedProbeCount !== tile.checkedProbeCount
      || latest.summary.uniquePanoIdCount !== tile.uniquePanoIdCount
    ) {
      fail("AREA_TILE_CHECKPOINT_INVALID", `tile ${tile.tileId} counters differ from its latest output`);
    }
    if (tile.updatedAtMillis !== latest.savedAtMillis || tile.finishedAtMillis !== latest.savedAtMillis) {
      fail("AREA_TILE_CHECKPOINT_INVALID", `tile ${tile.tileId} timestamps differ from its latest output`);
    }
  }
  if (tile.state === "completed" && (!latest || latest.attempt !== attempts || latest.state !== "completed")) {
    fail("AREA_TILE_CHECKPOINT_INVALID", `completed tile ${tile.tileId} lacks its final partial output`);
  }
  if (tile.createdAtMillis !== checkpoint.createdAtMillis) {
    fail("AREA_TILE_CHECKPOINT_INVALID", `tile ${tile.tileId} creation time does not match the checkpoint`);
  }
}

function validateOutputRecord(output, tile) {
  if (!isPlainObject(output)) fail("AREA_TILE_CHECKPOINT_INVALID", `tile ${tile.tileId} output must be an object`);
  assertExactKeys(output, [
    "attempt",
    "state",
    "relativePath",
    "sha256",
    "bytes",
    "savedAtMillis",
    "summary",
  ], "AREA_TILE_CHECKPOINT_INVALID", `tile ${tile.tileId} output`);
  const attempt = normalizePositiveInteger(output.attempt, `tile ${tile.tileId} output.attempt`);
  if (attempt > tile.attempts) fail("AREA_TILE_CHECKPOINT_INVALID", `tile ${tile.tileId} output attempt exceeds tile attempts`);
  if (!PARTIAL_RESULT_STATES.includes(output.state)) fail("AREA_TILE_CHECKPOINT_INVALID", `tile ${tile.tileId} output state is invalid`);
  const expectedPath = partialResultRelativePath(tile.tileId, attempt);
  if (output.relativePath !== expectedPath) fail("AREA_TILE_CHECKPOINT_INVALID", `tile ${tile.tileId} output path is not canonical`);
  if (!/^sha256:[a-f0-9]{64}$/.test(output.sha256)) fail("AREA_TILE_CHECKPOINT_INVALID", `tile ${tile.tileId} output hash is invalid`);
  normalizePositiveInteger(output.bytes, `tile ${tile.tileId} output.bytes`);
  normalizeTimestamp(output.savedAtMillis, `tile ${tile.tileId} output.savedAtMillis`);
  validatePartialSummary(output.summary, tile, output.state);
}

function readAndValidateTileCheckpoint(path, checkpoint, plannedTile) {
  let wrapper;
  try {
    wrapper = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw asCheckpointError(error, "AREA_TILE_STATE_INVALID", `tile checkpoint ${plannedTile.tileId} could not be read`);
  }
  if (!isPlainObject(wrapper)) fail("AREA_TILE_STATE_INVALID", "tile checkpoint must be an object");
  assertExactKeys(wrapper, [
    "schemaVersion",
    "stateVersion",
    "recordType",
    "jobId",
    "planId",
    "collectionSettingsFingerprint",
    "savedAtMillis",
    "tile",
  ], "AREA_TILE_STATE_INVALID", `tile checkpoint ${plannedTile.tileId}`);
  if (
    wrapper.schemaVersion !== AREA_TILE_STATE_SCHEMA_VERSION
    || wrapper.stateVersion !== AREA_TILE_STATE_VERSION
    || wrapper.recordType !== "area-tile-state"
  ) {
    fail("AREA_TILE_STATE_SCHEMA_UNSUPPORTED", `tile checkpoint ${plannedTile.tileId} schema is unsupported`);
  }
  if (
    wrapper.jobId !== checkpoint.jobId
    || wrapper.planId !== checkpoint.plan.planId
    || wrapper.collectionSettingsFingerprint !== checkpoint.collectionSettingsFingerprint
  ) {
    fail("AREA_TILE_STATE_INVALID", `tile checkpoint ${plannedTile.tileId} identity does not match its parent`);
  }
  normalizeTimestamp(wrapper.savedAtMillis, "tileCheckpoint.savedAtMillis");
  validateCheckpointTile(wrapper.tile, plannedTile, checkpoint.collectionSettings, checkpoint);
  if (wrapper.savedAtMillis !== wrapper.tile.updatedAtMillis) {
    fail("AREA_TILE_STATE_INVALID", `tile checkpoint ${plannedTile.tileId} saved time does not match its tile`);
  }
  return wrapper;
}

function readAndValidatePartial(root, checkpoint, tile, expectedOutput, maxBytes, attemptOverride = null) {
  const attempt = attemptOverride ?? expectedOutput?.attempt;
  const relativePath = partialResultRelativePath(tile.tileId, attempt);
  const path = join(jobDirectory(root, checkpoint.jobId), relativePath);
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    throw asCheckpointError(error, "AREA_TILE_PARTIAL_MISSING", `partial output for ${tile.tileId} attempt ${attempt} is missing`);
  }
  if (bytes.length > maxBytes) fail("AREA_TILE_PARTIAL_TOO_LARGE", `partial output for ${tile.tileId} exceeds the configured limit`);
  let wrapper;
  try {
    wrapper = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    throw asCheckpointError(error, "AREA_TILE_PARTIAL_INVALID", `partial output for ${tile.tileId} is not valid JSON`);
  }
  validatePartialWrapper(wrapper, checkpoint, tile, attempt);
  const output = outputRecord(relativePath, bytes, wrapper);
  if (expectedOutput && JSON.stringify(output) !== JSON.stringify(expectedOutput)) {
    fail("AREA_TILE_PARTIAL_HASH_MISMATCH", `partial output for ${tile.tileId} does not match its checkpoint reference`);
  }
  return { bytes, wrapper, output };
}

function validatePartialWrapper(wrapper, checkpoint, tile, attempt) {
  if (!isPlainObject(wrapper)) fail("AREA_TILE_PARTIAL_INVALID", "partial result must be an object");
  assertExactKeys(wrapper, [
    "schemaVersion",
    "resultVersion",
    "resultType",
    "jobId",
    "planId",
    "tileId",
    "attempt",
    "state",
    "savedAtMillis",
    "error",
    "summary",
    "result",
  ], "AREA_TILE_PARTIAL_INVALID", "partial result");
  if (
    wrapper.schemaVersion !== AREA_TILE_PARTIAL_RESULT_SCHEMA_VERSION
    || wrapper.resultVersion !== AREA_TILE_PARTIAL_RESULT_VERSION
    || wrapper.resultType !== "area-tile-partial-result"
  ) {
    fail("AREA_TILE_PARTIAL_SCHEMA_UNSUPPORTED", "partial result schema is unsupported");
  }
  if (
    wrapper.jobId !== checkpoint.jobId
    || wrapper.planId !== checkpoint.plan.planId
    || wrapper.tileId !== tile.tileId
    || wrapper.attempt !== attempt
  ) {
    fail("AREA_TILE_PARTIAL_INVALID", "partial result identity does not match its checkpoint tile");
  }
  if (!PARTIAL_RESULT_STATES.includes(wrapper.state)) fail("AREA_TILE_PARTIAL_INVALID", "partial result state is unsupported");
  normalizeTimestamp(wrapper.savedAtMillis, "partialResult.savedAtMillis");
  if (typeof wrapper.error !== "string" || wrapper.error.length > MAX_ERROR_LENGTH) {
    fail("AREA_TILE_PARTIAL_INVALID", "partial result error is invalid");
  }
  validateJsonPayload(wrapper.result, "partialResult.result");
  const summary = summarizePartialResult(wrapper.result, tile, wrapper.state);
  if (JSON.stringify(summary) !== JSON.stringify(wrapper.summary)) {
    fail("AREA_TILE_PARTIAL_INVALID", "partial result summary does not match its payload");
  }
}

function applyRecoveredPartial(tile, output, wrapper) {
  tile.state = wrapper.state;
  tile.plannedProbeCount = wrapper.summary.plannedProbeCount;
  tile.checkedProbeCount = wrapper.summary.checkedProbeCount;
  tile.uniquePanoIdCount = wrapper.summary.uniquePanoIdCount;
  tile.updatedAtMillis = wrapper.savedAtMillis;
  tile.finishedAtMillis = wrapper.savedAtMillis;
  tile.lastError = wrapper.error;
  tile.outputs.push(output);
}

function summarizePartialResult(result, tile, state) {
  if (!isPlainObject(result)) fail("AREA_TILE_PARTIAL_INVALID", "partial result payload must be an object");
  const qaSummary = result?.coverageQa?.probeSummary;
  const resultPlanned = optionalNonNegativeInteger(qaSummary?.plannedProbes, "result.coverageQa.probeSummary.plannedProbes");
  const resultChecked = optionalNonNegativeInteger(
    result?.checkedLocations ?? qaSummary?.checkedProbes,
    "result.checkedLocations",
  );
  let plannedProbeCount = resultPlanned ?? tile.plannedProbeCount;
  const checkedProbeCount = resultChecked ?? 0;
  if (plannedProbeCount === 0 && checkedProbeCount > 0) plannedProbeCount = checkedProbeCount;
  if (tile.plannedProbeCount > 0 && resultPlanned !== null && tile.plannedProbeCount !== resultPlanned) {
    fail("AREA_TILE_PARTIAL_INVALID", "partial result planned probe count differs from the running tile");
  }
  if (checkedProbeCount > plannedProbeCount) {
    fail("AREA_TILE_PARTIAL_INVALID", "partial result checked probes exceed planned probes");
  }
  if (state === "completed" && checkedProbeCount !== plannedProbeCount) {
    fail("AREA_TILE_PARTIAL_INVALID", "completed partial result must account for every planned probe");
  }

  if (result.successResults !== undefined && !Array.isArray(result.successResults)) {
    fail("AREA_TILE_PARTIAL_INVALID", "partial result successResults must be an array");
  }
  if (result.errorResults !== undefined && !Array.isArray(result.errorResults)) {
    fail("AREA_TILE_PARTIAL_INVALID", "partial result errorResults must be an array");
  }
  if (result.uniquePanoIds !== undefined && !Array.isArray(result.uniquePanoIds)) {
    fail("AREA_TILE_PARTIAL_INVALID", "partial result uniquePanoIds must be an array");
  }
  const successResults = result.successResults ?? [];
  const errorResults = result.errorResults ?? [];
  const uniqueIds = result.uniquePanoIds !== undefined
    ? result.uniquePanoIds.map((value) => {
      if (typeof value !== "string" || !value.trim()) {
        fail("AREA_TILE_PARTIAL_INVALID", "partial result uniquePanoIds must contain non-empty strings");
      }
      return value.trim();
    })
    : successResults.map((value) => {
      if (typeof value?.panoId !== "string" || !value.panoId.trim()) {
        fail("AREA_TILE_PARTIAL_INVALID", "partial result successResults must contain panoId strings");
      }
      return value.panoId.trim();
    });
  if (new Set(uniqueIds).size !== uniqueIds.length) {
    fail("AREA_TILE_PARTIAL_INVALID", "partial result uniquePanoIds contains duplicates");
  }
  return {
    plannedProbeCount,
    checkedProbeCount,
    uniquePanoIdCount: uniqueIds.length,
    successResultCount: successResults.length,
    errorResultCount: errorResults.length,
  };
}

function validatePartialSummary(summary, tile, state) {
  if (!isPlainObject(summary)) fail("AREA_TILE_CHECKPOINT_INVALID", `tile ${tile.tileId} output summary is invalid`);
  assertExactKeys(summary, [
    "plannedProbeCount",
    "checkedProbeCount",
    "uniquePanoIdCount",
    "successResultCount",
    "errorResultCount",
  ], "AREA_TILE_CHECKPOINT_INVALID", `tile ${tile.tileId} output summary`);
  const planned = normalizeNonNegativeInteger(summary.plannedProbeCount, "output.summary.plannedProbeCount");
  const checked = normalizeNonNegativeInteger(summary.checkedProbeCount, "output.summary.checkedProbeCount");
  normalizeNonNegativeInteger(summary.uniquePanoIdCount, "output.summary.uniquePanoIdCount");
  normalizeNonNegativeInteger(summary.successResultCount, "output.summary.successResultCount");
  normalizeNonNegativeInteger(summary.errorResultCount, "output.summary.errorResultCount");
  if (checked > planned) fail("AREA_TILE_CHECKPOINT_INVALID", `tile ${tile.tileId} output checked probes exceed planned probes`);
  if (state === "completed" && checked !== planned) {
    fail("AREA_TILE_CHECKPOINT_INVALID", `tile ${tile.tileId} completed output is incomplete`);
  }
}

function summarizeCheckpoint(tiles) {
  const summary = {
    tilesTotal: tiles.length,
    queuedTiles: 0,
    runningTiles: 0,
    completedTiles: 0,
    cancelledTiles: 0,
    failedTiles: 0,
    needsRetryTiles: 0,
    plannedProbes: 0,
    checkedProbes: 0,
    tileUniquePanoIdSum: 0,
    partialOutputCount: 0,
  };
  for (const tile of tiles) {
    summary[`${camelState(tile.state)}Tiles`] += 1;
    summary.plannedProbes += tile.plannedProbeCount;
    summary.checkedProbes += tile.checkedProbeCount;
    summary.tileUniquePanoIdSum += tile.uniquePanoIdCount;
    summary.partialOutputCount += tile.outputs.length;
  }
  return summary;
}

function deriveJobState(checkpoint) {
  if (checkpoint.state === "cancelled") return "cancelled";
  if (checkpoint.tiles.every((tile) => tile.state === "completed")) return "completed";
  if (checkpoint.tiles.every((tile) => tile.state === "queued")) return "queued";
  return "running";
}

function camelState(state) {
  return state === "needs-retry" ? "needsRetry" : state;
}

function checkpointPlanMetadata(plan) {
  return {
    schemaVersion: plan.schemaVersion,
    generatorVersion: plan.generatorVersion,
    planId: plan.planId,
    fingerprint: plan.fingerprint,
    ...(plan.schemaVersion === 2 ? { regionGeometry: plan.regionGeometry } : { canonicalPolygon: plan.canonicalPolygon }),
    options: plan.options,
    grid: plan.grid,
    summary: plan.summary,
  };
}

function validateAuthoritativePlan(value) {
  if (!isPlainObject(value)) fail("AREA_TILE_CHECKPOINT_PLAN_INVALID", "plan must be an object");
  let expected;
  try {
    expected = planDeterministicPolygonTiles({
      ...(value.schemaVersion === 2 ? { regionGeometry: value.regionGeometry } : { boundsCoordinates: value.canonicalPolygon }),
      targetTileSizeMeters: value.options?.targetTileSizeMeters,
    });
  } catch (error) {
    throw asCheckpointError(error, "AREA_TILE_CHECKPOINT_PLAN_INVALID", "plan geometry is invalid");
  }
  if (JSON.stringify(expected) !== JSON.stringify(value)) {
    fail("AREA_TILE_CHECKPOINT_PLAN_INVALID", "plan does not match the authoritative deterministic tiler");
  }
  return expected;
}

function normalizeCollectionSettings(value = {}) {
  if (!isPlainObject(value)) fail("AREA_TILE_CHECKPOINT_CONFIG_INVALID", "collectionSettings must be an object");
  const strategy = normalizeBoundedString(value.strategy ?? "custom", "collectionSettings.strategy", 64);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(strategy)) {
    fail("AREA_TILE_CHECKPOINT_CONFIG_INVALID", "collection strategy must use lowercase letters, numbers, and hyphens");
  }
  const crawlingDistanceMeters = Number(value.crawlingDistanceMeters ?? 463);
  if (!Number.isFinite(crawlingDistanceMeters) || crawlingDistanceMeters < 10 || crawlingDistanceMeters > 5_000) {
    fail("AREA_TILE_CHECKPOINT_CONFIG_INVALID", "crawlingDistanceMeters must be between 10 and 5000");
  }
  const sampleSize = normalizeNonNegativeInteger(value.filters?.sampleSize ?? 0, "collectionSettings.filters.sampleSize");
  return {
    strategy,
    crawlingDistanceMeters: Number(crawlingDistanceMeters.toFixed(3)),
    options: {
      outdoorOnly: Boolean(value.options?.outdoorOnly),
      searchType: normalizeBoundedString(value.options?.searchType ?? "", "collectionSettings.options.searchType", 128),
    },
    filters: {
      date: {
        from: normalizeBoundedString(value.filters?.date?.from ?? "", "collectionSettings.filters.date.from", 32),
        to: normalizeBoundedString(value.filters?.date?.to ?? "", "collectionSettings.filters.date.to", 32),
      },
      copyright: normalizeBoundedString(value.filters?.copyright ?? "", "collectionSettings.filters.copyright", 256),
      sampleSize,
    },
  };
}

function validateJsonPayload(value, label) {
  const stack = [{ value, path: label, depth: 0 }];
  const seen = new WeakSet();
  while (stack.length > 0) {
    const current = stack.pop();
    const item = current.value;
    if (item === null || typeof item === "boolean") continue;
    if (typeof item === "number") {
      if (!Number.isFinite(item)) fail("AREA_TILE_PARTIAL_INVALID", `${current.path} contains a non-finite number`);
      continue;
    }
    if (typeof item === "string") {
      if (item.length > MAX_STRING_LENGTH) fail("AREA_TILE_PARTIAL_INVALID", `${current.path} contains an oversized string`);
      if (GOOGLE_API_KEY_PATTERN.test(item) || BEARER_PATTERN.test(item)) {
        GOOGLE_API_KEY_PATTERN.lastIndex = 0;
        BEARER_PATTERN.lastIndex = 0;
        fail("AREA_TILE_PARTIAL_SECRET_REJECTED", `${current.path} contains credential-shaped text`);
      }
      GOOGLE_API_KEY_PATTERN.lastIndex = 0;
      BEARER_PATTERN.lastIndex = 0;
      continue;
    }
    if (typeof item !== "object") fail("AREA_TILE_PARTIAL_INVALID", `${current.path} is not JSON serializable`);
    if (current.depth >= MAX_JSON_DEPTH) fail("AREA_TILE_PARTIAL_INVALID", `${current.path} exceeds maximum JSON depth`);
    if (seen.has(item)) fail("AREA_TILE_PARTIAL_INVALID", `${current.path} contains a circular reference`);
    seen.add(item);
    if (!Array.isArray(item) && !isPlainObject(item)) {
      fail("AREA_TILE_PARTIAL_INVALID", `${current.path} must contain only plain JSON objects`);
    }
    for (const [key, nested] of Object.entries(item)) {
      const normalizedKey = key.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (
        SECRET_KEYS.has(normalizedKey)
        || normalizedKey.startsWith("authorization")
        || SECRET_KEY_SUFFIXES.some((suffix) => normalizedKey.endsWith(suffix))
      ) {
        fail("AREA_TILE_PARTIAL_SECRET_REJECTED", `${current.path}.${key} is not allowed in persisted partial results`);
      }
      stack.push({ value: nested, path: `${current.path}.${key}`, depth: current.depth + 1 });
    }
  }
}

function outputRecord(relativePath, bytes, wrapper) {
  return {
    attempt: wrapper.attempt,
    state: wrapper.state,
    relativePath,
    sha256: `sha256:${crypto.createHash("sha256").update(bytes).digest("hex")}`,
    bytes: bytes.length,
    savedAtMillis: wrapper.savedAtMillis,
    summary: wrapper.summary,
  };
}

function atomicWriteJson(path, value, options = {}) {
  atomicWriteBytes(path, serializeJson(value), options);
}

function atomicWriteBytes(path, bytes, { exclusive = false } = {}) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (exclusive && existsSync(path)) fail("AREA_TILE_CHECKPOINT_EXISTS", "target file already exists");
  const temporary = join(
    dirname(path),
    `.${basename(path)}.${process.pid}.${crypto.randomUUID()}.tmp`,
  );
  let descriptor = null;
  try {
    descriptor = openSync(temporary, "wx", 0o600);
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
    if (exclusive) {
      try {
        linkSync(temporary, path);
      } catch (error) {
        if (error?.code === "EEXIST") fail("AREA_TILE_CHECKPOINT_EXISTS", "target file already exists");
        throw error;
      }
      rmSync(temporary, { force: true });
    } else {
      renameSync(temporary, path);
    }
    syncDirectoryBestEffort(dirname(path));
  } catch (error) {
    if (descriptor !== null) {
      try {
        closeSync(descriptor);
      } catch {
        // Best-effort cleanup follows.
      }
    }
    rmSync(temporary, { force: true });
    throw error;
  }
}

function syncDirectoryBestEffort(path) {
  let descriptor = null;
  try {
    descriptor = openSync(path, "r");
    fsyncSync(descriptor);
  } catch {
    // Windows does not consistently allow directory fsync; same-directory rename remains atomic.
  } finally {
    if (descriptor !== null) {
      try {
        closeSync(descriptor);
      } catch {
        // Nothing else can be done after a successful rename.
      }
    }
  }
}

function writeCheckpoint(root, checkpoint) {
  try {
    atomicWriteJson(join(jobDirectory(root, checkpoint.jobId), "checkpoint.json"), checkpoint);
  } catch (error) {
    throw asCheckpointError(error, "AREA_TILE_CHECKPOINT_WRITE_FAILED", "checkpoint could not be committed atomically");
  }
}

function writeTileCheckpoint(root, checkpoint, tile) {
  const wrapper = {
    schemaVersion: AREA_TILE_STATE_SCHEMA_VERSION,
    stateVersion: AREA_TILE_STATE_VERSION,
    recordType: "area-tile-state",
    jobId: checkpoint.jobId,
    planId: checkpoint.plan.planId,
    collectionSettingsFingerprint: checkpoint.collectionSettingsFingerprint,
    savedAtMillis: tile.updatedAtMillis,
    tile,
  };
  try {
    atomicWriteJson(
      join(jobDirectory(root, checkpoint.jobId), tileCheckpointRelativePath(tile.tileId)),
      wrapper,
    );
  } catch (error) {
    throw asCheckpointError(error, "AREA_TILE_STATE_WRITE_FAILED", `tile checkpoint ${tile.tileId} could not be committed`);
  }
}

function findTile(checkpoint, tileId) {
  const normalizedTileId = normalizeId(tileId, "tileId");
  const tile = checkpoint.tiles.find((item) => item.tileId === normalizedTileId);
  if (!tile) fail("AREA_TILE_CHECKPOINT_TILE_NOT_FOUND", "tile does not belong to this checkpoint");
  return tile;
}

function partialResultRelativePath(tileId, attempt) {
  const normalizedTileId = normalizeId(tileId, "tileId");
  const normalizedAttempt = normalizePositiveInteger(attempt, "attempt");
  return `tiles/${normalizedTileId}-attempt-${String(normalizedAttempt).padStart(4, "0")}.partial.json`;
}

function tileCheckpointRelativePath(tileId) {
  return `tiles/${normalizeId(tileId, "tileId")}.checkpoint.json`;
}

function jobDirectory(root, jobId) {
  return join(root, normalizeId(jobId, "jobId"));
}

function normalizeRootDirectory(value) {
  if (typeof value !== "string" || !value.trim()) {
    fail("AREA_TILE_CHECKPOINT_CONFIG_INVALID", "rootDir is required");
  }
  const root = resolve(value.trim());
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (!statSync(root).isDirectory()) fail("AREA_TILE_CHECKPOINT_CONFIG_INVALID", "rootDir is not a directory");
  } catch (error) {
    throw asCheckpointError(error, "AREA_TILE_CHECKPOINT_CONFIG_INVALID", "rootDir could not be prepared");
  }
  return root;
}

function normalizeId(value, label) {
  const normalized = String(value ?? "").trim();
  if (!SAFE_ID.test(normalized)) fail("AREA_TILE_CHECKPOINT_ID_INVALID", `${label} is invalid`);
  return normalized;
}

function normalizePartialState(value) {
  const state = String(value ?? "").trim();
  if (!PARTIAL_RESULT_STATES.includes(state)) {
    fail("AREA_TILE_CHECKPOINT_TRANSITION_INVALID", `partial result state ${state || "<empty>"} is unsupported`);
  }
  return state;
}

function normalizeError(value) {
  const normalized = String(value ?? "")
    .replace(GOOGLE_API_KEY_PATTERN, "<redacted-google-key>")
    .replace(BEARER_PATTERN, "Bearer <redacted>")
    .replace(URL_PATTERN, "<redacted-url>")
    .trim();
  return normalized.slice(0, MAX_ERROR_LENGTH);
}

function normalizeBoundedString(value, label, maximumLength) {
  const normalized = String(value ?? "").trim();
  if (normalized.length > maximumLength) fail("AREA_TILE_CHECKPOINT_CONFIG_INVALID", `${label} is too long`);
  return normalized;
}

function normalizeNonNegativeInteger(value, label) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) fail("AREA_TILE_CHECKPOINT_INVALID", `${label} must be a non-negative integer`);
  return number;
}

function optionalNonNegativeInteger(value, label) {
  if (value === undefined || value === null) return null;
  return normalizeNonNegativeInteger(value, label);
}

function normalizePositiveInteger(value, label, maximum = Number.MAX_SAFE_INTEGER) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > maximum) {
    fail("AREA_TILE_CHECKPOINT_INVALID", `${label} must be a positive integer`);
  }
  return number;
}

function normalizeTimestamp(value, label) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) fail("AREA_TILE_CHECKPOINT_INVALID", `${label} must be a timestamp`);
  return number;
}

function normalizeNullableTimestamp(value, label) {
  if (value === null) return null;
  return normalizeTimestamp(value, label);
}

function readClock(now) {
  const value = Number(now());
  if (!Number.isSafeInteger(value) || value < 0) fail("AREA_TILE_CHECKPOINT_CONFIG_INVALID", "clock must return a non-negative integer timestamp");
  return value;
}

function nextTimestamp(checkpoint, now) {
  return Math.max(readClock(now), checkpoint.updatedAtMillis + 1);
}

function sha256Json(value) {
  return `sha256:${crypto.createHash("sha256").update(serializeJson(value)).digest("hex")}`;
}

function serializeJson(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertExactKeys(value, expected, code, label) {
  const actual = Object.keys(value).sort();
  const normalizedExpected = [...expected].sort();
  if (JSON.stringify(actual) !== JSON.stringify(normalizedExpected)) {
    fail(code, `${label} contains missing or unsupported fields`);
  }
}

function deepFreeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const nested of Object.values(value)) deepFreeze(nested);
  return value;
}

function asCheckpointError(error, fallbackCode, fallbackMessage) {
  if (error instanceof AreaTileCheckpointError) return error;
  return new AreaTileCheckpointError(fallbackCode, fallbackMessage, { cause: error });
}

function fail(code, message) {
  throw new AreaTileCheckpointError(code, message);
}
