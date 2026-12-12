import crypto from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export const AREA_TILE_MERGE_SCHEMA_VERSION = 1;
export const AREA_TILE_MERGE_MANIFEST_SCHEMA_VERSION = 1;
export const AREA_TILE_MERGE_VERSION = "p6.4-global-tile-merge-v1";
export const AREA_TILE_MERGE_MANIFEST_VERSION = "p6.4-global-tile-merge-manifest-v1";

const TERMINAL_JOB_STATES = new Set(["completed", "cancelled", "failed"]);
const SAFE_PANO_ID = /^[A-Za-z0-9_-]{1,256}$/;
const SAFE_MERGE_ID = /^merge-[a-f0-9]{32}$/;
const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const RESERVED_RESULT_KEYS = new Set([
  "panoId",
  "sourceTiles",
  "observationCount",
  "conflictFields",
  "observations",
]);
const FILE_NAMES = Object.freeze({
  json: "area-metadata.json",
  panoidsTxt: "area-metadata.panoids.txt",
  metadataCsv: "area-metadata.metadata.csv",
  tilesJson: "area-metadata.tiles.json",
  summaryJson: "area-metadata.summary.json",
  manifestJson: "area-metadata.manifest.json",
});
const CSV_COLUMNS = Object.freeze([
  "panoid",
  "lat",
  "lng",
  "year",
  "month",
  "day",
  "copyright",
  "source",
  "status",
  "error",
  "source_tiles",
  "observation_count",
  "conflict_fields",
]);

export class AreaTileMergeError extends Error {
  constructor(code, message) {
    super(`${code}: ${message}`);
    this.name = "AreaTileMergeError";
    this.code = code;
  }
}

export function buildAreaTileMergeBundle({ checkpoint, partialResults } = {}) {
  validateCheckpointInput(checkpoint);
  if (!TERMINAL_JOB_STATES.has(checkpoint.state)) {
    fail("AREA_TILE_MERGE_NOT_READY", `checkpoint state ${checkpoint.state} is not terminal`);
  }

  const selected = validateSelectedPartialResults(checkpoint, partialResults);
  const source = buildSourceDescriptor(checkpoint, selected);
  const mergeId = `merge-${sha256(serializeCompact(source)).slice(0, 32)}`;
  const grouped = new Map();
  const errors = [];

  for (const entry of selected) {
    const result = entry.wrapper.result;
    const successResults = arrayOrEmpty(result.successResults, "successResults");
    const errorResults = arrayOrEmpty(result.errorResults, "errorResults");
    const uniquePanoIds = result.uniquePanoIds === undefined
      ? successResults.map((item) => normalizeSuccessPanoId(item))
      : arrayOrEmpty(result.uniquePanoIds, "uniquePanoIds").map(normalizePanoId);
    const tileIds = new Set(uniquePanoIds);

    for (const panoId of uniquePanoIds) {
      const group = getPanoGroup(grouped, panoId);
      group.sourceTiles.set(entry.tile.tileId, entry.tile.index);
    }

    successResults.forEach((rawMetadata, observationIndex) => {
      if (!isPlainObject(rawMetadata)) {
        fail("AREA_TILE_MERGE_INPUT_INVALID", `tile ${entry.tile.tileId} success result ${observationIndex} must be an object`);
      }
      assertSafeJsonKeys(rawMetadata, `tile ${entry.tile.tileId} success result ${observationIndex}`);
      const panoId = normalizeSuccessPanoId(rawMetadata);
      if (result.uniquePanoIds !== undefined && !tileIds.has(panoId)) {
        fail("AREA_TILE_MERGE_INPUT_INVALID", `tile ${entry.tile.tileId} success panoid is absent from uniquePanoIds`);
      }
      const group = getPanoGroup(grouped, panoId);
      group.sourceTiles.set(entry.tile.tileId, entry.tile.index);
      group.observations.push({
        tileId: entry.tile.tileId,
        tileIndex: entry.tile.index,
        attempt: entry.wrapper.attempt,
        savedAtMillis: entry.wrapper.savedAtMillis,
        observationIndex,
        metadata: cloneJson(rawMetadata),
      });
    });

    errorResults.forEach((rawError, errorIndex) => {
      assertSafeJsonKeys(rawError, `tile ${entry.tile.tileId} error result ${errorIndex}`);
      const normalized = isPlainObject(rawError) ? cloneJson(rawError) : { error: cloneJson(rawError) };
      normalized.sourceTile = entry.tile.tileId;
      normalized.sourceTileIndex = entry.tile.index;
      normalized.sourceAttempt = entry.wrapper.attempt;
      errors.push({
        tileIndex: entry.tile.index,
        attempt: entry.wrapper.attempt,
        errorIndex,
        value: normalized,
      });
    });
  }

  const successResults = [...grouped.values()]
    .sort((left, right) => compareText(left.panoId, right.panoId))
    .map(finalizePanoGroup);
  const uniquePanoIds = successResults.map((item) => item.panoId);
  const errorResults = errors
    .sort((left, right) => left.tileIndex - right.tileIndex
      || left.attempt - right.attempt
      || left.errorIndex - right.errorIndex)
    .map((item) => item.value);
  const selectedByTile = new Map(selected.map((entry) => [entry.tile.tileId, entry]));
  const tileSummaries = checkpoint.tiles.map((tile) => tileMergeSummary(tile, selectedByTile.get(tile.tileId)));
  const complete = checkpoint.state === "completed" && checkpoint.tiles.every((tile) => tile.state === "completed");
  const mergeState = complete ? "complete" : "partial";
  const conflictPanoIds = successResults.filter((item) => item.conflictFields.length > 0).length;
  const successObservations = successResults.reduce((sum, item) => sum + item.observationCount, 0);
  const counts = {
    plannedProbes: checkpoint.summary.plannedProbes,
    checkedLocations: checkpoint.summary.checkedProbes,
    tileUniquePanoIdSum: checkpoint.summary.tileUniquePanoIdSum,
    uniquePanoIds: uniquePanoIds.length,
    successResults: successResults.length,
    successObservations,
    conflictingPanoIds: conflictPanoIds,
    errorResults: errorResults.length,
  };
  const tileStates = checkpointTileStates(checkpoint.tiles);
  const durationMillis = Math.max(0, checkpoint.updatedAtMillis - checkpoint.createdAtMillis);
  const collectionSettings = cloneJson(checkpoint.collectionSettings);
  const document = {
    schemaVersion: AREA_TILE_MERGE_SCHEMA_VERSION,
    mergeVersion: AREA_TILE_MERGE_VERSION,
    resultType: "area-tile-merged-result",
    mergeId,
    jobId: checkpoint.jobId,
    planId: checkpoint.plan.planId,
    checkpointRevision: checkpoint.revision,
    state: mergeState,
    createdAtMillis: checkpoint.createdAtMillis,
    downloadTime: checkpoint.updatedAtMillis,
    durationMillis,
    input: {
      ...(checkpoint.plan.schemaVersion === 2
        ? { regionGeometry: cloneJson(checkpoint.plan.regionGeometry) }
        : { boundsCoordinates: cloneJson(checkpoint.plan.canonicalPolygon) }),
      crawlingDistanceMeters: collectionSettings.crawlingDistanceMeters,
      options: cloneJson(collectionSettings.options),
    },
    coverage: {
      strategy: collectionSettings.strategy,
      probeSpacingMeters: collectionSettings.crawlingDistanceMeters,
      tileCount: checkpoint.tiles.length,
    },
    filters: cloneJson(collectionSettings.filters),
    checkedLocations: counts.checkedLocations,
    successResults,
    errorResults,
    uniquePanoIds,
    tileSummaries,
    mergeSummary: {
      complete,
      counts,
      tileStates,
    },
  };
  const tileDocument = {
    schemaVersion: AREA_TILE_MERGE_SCHEMA_VERSION,
    mergeVersion: AREA_TILE_MERGE_VERSION,
    resultType: "area-tile-merge-tile-summary",
    mergeId,
    jobId: checkpoint.jobId,
    planId: checkpoint.plan.planId,
    checkpointRevision: checkpoint.revision,
    tiles: tileSummaries,
  };
  const summaryDocument = {
    schemaVersion: AREA_TILE_MERGE_SCHEMA_VERSION,
    mergeVersion: AREA_TILE_MERGE_VERSION,
    resultType: "area-tile-merge-summary",
    mergeId,
    jobId: checkpoint.jobId,
    planId: checkpoint.plan.planId,
    checkpointRevision: checkpoint.revision,
    checkpointState: checkpoint.state,
    state: mergeState,
    complete,
    createdAtMillis: checkpoint.createdAtMillis,
    finishedAtMillis: checkpoint.updatedAtMillis,
    durationMillis,
    counts,
    tileStates,
    files: cloneJson(FILE_NAMES),
  };
  const artifacts = [
    artifact("json", "merged-json", "application/json", FILE_NAMES.json, serializePretty(document), successResults.length),
    artifact("panoidsTxt", "panoids-txt", "text/plain", FILE_NAMES.panoidsTxt, serializePanoIds(uniquePanoIds), uniquePanoIds.length),
    artifact("metadataCsv", "metadata-csv", "text/csv", FILE_NAMES.metadataCsv, serializeMetadataCsv(successResults), successResults.length),
    artifact("tilesJson", "tiles-json", "application/json", FILE_NAMES.tilesJson, serializePretty(tileDocument), tileSummaries.length),
    artifact("summaryJson", "summary-json", "application/json", FILE_NAMES.summaryJson, serializePretty(summaryDocument), 1),
  ];
  const manifest = {
    schemaVersion: AREA_TILE_MERGE_MANIFEST_SCHEMA_VERSION,
    manifestVersion: AREA_TILE_MERGE_MANIFEST_VERSION,
    manifestType: "area-tile-merge-manifest",
    mergeId,
    jobId: checkpoint.jobId,
    planId: checkpoint.plan.planId,
    checkpointRevision: checkpoint.revision,
    checkpointState: checkpoint.state,
    state: mergeState,
    source,
    counts,
    files: artifacts.map((item) => ({
      role: item.role,
      fileName: item.fileName,
      contentType: item.contentType,
      bytes: item.bytes.length,
      sha256: `sha256:${sha256(item.bytes)}`,
      records: item.records,
    })),
  };
  const manifestBytes = serializePretty(manifest);
  const base = `merges/${mergeId}`;
  const publicResult = {
    schemaVersion: AREA_TILE_MERGE_SCHEMA_VERSION,
    mergeVersion: AREA_TILE_MERGE_VERSION,
    mergeId,
    jobId: checkpoint.jobId,
    planId: checkpoint.plan.planId,
    checkpointRevision: checkpoint.revision,
    state: mergeState,
    complete,
    counts,
    files: {
      json: `${base}/${FILE_NAMES.json}`,
      panoidsTxt: `${base}/${FILE_NAMES.panoidsTxt}`,
      metadataCsv: `${base}/${FILE_NAMES.metadataCsv}`,
      tilesJson: `${base}/${FILE_NAMES.tilesJson}`,
      summaryJson: `${base}/${FILE_NAMES.summaryJson}`,
      manifestJson: `${base}/${FILE_NAMES.manifestJson}`,
    },
  };

  return {
    mergeId,
    artifacts,
    manifest,
    manifestBytes,
    publicResult,
  };
}

export function publishAreaTileMergeBundle({ jobDirectory, bundle } = {}) {
  const root = normalizeJobDirectory(jobDirectory);
  validateBundle(bundle);
  const mergesDirectory = join(root, "merges");
  ensurePrivateDirectory(mergesDirectory);
  const finalDirectory = join(mergesDirectory, bundle.mergeId);

  if (existsSync(finalDirectory)) {
    verifyAreaTileMergeBundle({ jobDirectory: root, bundle });
  } else {
    const stagingDirectory = join(
      mergesDirectory,
      `.${bundle.mergeId}.${process.pid}.${crypto.randomUUID()}.tmp`,
    );
    try {
      mkdirSync(stagingDirectory, { recursive: false, mode: 0o700 });
      for (const item of bundle.artifacts) {
        writeDurableFile(join(stagingDirectory, item.fileName), item.bytes);
      }
      writeDurableFile(join(stagingDirectory, FILE_NAMES.manifestJson), bundle.manifestBytes);
      syncDirectoryBestEffort(stagingDirectory);
      try {
        renameSync(stagingDirectory, finalDirectory);
      } catch (error) {
        if (!existsSync(finalDirectory)) throw error;
        rmSync(stagingDirectory, { recursive: true, force: true });
        verifyAreaTileMergeBundle({ jobDirectory: root, bundle });
      }
      syncDirectoryBestEffort(mergesDirectory);
    } catch (error) {
      rmSync(stagingDirectory, { recursive: true, force: true });
      throw asMergeError(error, "AREA_TILE_MERGE_WRITE_FAILED", "merge bundle could not be published atomically");
    }
  }

  const latest = latestPointer(bundle);
  try {
    atomicWriteFile(join(mergesDirectory, "latest.json"), serializePretty(latest));
  } catch (error) {
    throw asMergeError(error, "AREA_TILE_MERGE_WRITE_FAILED", "latest merge pointer could not be committed");
  }
  verifyPublishedAreaTileMerge({ jobDirectory: root, bundle });
  return cloneJson(bundle.publicResult);
}

export function verifyAreaTileMergeBundle({ jobDirectory, bundle } = {}) {
  const root = normalizeJobDirectory(jobDirectory);
  validateBundle(bundle);
  const directory = join(root, "merges", bundle.mergeId);
  assertPrivateDirectory(directory, "merge bundle");
  for (const item of bundle.artifacts) {
    verifyExactFile(join(directory, item.fileName), item.bytes, item.fileName);
  }
  verifyExactFile(join(directory, FILE_NAMES.manifestJson), bundle.manifestBytes, FILE_NAMES.manifestJson);
  return {
    valid: true,
    mergeId: bundle.mergeId,
    checkpointRevision: bundle.publicResult.checkpointRevision,
    fileCount: bundle.artifacts.length + 1,
    totalBytes: bundle.artifacts.reduce((sum, item) => sum + item.bytes.length, bundle.manifestBytes.length),
  };
}

export function verifyPublishedAreaTileMerge({ jobDirectory, bundle } = {}) {
  const root = normalizeJobDirectory(jobDirectory);
  const verified = verifyAreaTileMergeBundle({ jobDirectory: root, bundle });
  verifyExactFile(
    join(root, "merges", "latest.json"),
    serializePretty(latestPointer(bundle)),
    "latest merge pointer",
  );
  return verified;
}

function latestPointer(bundle) {
  return {
    schemaVersion: AREA_TILE_MERGE_MANIFEST_SCHEMA_VERSION,
    manifestVersion: AREA_TILE_MERGE_MANIFEST_VERSION,
    pointerType: "area-tile-latest-merge",
    mergeId: bundle.mergeId,
    jobId: bundle.publicResult.jobId,
    planId: bundle.publicResult.planId,
    checkpointRevision: bundle.publicResult.checkpointRevision,
    state: bundle.publicResult.state,
    manifest: bundle.publicResult.files.manifestJson,
  };
}

function validateCheckpointInput(checkpoint) {
  if (!isPlainObject(checkpoint)) fail("AREA_TILE_MERGE_INPUT_INVALID", "checkpoint must be an object");
  if (!Array.isArray(checkpoint.tiles) || !isPlainObject(checkpoint.plan) || !isPlainObject(checkpoint.summary)) {
    fail("AREA_TILE_MERGE_INPUT_INVALID", "checkpoint is missing plan, tile, or summary data");
  }
  if (typeof checkpoint.jobId !== "string" || typeof checkpoint.plan.planId !== "string") {
    fail("AREA_TILE_MERGE_INPUT_INVALID", "checkpoint identity is invalid");
  }
  if (!Number.isSafeInteger(checkpoint.revision) || checkpoint.revision < 1) {
    fail("AREA_TILE_MERGE_INPUT_INVALID", "checkpoint revision is invalid");
  }
  if (!isPlainObject(checkpoint.collectionSettings)) {
    fail("AREA_TILE_MERGE_INPUT_INVALID", "checkpoint collection settings are invalid");
  }
  assertSafeJsonKeys(checkpoint.collectionSettings, "checkpoint collection settings");
}

function validateSelectedPartialResults(checkpoint, partialResults) {
  if (!Array.isArray(partialResults)) {
    fail("AREA_TILE_MERGE_INPUT_INVALID", "partialResults must be an array");
  }
  const expected = checkpoint.tiles.filter((tile) => tile.outputs.length > 0);
  if (partialResults.length !== expected.length) {
    fail("AREA_TILE_MERGE_INPUT_INVALID", "one verified latest output is required for every tile with output");
  }
  const tileById = new Map(checkpoint.tiles.map((tile) => [tile.tileId, tile]));
  const seen = new Set();
  const normalized = partialResults.map((entry) => {
    if (!isPlainObject(entry) || !isPlainObject(entry.tile) || !isPlainObject(entry.output) || !isPlainObject(entry.wrapper)) {
      fail("AREA_TILE_MERGE_INPUT_INVALID", "verified partial result entry is invalid");
    }
    const authoritativeTile = tileById.get(entry.tile.tileId);
    if (!authoritativeTile || JSON.stringify(authoritativeTile) !== JSON.stringify(entry.tile)) {
      fail("AREA_TILE_MERGE_INPUT_INVALID", "partial result tile does not match the checkpoint");
    }
    if (seen.has(authoritativeTile.tileId)) {
      fail("AREA_TILE_MERGE_INPUT_INVALID", `tile ${authoritativeTile.tileId} is selected more than once`);
    }
    seen.add(authoritativeTile.tileId);
    const latest = authoritativeTile.outputs.at(-1);
    if (!latest || JSON.stringify(latest) !== JSON.stringify(entry.output)) {
      fail("AREA_TILE_MERGE_INPUT_INVALID", `tile ${authoritativeTile.tileId} did not provide its latest output`);
    }
    const wrapper = entry.wrapper;
    if (
      wrapper.jobId !== checkpoint.jobId
      || wrapper.planId !== checkpoint.plan.planId
      || wrapper.tileId !== authoritativeTile.tileId
      || wrapper.attempt !== latest.attempt
      || wrapper.state !== latest.state
      || wrapper.savedAtMillis !== latest.savedAtMillis
      || !isPlainObject(wrapper.summary)
      || !isPlainObject(wrapper.result)
    ) {
      fail("AREA_TILE_MERGE_INPUT_INVALID", `tile ${authoritativeTile.tileId} partial wrapper identity is invalid`);
    }
    assertSafeJsonKeys(wrapper.result, `tile ${authoritativeTile.tileId} result`);
    const successResults = arrayOrEmpty(wrapper.result.successResults, "successResults");
    const errorResults = arrayOrEmpty(wrapper.result.errorResults, "errorResults");
    const uniquePanoIds = wrapper.result.uniquePanoIds === undefined
      ? successResults.map(normalizeSuccessPanoId)
      : arrayOrEmpty(wrapper.result.uniquePanoIds, "uniquePanoIds").map(normalizePanoId);
    if (new Set(uniquePanoIds).size !== uniquePanoIds.length) {
      fail("AREA_TILE_MERGE_INPUT_INVALID", `tile ${authoritativeTile.tileId} contains duplicate uniquePanoIds`);
    }
    if (
      wrapper.summary.uniquePanoIdCount !== uniquePanoIds.length
      || wrapper.summary.successResultCount !== successResults.length
      || wrapper.summary.errorResultCount !== errorResults.length
    ) {
      fail("AREA_TILE_MERGE_INPUT_INVALID", `tile ${authoritativeTile.tileId} output summary is inconsistent`);
    }
    return { tile: authoritativeTile, output: latest, wrapper };
  });
  return normalized.sort((left, right) => left.tile.index - right.tile.index);
}

function buildSourceDescriptor(checkpoint, selected) {
  return {
    mergeVersion: AREA_TILE_MERGE_VERSION,
    jobId: checkpoint.jobId,
    planId: checkpoint.plan.planId,
    planFingerprint: checkpoint.plan.fingerprint,
    checkpointRevision: checkpoint.revision,
    checkpointState: checkpoint.state,
    checkpointUpdatedAtMillis: checkpoint.updatedAtMillis,
    collectionSettingsFingerprint: checkpoint.collectionSettingsFingerprint,
    tiles: checkpoint.tiles.map((tile) => ({
      tileId: tile.tileId,
      index: tile.index,
      state: tile.state,
      attempts: tile.attempts,
      plannedProbeCount: tile.plannedProbeCount,
      checkedProbeCount: tile.checkedProbeCount,
      uniquePanoIdCount: tile.uniquePanoIdCount,
    })),
    outputs: selected.map((entry) => ({
      tileId: entry.tile.tileId,
      attempt: entry.output.attempt,
      state: entry.output.state,
      savedAtMillis: entry.output.savedAtMillis,
      bytes: entry.output.bytes,
      sha256: entry.output.sha256,
    })),
  };
}

function getPanoGroup(groups, panoId) {
  let group = groups.get(panoId);
  if (!group) {
    group = { panoId, sourceTiles: new Map(), observations: [] };
    groups.set(panoId, group);
  }
  return group;
}

function finalizePanoGroup(group) {
  const observations = group.observations
    .sort((left, right) => left.tileIndex - right.tileIndex
      || left.attempt - right.attempt
      || left.observationIndex - right.observationIndex)
    .map((item) => ({
      tileId: item.tileId,
      tileIndex: item.tileIndex,
      attempt: item.attempt,
      savedAtMillis: item.savedAtMillis,
      metadata: item.metadata,
    }));
  const ranked = observations
    .map((item, index) => ({ item, index, score: metadataScore(item.metadata) }))
    .sort((left, right) => right.score - left.score
      || left.item.tileIndex - right.item.tileIndex
      || left.item.attempt - right.item.attempt
      || left.index - right.index);
  const best = ranked.length > 0 ? cloneJson(ranked[0].item.metadata) : { panoId: group.panoId };
  for (const candidate of ranked.slice(1)) fillMissingMetadata(best, candidate.item.metadata);
  for (const key of RESERVED_RESULT_KEYS) delete best[key];
  const sourceTiles = [...group.sourceTiles.entries()]
    .sort((left, right) => left[1] - right[1] || compareText(left[0], right[0]))
    .map(([tileId]) => tileId);
  const conflictFields = metadataConflictFields(observations.map((item) => item.metadata));
  return {
    ...best,
    panoId: group.panoId,
    sourceTiles,
    observationCount: observations.length,
    conflictFields,
    observations: conflictFields.length > 0 ? observations : [],
  };
}

function tileMergeSummary(tile, selected) {
  return {
    tileId: tile.tileId,
    index: tile.index,
    row: tile.row,
    column: tile.column,
    bounds: cloneJson(tile.bounds),
    strategy: tile.strategy,
    crawlingDistanceMeters: tile.crawlingDistanceMeters,
    state: tile.state,
    attempts: tile.attempts,
    plannedProbeCount: tile.plannedProbeCount,
    checkedProbeCount: tile.checkedProbeCount,
    uniquePanoIdCount: tile.uniquePanoIdCount,
    selectedOutput: selected ? {
      attempt: selected.output.attempt,
      state: selected.output.state,
      savedAtMillis: selected.output.savedAtMillis,
      bytes: selected.output.bytes,
      sha256: selected.output.sha256,
    } : null,
  };
}

function checkpointTileStates(tiles) {
  const states = {
    total: tiles.length,
    queued: 0,
    running: 0,
    completed: 0,
    cancelled: 0,
    failed: 0,
    needsRetry: 0,
  };
  for (const tile of tiles) {
    const key = tile.state === "needs-retry" ? "needsRetry" : tile.state;
    if (!(key in states)) fail("AREA_TILE_MERGE_INPUT_INVALID", `tile ${tile.tileId} has unsupported state`);
    states[key] += 1;
  }
  return states;
}

function metadataConflictFields(observations) {
  const values = new Map();
  for (const observation of observations) collectMetadataValues(observation, "", values);
  return [...values.entries()]
    .filter(([, distinct]) => distinct.size > 1)
    .map(([path]) => path)
    .filter((path) => path && path !== "panoId" && path !== "error" && !RESERVED_RESULT_KEYS.has(path))
    .sort(compareText);
}

function collectMetadataValues(value, path, values) {
  if (isMissingMetadata(value)) return;
  if (Array.isArray(value)) {
    addMetadataValue(values, path, value);
    return;
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value).sort(compareText)) {
      if (DANGEROUS_KEYS.has(key)) fail("AREA_TILE_MERGE_INPUT_INVALID", `unsafe metadata key ${key}`);
      collectMetadataValues(value[key], path ? `${path}.${key}` : key, values);
    }
    return;
  }
  addMetadataValue(values, path, value);
}

function addMetadataValue(values, path, value) {
  if (!path) return;
  let distinct = values.get(path);
  if (!distinct) {
    distinct = new Set();
    values.set(path, distinct);
  }
  distinct.add(serializeCompact(value));
}

function fillMissingMetadata(target, source, parentPath = "") {
  for (const key of Object.keys(source).sort(compareText)) {
    if (DANGEROUS_KEYS.has(key) || RESERVED_RESULT_KEYS.has(key)) continue;
    const incoming = source[key];
    const path = parentPath ? `${parentPath}.${key}` : key;
    if (isMissingMetadataAtPath(target[key], path) && !isMissingMetadataAtPath(incoming, path)) {
      target[key] = cloneJson(incoming);
    } else if (isPlainObject(target[key]) && isPlainObject(incoming)) {
      fillMissingMetadata(target[key], incoming, path);
    }
  }
}

function metadataScore(value) {
  let score = countMetadataLeaves(value);
  const lat = value?.location?.lat;
  const lng = value?.location?.lng;
  if (
    lat !== null && lat !== undefined && lat !== ""
    && lng !== null && lng !== undefined && lng !== ""
    && Number.isFinite(Number(lat)) && Number.isFinite(Number(lng))
  ) score += 100;
  if (Number.isInteger(Number(value?.date?.year)) && Number(value.date.year) > 0) score += 20;
  if (Number.isInteger(Number(value?.date?.month)) && Number(value.date.month) > 0) score += 5;
  if (Number.isInteger(Number(value?.date?.day)) && Number(value.date.day) > 0) score += 2;
  return score;
}

function countMetadataLeaves(value) {
  if (isMissingMetadata(value)) return 0;
  if (Array.isArray(value)) return value.length > 0 ? 1 : 0;
  if (isPlainObject(value)) return Object.values(value).reduce((sum, item) => sum + countMetadataLeaves(item), 0);
  return 1;
}

function isMissingMetadata(value) {
  if (value === undefined || value === null || value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  if (isPlainObject(value)) return Object.keys(value).length === 0;
  return false;
}

function isMissingMetadataAtPath(value, path) {
  if (/^date\.(year|month|day)$/.test(path) && Number(value) === 0) return true;
  return isMissingMetadata(value);
}

function serializePanoIds(ids) {
  return Buffer.from(ids.length > 0 ? `${ids.join("\n")}\n` : "", "utf8");
}

function serializeMetadataCsv(successResults) {
  const lines = [CSV_COLUMNS.map(csvField).join(",")];
  for (const item of successResults) {
    const row = [
      item.panoId,
      scalarText(item.location?.lat),
      scalarText(item.location?.lng),
      scalarText(item.date?.year),
      scalarText(item.date?.month),
      scalarText(item.date?.day),
      scalarText(item.copyright),
      "area-tile-merge",
      "success",
      "",
      item.sourceTiles.join("|"),
      String(item.observationCount),
      item.conflictFields.join("|"),
    ];
    lines.push(row.map(csvField).join(","));
  }
  return Buffer.from(`${lines.join("\r\n")}\r\n`, "utf8");
}

function csvField(value) {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function scalarText(value) {
  if (value === null || value === undefined) return "";
  return typeof value === "object" ? serializeCompact(value) : String(value);
}

function artifact(key, role, contentType, fileName, bytes, records) {
  return { key, role, contentType, fileName, bytes, records };
}

function validateBundle(bundle) {
  if (!isPlainObject(bundle) || !SAFE_MERGE_ID.test(bundle.mergeId) || !Array.isArray(bundle.artifacts)) {
    fail("AREA_TILE_MERGE_BUNDLE_INVALID", "merge bundle is invalid");
  }
  if (!Buffer.isBuffer(bundle.manifestBytes) || !isPlainObject(bundle.manifest) || !isPlainObject(bundle.publicResult)) {
    fail("AREA_TILE_MERGE_BUNDLE_INVALID", "merge manifest is invalid");
  }
  const names = new Set();
  for (const item of bundle.artifacts) {
    if (!isPlainObject(item) || !Buffer.isBuffer(item.bytes) || basename(item.fileName) !== item.fileName) {
      fail("AREA_TILE_MERGE_BUNDLE_INVALID", "merge artifact is invalid");
    }
    if (names.has(item.fileName)) fail("AREA_TILE_MERGE_BUNDLE_INVALID", "merge artifact names must be unique");
    names.add(item.fileName);
  }
}

function verifyExactFile(path, expectedBytes, label) {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) fail("AREA_TILE_MERGE_INTEGRITY_FAILED", `${label} is not a regular file`);
    const actual = readFileSync(path);
    if (actual.length !== expectedBytes.length || !crypto.timingSafeEqual(actual, expectedBytes)) {
      fail("AREA_TILE_MERGE_INTEGRITY_FAILED", `${label} differs from the deterministic merge output`);
    }
  } catch (error) {
    throw asMergeError(error, "AREA_TILE_MERGE_INTEGRITY_FAILED", `${label} could not be verified`);
  }
}

function ensurePrivateDirectory(path) {
  if (!existsSync(path)) {
    try {
      mkdirSync(path, { recursive: false, mode: 0o700 });
    } catch (error) {
      if (!existsSync(path)) throw asMergeError(error, "AREA_TILE_MERGE_WRITE_FAILED", "merge directory could not be created");
    }
  }
  assertPrivateDirectory(path, "merge directory");
}

function assertPrivateDirectory(path, label) {
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail("AREA_TILE_MERGE_INTEGRITY_FAILED", `${label} is not a regular directory`);
  } catch (error) {
    throw asMergeError(error, "AREA_TILE_MERGE_INTEGRITY_FAILED", `${label} could not be verified`);
  }
}

function writeDurableFile(path, bytes) {
  let descriptor = null;
  try {
    descriptor = openSync(path, "wx", 0o600);
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

function atomicWriteFile(path, bytes) {
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${crypto.randomUUID()}.tmp`);
  let descriptor = null;
  try {
    descriptor = openSync(temporary, "wx", 0o600);
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
    renameSync(temporary, path);
    syncDirectoryBestEffort(dirname(path));
  } catch (error) {
    if (descriptor !== null) {
      try {
        closeSync(descriptor);
      } catch {
        // Cleanup below is still safe.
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
    // Windows may reject directory fsync; same-directory rename remains atomic.
  } finally {
    if (descriptor !== null) {
      try {
        closeSync(descriptor);
      } catch {
        // The durable file write already succeeded.
      }
    }
  }
}

function normalizeJobDirectory(value) {
  if (typeof value !== "string" || !value.trim()) fail("AREA_TILE_MERGE_CONFIG_INVALID", "jobDirectory is required");
  return resolve(value);
}

function normalizeSuccessPanoId(value) {
  if (!isPlainObject(value)) fail("AREA_TILE_MERGE_INPUT_INVALID", "success result must be an object");
  return normalizePanoId(value.panoId);
}

function normalizePanoId(value) {
  if (typeof value !== "string" || !SAFE_PANO_ID.test(value.trim())) {
    fail("AREA_TILE_MERGE_INPUT_INVALID", "panoid must contain only letters, numbers, underscores, or hyphens");
  }
  return value.trim();
}

function arrayOrEmpty(value, label) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail("AREA_TILE_MERGE_INPUT_INVALID", `${label} must be an array`);
  return value;
}

function assertSafeJsonKeys(value, label) {
  if (value === null || typeof value !== "object") return;
  const stack = [{ value, path: label }];
  const seen = new WeakSet();
  while (stack.length > 0) {
    const current = stack.pop();
    if (current.value === null || typeof current.value !== "object") continue;
    if (seen.has(current.value)) fail("AREA_TILE_MERGE_INPUT_INVALID", `${current.path} contains a circular reference`);
    seen.add(current.value);
    if (Array.isArray(current.value)) {
      current.value.forEach((item, index) => stack.push({ value: item, path: `${current.path}[${index}]` }));
      continue;
    }
    if (!isPlainObject(current.value)) fail("AREA_TILE_MERGE_INPUT_INVALID", `${current.path} must contain plain JSON objects`);
    for (const [key, item] of Object.entries(current.value)) {
      if (DANGEROUS_KEYS.has(key)) fail("AREA_TILE_MERGE_INPUT_INVALID", `${current.path} contains unsafe key ${key}`);
      stack.push({ value: item, path: `${current.path}.${key}` });
    }
  }
}

function cloneJson(value) {
  if (value === undefined) return null;
  return JSON.parse(JSON.stringify(value));
}

function serializePretty(value) {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function serializeCompact(value) {
  return JSON.stringify(value);
}

function sha256(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function asMergeError(error, code, message) {
  if (error instanceof AreaTileMergeError) return error;
  return new AreaTileMergeError(code, `${message}: ${String(error?.message ?? error)}`);
}

function fail(code, message) {
  throw new AreaTileMergeError(code, message);
}
