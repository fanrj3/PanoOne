import { AREA_PROBE_SCHEDULER_STATES } from "../area-probe-scheduler.js";
import { regionPolygons } from "../region-geometry.js";
import { redactProxyAddress } from "../network-proxy.js";

export const AREA_JOB_INPUT_PREVIEW_LIMIT = 96;

export function createInitialAreaJobSchedulerSnapshot(scheduler, timestamp) {
  const state = scheduler.mode === "adaptive-concurrency" && scheduler.initialConcurrency < scheduler.maxConcurrency
    ? AREA_PROBE_SCHEDULER_STATES.WARMING_UP
    : AREA_PROBE_SCHEDULER_STATES.STEADY;
  return {
    version: scheduler.version,
    mode: scheduler.mode,
    state,
    activeConcurrency: 0,
    targetConcurrency: scheduler.initialConcurrency,
    initialConcurrency: scheduler.initialConcurrency,
    minConcurrency: scheduler.minConcurrency,
    maxConcurrency: scheduler.maxConcurrency,
    recentFailureRate: 0,
    recentSampleCount: 0,
    totalFailures: 0,
    backoffRemainingMillis: 0,
    plannedProbes: 0,
    dispatchedProbes: 0,
    completedProbes: 0,
    remainingProbes: 0,
    skippedProbes: 0,
    stopRequested: false,
    stopReason: null,
    updatedAtMillis: timestamp,
  };
}

export function updateAreaJobScheduler(job, scheduler, timestamp) {
  job.snapshot.scheduler = { ...scheduler, updatedAtMillis: timestamp };
  touchAreaJobSnapshot(job, timestamp);
}

export function finalizeAreaJobScheduler(job, state, timestamp) {
  const remainingProbes = Math.max(0, Number(job.snapshot.scheduler?.remainingProbes ?? 0));
  const skippedProbes = Math.max(remainingProbes, Number(job.snapshot.scheduler?.skippedProbes ?? 0));
  job.snapshot.scheduler = {
    ...job.snapshot.scheduler,
    state,
    activeConcurrency: 0,
    backoffRemainingMillis: 0,
    skippedProbes,
    stopRequested: state === AREA_PROBE_SCHEDULER_STATES.CANCELLED || Boolean(job.snapshot.scheduler?.stopRequested),
    stopReason: state === AREA_PROBE_SCHEDULER_STATES.CANCELLED ? "cancelled" : job.snapshot.scheduler?.stopReason ?? null,
    updatedAtMillis: timestamp,
  };
}

export function updateAreaJobProgress(job, progress, timestamp) {
  const { previewLocations, ...progressFields } = progress;
  const next = { ...job.snapshot.progress, ...progressFields };
  const startedAtMillis = job.snapshot.startedAtMillis ?? timestamp;
  next.elapsedMillis = Math.max(0, timestamp - startedAtMillis);
  next.requestsPerSecond = next.elapsedMillis > 0 ? Number((next.checkedLocations / (next.elapsedMillis / 1000)).toFixed(2)) : 0;
  const remaining = Math.max(0, next.totalLocations - next.checkedLocations);
  next.estimatedRemainingMillis = next.requestsPerSecond > 0 && remaining > 0
    ? Math.ceil((remaining / next.requestsPerSecond) * 1000)
    : null;
  job.snapshot.progress = next;
  if (Array.isArray(previewLocations)) {
    job.snapshot.result.previewLocations = previewLocations;
  }
  touchAreaJobSnapshot(job, timestamp);
}

export function touchAreaJobSnapshot(job, timestamp) {
  const revision = job.snapshot.revision;
  if (!Number.isSafeInteger(revision) || revision < 0 || revision >= Number.MAX_SAFE_INTEGER) {
    throw new Error("Area job revision is invalid");
  }
  job.snapshot.revision = revision + 1;
  job.snapshot.updatedAtMillis = timestamp;
}

export function sanitizeAreaJobInput(body) {
  const polygons = body.regionGeometry ? regionPolygons(body.regionGeometry) : null;
  const bounds = polygons ? regionCoordinateValues(polygons)
    : Array.isArray(body.boundsCoordinates) ? body.boundsCoordinates : [];
  const preview = [];
  let boundsVertexCount = 0;
  let minLat = Number.POSITIVE_INFINITY;
  let maxLat = Number.NEGATIVE_INFINITY;
  let minLng = Number.POSITIVE_INFINITY;
  let maxLng = Number.NEGATIVE_INFINITY;
  for (const value of bounds) {
    boundsVertexCount += 1;
    const lat = Number(value?.lat);
    const lng = Number(value?.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (preview.length < AREA_JOB_INPUT_PREVIEW_LIMIT) preview.push({ lat, lng });
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;
  }
  return {
    ...(polygons ? { regionType: body.regionGeometry.type, polygonCount: polygons.length,
      holeCount: polygons.reduce((count, coordinates) => count + coordinates.length - 1, 0) } : {}),
    ...(body.plannerVersion ? { plannerVersion: body.plannerVersion } : {}),
    ...(body.geometryFingerprint ? { geometryFingerprint: body.geometryFingerprint } : {}),
    boundsVertexCount,
    boundsPreview: preview,
    boundsExtents: Number.isFinite(minLat) ? { minLat, maxLat, minLng, maxLng } : null,
    crawlingDistanceMeters: body.crawlingDistanceMeters ?? 463,
    ...(body.collectionMode ? { collectionMode: body.collectionMode, samplingIntervalMeters: body.samplingIntervalMeters,
      radiusMultiplier: body.radiusMultiplier, searchRadiusMeters: body.searchRadiusMeters,
      includeHistory: body.includeHistory, includeAdjacent: body.includeAdjacent,
      historySpatialPolicy: body.historySpatialPolicy, collectionPlannerVersion: body.collectionPlannerVersion,
      ...(body.resultBoundaryPolicy ? { resultBoundaryPolicy: body.resultBoundaryPolicy } : {}),
      collectionPlanFingerprint: body.collectionPlanFingerprint } : {}),
    options: { ...(body.options ?? {}), ...(body.options?.proxyUrl ? { proxyUrl: redactProxyAddress(body.options.proxyUrl) } : {}) },
    filters: body.filters ?? {},
    seedPointCount: Array.isArray(body.seedPoints) ? body.seedPoints.length : 0,
  };
}

function* regionCoordinateValues(polygons) {
  for (const coordinates of polygons) {
    for (const ring of coordinates) {
      for (const [lng, lat] of ring) yield { lat, lng };
    }
  }
}
