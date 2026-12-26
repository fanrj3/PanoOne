// The /v1 journal must remain readable when no source is installed. Keep its
// validation and canonical fingerprint field order independent of collector code.
import { createHash } from "node:crypto";
import { normalizeBounds, parseRegionGeometry, regionGeometriesEqual } from "../../sdk/node/src/geo.mjs";
import { resolveCollectionProxy } from "../network-proxy.js";

const GSV_LEGACY_COLLECTION_PLANNER_VERSION = "gsv-collection-units-v1";
export const GSV_COLLECTION_PLANNER_VERSION = "gsv-collection-units-v2";
export const GSV_COLLECTION_PLANNER_VERSIONS = Object.freeze([GSV_LEGACY_COLLECTION_PLANNER_VERSION, GSV_COLLECTION_PLANNER_VERSION]);
export const GSV_REQUEST_INTERVAL_MS = 150;
export const GSV_COLLECTION_MODES = Object.freeze(["tile", "sample"]);
export const GSV_RADIUS_MULTIPLIERS = Object.freeze([0.5, 1, 2]);

function normalizeGsvCollectionOptions(body) {
  if (body.collectionMode === undefined) return null;
  const collectionMode = body.collectionMode;
  if (!GSV_COLLECTION_MODES.includes(collectionMode)) throw new Error("collectionMode 必须是 tile 或 sample。");
  const collectionPlannerVersion = body.collectionPlannerVersion;
  if (collectionPlannerVersion === undefined || collectionPlannerVersion === null || collectionPlannerVersion === "") {
    throw new Error("collectionMode 请求必须显式提供 collectionPlannerVersion（gsv-collection-units-v1 或 gsv-collection-units-v2）。");
  }
  if (!GSV_COLLECTION_PLANNER_VERSIONS.includes(collectionPlannerVersion)) {
    throw new Error("不支持当前采集规划版本。");
  }
  const resultBoundaryPolicy = collectionPlannerVersion === GSV_LEGACY_COLLECTION_PLANNER_VERSION ? "region" : "query-unit";
  if (body.resultBoundaryPolicy !== undefined && body.resultBoundaryPolicy !== resultBoundaryPolicy) {
    throw new Error("结果边界规则与采集规划版本不一致。");
  }
  const samplingIntervalMeters = body.samplingIntervalMeters !== undefined ? body.samplingIntervalMeters : body.crawlingDistanceMeters ?? 100;
  if (!Number.isFinite(samplingIntervalMeters) || samplingIntervalMeters < 10 || samplingIntervalMeters > 5000) {
    throw new Error("采样间隔必须在 10 至 5000 米之间。");
  }
  const radiusMultiplier = body.radiusMultiplier !== undefined ? body.radiusMultiplier : 1;
  if (!GSV_RADIUS_MULTIPLIERS.includes(radiusMultiplier)) throw new Error("半径倍数必须是 0.5、1 或 2。");
  const searchRadiusMeters = collectionMode === "sample" ? samplingIntervalMeters * radiusMultiplier : null;
  if (body.searchRadiusMeters !== undefined && body.searchRadiusMeters !== searchRadiusMeters) {
    throw new Error("searchRadiusMeters 与采样间隔及半径倍数不一致。");
  }
  const booleanOption = (name) => {
    const value = Object.hasOwn(body, name) ? body[name]
      : Object.hasOwn(body.options ?? {}, name) ? body.options[name] : collectionMode === "sample";
    if (typeof value !== "boolean") throw new Error(`${name} 必须是布尔值。`);
    if (collectionMode === "tile" && value) throw new Error("瓦片采集仅支持当前覆盖记录，请在精确采集中选择历史或邻接影像。");
    return value;
  };
  return {
    collectionMode,
    collectionPlannerVersion,
    samplingIntervalMeters,
    radiusMultiplier,
    searchRadiusMeters,
    includeHistory: booleanOption("includeHistory"),
    includeAdjacent: booleanOption("includeAdjacent"),
    historySpatialPolicy: "root-linked",
    ...(collectionPlannerVersion === GSV_COLLECTION_PLANNER_VERSION ? { resultBoundaryPolicy } : {}),
  };
}

function gsvCollectionPlanFingerprint(collection, geometryFingerprint, seedPoints) {
  return `sha256:${createHash("sha256").update(JSON.stringify({
    ...collection, geometryFingerprint, seedPoints: seedPoints ?? null,
  })).digest("hex")}`;
}

function normalizeDistance(value) {
  const distance = Number(value ?? 463);
  if (!Number.isFinite(distance) || distance < 10) throw new Error("crawlingDistanceMeters must be at least 10.");
  return Math.min(5000, distance);
}

function normalizeAreaFilters(value = {}) {
  return {
    date: {
      from: String(value.date?.from ?? ""),
      to: String(value.date?.to ?? ""),
    },
    copyright: String(value.copyright ?? ""),
    sampleSize: Math.max(0, Math.floor(Number(value.sampleSize ?? 0))),
    includeOutOfBounds: value.includeOutOfBounds === true,
  };
}

export const AREA_LEGACY_PLANNER_VERSION = "legacy-ring-v1";
export const AREA_REGION_PLANNER_VERSION = "polygon-components-v2";
export const AREA_REGION_GEOMETRY_SCHEMA_VERSION = 2;

function areaGeometryInput(body) {
  if (body.regionGeometry !== undefined) return body.regionGeometry;
  if (body.boundsCoordinates === undefined && body.bbox !== undefined) return { bbox: body.bbox };
  return undefined;
}

export function areaJobPlanIdentity(body) {
  const geometryInput = areaGeometryInput(body);
  const hasGeometry = geometryInput !== undefined;
  const plannerVersion = body.plannerVersion ?? (hasGeometry ? AREA_REGION_PLANNER_VERSION : AREA_LEGACY_PLANNER_VERSION);
  if (plannerVersion !== (hasGeometry ? AREA_REGION_PLANNER_VERSION : AREA_LEGACY_PLANNER_VERSION)) {
    throw new Error(`不支持区域规划版本：${plannerVersion}`);
  }
  const regionGeometry = hasGeometry ? parseRegionGeometry(geometryInput) : undefined;
  const fingerprintValue = regionGeometry ?? body.boundsCoordinates;
  const geometryFingerprint = `sha256:${createHash("sha256").update(JSON.stringify(fingerprintValue)).digest("hex")}`;
  if (body.geometryFingerprint !== undefined && body.geometryFingerprint !== geometryFingerprint) {
    throw new Error("区域几何与已保存的 geometryFingerprint 不一致。");
  }
  const collection = normalizeGsvCollectionOptions(body);
  const collectionIdentity = collection ? {
    collectionPlannerVersion: collection.collectionPlannerVersion,
    collectionPlanFingerprint: gsvCollectionPlanFingerprint(collection, geometryFingerprint, body.seedPoints),
  } : {};
  if (body.collectionPlanFingerprint !== undefined && body.collectionPlanFingerprint !== collectionIdentity.collectionPlanFingerprint) {
    throw new Error("采集参数与已保存的 collectionPlanFingerprint 不一致。");
  }
  return { plannerVersion, geometryFingerprint, ...collectionIdentity, ...(regionGeometry ? { regionGeometry } : {}) };
}

export function normalizeAreaJobRequest(body = {}) {
  resolveCollectionProxy(body.options?.proxyUrl, { noProxy: body.options?.noProxy });
  const collection = normalizeGsvCollectionOptions(body);
  if (collection && body.seedPoints !== undefined && !Array.isArray(body.seedPoints)) throw new Error("seedPoints 必须是采样点数组。");
  if (collection?.collectionMode === "tile" && body.seedPoints !== undefined) throw new Error("瓦片采集直接按照区域范围规划，请移除 seedPoints。");
  if (body.options?.legacyRequestIntervalMs !== undefined
    && (!Number.isFinite(body.options.legacyRequestIntervalMs) || body.options.legacyRequestIntervalMs < 0)) {
    throw new Error("legacyRequestIntervalMs 必须是非负数。");
  }
  const boundsCoordinates = Array.isArray(body.boundsCoordinates)
    ? body.boundsCoordinates.map((point) => ({ lat: Number(point?.lat), lng: Number(point?.lng) }))
    : [];
  const seedPoints = Array.isArray(body.seedPoints)
    ? body.seedPoints.map((point) => ({ lat: Number(point?.lat), lng: Number(point?.lng) }))
    : undefined;
  if (areaGeometryInput(body) === undefined) normalizeBounds(boundsCoordinates);
  normalizeDistance(collection?.samplingIntervalMeters ?? body.crawlingDistanceMeters);
  if (boundsCoordinates.some(({ lat, lng }) => Math.abs(lat) > 90 || Math.abs(lng) > 180)) throw new Error("区域经纬度无效");
  const identity = areaJobPlanIdentity({ ...body, ...(body.boundsCoordinates !== undefined ? { boundsCoordinates } : {}), ...(seedPoints ? { seedPoints } : {}) });
  if (identity.regionGeometry && body.boundsCoordinates !== undefined) {
    normalizeBounds(boundsCoordinates);
    const legacyGeometry = parseRegionGeometry({ type: "Polygon", coordinates: [boundsCoordinates.map(({ lng, lat }) => [lng, lat])] });
    if (!regionGeometriesEqual(legacyGeometry, identity.regionGeometry)) {
      throw new Error("boundsCoordinates 与 regionGeometry 表示的区域不一致。");
    }
  }
  return {
    ...(body.strategy || body.options?.strategy
      ? { strategy: String(body.strategy ?? body.options?.strategy) }
      : {}),
    ...identity,
    ...(collection ?? {}),
    ...(!identity.regionGeometry ? { boundsCoordinates } : {}),
    crawlingDistanceMeters: collection?.samplingIntervalMeters ?? Number(body.crawlingDistanceMeters ?? 463),
    options: { ...(body.options ?? {}) },
    filters: { ...(body.filters ?? {}) },
    ...(seedPoints ? { seedPoints } : {}),
    outputDir: String(body.outputDir ?? "").trim(),
    ...(body.collectionRequestId ? { collectionRequestId: String(body.collectionRequestId) } : {}),
    ...(body.collectionRequestCreatedAtMillis !== undefined ? { collectionRequestCreatedAtMillis: Number(body.collectionRequestCreatedAtMillis) } : {}),
  };
}

export function updateAreaJobRequest(current, patch, { hasExecuted = false } = {}) {
  if (hasExecuted && current.collectionMode) {
    const candidate = { ...current, ...patch };
    const changed = normalizeGsvCollectionOptions(candidate);
    if (gsvCollectionPlanFingerprint(changed, current.geometryFingerprint, patch.seedPoints ?? current.seedPoints)
      !== current.collectionPlanFingerprint
      || (candidate.options?.outdoorOnly !== false) !== (current.options?.outdoorOnly !== false)
      || JSON.stringify(normalizeAreaFilters(candidate.filters)) !== JSON.stringify(normalizeAreaFilters(current.filters))) {
      throw Object.assign(new Error("已执行的采集参数需要保持一致，请创建新的批次。"), { status: 409 });
    }
  }
  const updatesGeometry = Object.hasOwn(patch, "regionGeometry");
  const updatesBounds = Object.hasOwn(patch, "boundsCoordinates");
  const updatesBbox = Object.hasOwn(patch, "bbox") && !updatesGeometry && !updatesBounds;
  if (!updatesGeometry && !updatesBounds && !updatesBbox) {
    const candidate = { ...current, ...patch };
    if (!hasExecuted) delete candidate.collectionPlanFingerprint;
    return normalizeAreaJobRequest(candidate);
  }
  const candidate = { ...current, ...patch };
  if (updatesBbox) {
    delete candidate.regionGeometry;
    delete candidate.boundsCoordinates;
  }
  if (updatesGeometry && !updatesBounds) delete candidate.boundsCoordinates;
  if (updatesBounds && !updatesGeometry) delete candidate.regionGeometry;
  delete candidate.plannerVersion;
  delete candidate.geometryFingerprint;
  delete candidate.collectionPlanFingerprint;
  const normalized = normalizeAreaJobRequest(candidate);
  if (regionGeometriesEqual(current.regionGeometry ?? current.boundsCoordinates, normalized.regionGeometry ?? normalized.boundsCoordinates)) {
    return normalizeAreaJobRequest({ ...normalized,
      regionGeometry: current.regionGeometry,
      boundsCoordinates: current.boundsCoordinates,
      plannerVersion: current.plannerVersion,
      geometryFingerprint: current.geometryFingerprint,
    });
  }
  if (hasExecuted) throw Object.assign(new Error("已经执行的区域任务需要保持原有范围，请使用新的区域任务。"), { status: 409 });
  return normalized;
}
