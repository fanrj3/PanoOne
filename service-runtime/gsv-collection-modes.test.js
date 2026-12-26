import { GeoJSONReader, RelateOp } from "./geometry/jsts.bundle.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { normalizeAreaJobRequest, areaJobPlanIdentity, updateAreaJobRequest } from "./area/request.js";
import { buildGsvCollectionPlan } from "../plugins/panoone.gsv/collector/collection-plan.mjs";
import { gsvDistanceMeters, mergeGsvResult, selectGsvSampleCandidates } from "../plugins/panoone.gsv/collector/collection-results.mjs";
import { matchesDateFilter } from "../plugins/panoone.gsv/collector/streetview.mjs";
import { areaJobResultFromJournal, createAreaJobJournalWriter, loadAreaJobJournal, loadAreaJobJournalForRequest } from "./area/journal.js";
import { findAreaBaselineSpec } from "../scripts/benchmarks/area-baseline-areas.mjs";
import { createAreaRegion } from "../plugins/panoone.gsv/collector/region.mjs";
import { prepareAreaProbePlan } from "../plugins/panoone.gsv/collector/probe-plan.mjs";
import * as gsvOptions from "../plugins/panoone.gsv/collector/collection-options.mjs";
import { createServer } from "./server.js";
import { listenOnFetchablePort } from "./listen-support.mjs";
import { jsonLineValues, writeJsonFile, readJsonFile } from "./util/json-streams.js";
import { readAreaJobResponse } from "./area/result-reader.js";
import * as tilebelt from "@mapbox/tilebelt";

const bounds = findAreaBaselineSpec("melbourne-small").boundsCoordinates;
const request = (mode, overrides = {}) => normalizeAreaJobRequest({ boundsCoordinates: bounds,
  collectionMode: mode, collectionPlannerVersion: "gsv-collection-units-v2", samplingIntervalMeters: 100, ...overrides });

// 记录来自 2026-11-04 Melbourne 实际采集和同一影像的 SingleImageSearch 响应。
const adjacentCapture = {
  panoId: "CIHM0ogKEICAgIDyw-CcQw", location: { lat: -37.814099362851074, lng: 144.96328269911618 },
  location_source: "image", date: { year: 0, month: 0, day: 0 }, adjacentPanoramas: [], historicPanoramas: [],
  copyright: "", captureType: "adjacent", current_pano_id: "CIHM0ogKEICAgIDyw-DoRQ",
  field_sources: { date: "missing", copyright: "missing" }, error: false,
};
const currentCapture = {
  pano_id: "CIHM0ogKEICAgIDyw-CcQw", location: { lat: -37.814099362851074, lng: 144.96328269911618 },
  location_source: "image", date: "2020-9-11", copyright: "Images may be subject to copyright.",
  capture_type: "current", current_pano_id: "CIHM0ogKEICAgIDyw-CcQw",
};
const captureBounds = [
  { lat: -37.8161, lng: 144.9613 }, { lat: -37.8161, lng: 144.9653 },
  { lat: -37.8121, lng: 144.9653 }, { lat: -37.8121, lng: 144.9613 },
];

test("坐标缺失的关联记录直接跳过，同一响应中的有效全景继续参与采集", () => {
  const body = request("sample", { boundsCoordinates: captureBounds });
  const region = createAreaRegion(body.boundsCoordinates, { simplify: false });
  const adjacent = { pano_id: "CIHM0ogKEICAgIDyw-DoRQ",
    location: { lat: -37.81426496192967, lng: 144.9631664880449 }, location_source: "image",
    capture_type: "adjacent", current_pano_id: currentCapture.pano_id };
  const historic = { pano_id: "RPp0TbVecuhhhoZwwStppA",
    location: { lat: -37.81407272513896, lng: 144.96325547394844 }, location_source: "image",
    capture_type: "historic", current_pano_id: currentCapture.pano_id };
  for (const location of [undefined, null, {}, { lat: currentCapture.location.lat },
    { lng: currentCapture.location.lng }, { lat: NaN, lng: NaN },
    { lat: 91, lng: currentCapture.location.lng }, { lat: currentCapture.location.lat, lng: 181 }]) {
    for (const candidate of [adjacent, historic]) {
      const result = selectGsvSampleCandidates([currentCapture, { ...candidate, location }, adjacent, historic],
        currentCapture.location, body, region);
      assert.deepEqual(result.selected.map(item => item.candidate), [currentCapture, adjacent, historic]);
      assert.equal(result.rootPanoId, currentCapture.pano_id);
      assert.ok(result.selected.every(item => Number.isFinite(item.match.distanceMeters)));
    }
  }
  const result = selectGsvSampleCandidates([currentCapture, { ...adjacent, location_source: "probe" }, historic],
    currentCapture.location, body, region);
  assert.deepEqual(result.selected.map(item => item.candidate), [currentCapture, historic]);
});

test("主全景缺少坐标时继续筛选有效邻接记录，全部缺少坐标时保留空的匹配结果", () => {
  const body = request("sample", { boundsCoordinates: captureBounds });
  const region = createAreaRegion(body.boundsCoordinates, { simplify: false });
  const root = { ...currentCapture, location: { lat: NaN, lng: NaN } };
  const adjacent = { pano_id: "CIHM0ogKEICAgIDyw-DoRQ",
    location: { lat: -37.81426496192967, lng: 144.9631664880449 }, location_source: "image",
    capture_type: "adjacent", current_pano_id: currentCapture.pano_id };
  const result = selectGsvSampleCandidates([root, adjacent], currentCapture.location, body, region);
  assert.deepEqual(result.selected.map(item => item.candidate), [adjacent]);
  assert.equal(result.rootPanoId, currentCapture.pano_id);
  const empty = selectGsvSampleCandidates([root, { ...adjacent, location: undefined }],
    currentCapture.location, body, region);
  assert.deepEqual(empty, { selected: [], rootPanoId: currentCapture.pano_id });
});

test("真实记录补充日期时保持筛选前的记录，重复观察复用完整记录", () => {
  const existing = structuredClone(adjacentCapture);
  const enriched = mergeGsvResult(existing, currentCapture);
  assert.deepEqual(existing, adjacentCapture);
  assert.deepEqual(enriched.date, { year: 2020, month: 9, day: 11 });
  assert.equal(matchesDateFilter(enriched.date, { from: "2030-01" }), false);
  assert.equal(existing.date.year, 0);
  assert.equal(mergeGsvResult(enriched, currentCapture), enriched);
});

test("已经执行的采集保持筛选参数并允许连接参数更新", () => {
  const original = request("sample", { options: { outdoorOnly: true } });
  for (const patch of [{ options: { outdoorOnly: false } }, { filters: { sampleSize: 10 } },
    { filters: { date: { from: "2020-01" } } }, { filters: { copyright: "Google" } }]) {
    assert.throws(() => updateAreaJobRequest(original, patch, { hasExecuted: true }), { status: 409 });
  }
  const updated = updateAreaJobRequest(original, { options: { outdoorOnly: true, proxyUrl: null } }, { hasExecuted: true });
  assert.equal(updated.collectionPlanFingerprint, original.collectionPlanFingerprint);
});

test("journal 缓存记录保持提交时的内容，后续补充通过独立记录保存", async () => {
  const root = fileURLToPath(new URL("./.integration/gsv-collection-tests/", import.meta.url));
  mkdirSync(root, { recursive: true });
  const path = join(mkdtempSync(join(root, "snapshot-")), "collection.ndjson");
  const identity = areaJobPlanIdentity(request("sample"));
  const writer = await createAreaJobJournalWriter(path, identity);
  const item = structuredClone(adjacentCapture);
  assert.equal(writer.append({ type: "result", item }), true);
  Object.assign(item, mergeGsvResult(item, currentCapture));
  assert.equal(writer.flush(), true);
  const initial = await loadAreaJobJournal(path, identity);
  assert.deepEqual(initial.successResults, [adjacentCapture]);
  assert.equal(writer.append({ type: "result", item }), true);
  assert.equal(writer.flush(), true);
  const enriched = await loadAreaJobJournal(path, identity);
  assert.deepEqual(enriched.successResults, [item]);
});

test("两种模式完整保存参数并限制无效的组合", () => {
  const tile = request("tile");
  assert.equal(tile.includeHistory, false);
  assert.equal(tile.searchRadiusMeters, null);
  for (const multiplier of [0.5, 1, 2]) {
    const sample = request("sample", { radiusMultiplier: multiplier });
    assert.equal(sample.searchRadiusMeters, 100 * multiplier);
    assert.equal(sample.includeHistory, true);
    assert.equal(sample.includeAdjacent, true);
    assert.equal(normalizeAreaJobRequest(sample).collectionPlanFingerprint, sample.collectionPlanFingerprint);
  }
  for (const includeHistory of [false, true]) for (const includeAdjacent of [false, true]) {
    const sample = request("sample", { includeHistory, includeAdjacent });
    assert.equal(sample.includeHistory, includeHistory);
    assert.equal(sample.includeAdjacent, includeAdjacent);
  }
  assert.throws(() => request("sample", { radiusMultiplier: 3 }), /半径倍数/);
  assert.throws(() => request("tile", { includeHistory: true }), /瓦片采集/);
  assert.throws(() => request("sample", { samplingIntervalMeters: NaN }), /采样间隔/);
  assert.throws(() => request("sample", { includeHistory: null }), /布尔值/);
  assert.throws(() => request("sample", { seedPoints: "invalid" }), /数组/);
  assert.throws(() => request("tile", { seedPoints: [] }), /seedPoints/);
});

test("Polygon 与 MultiPolygon 保持边界、内部空洞和不同部分", async () => {
  const geometry = { type: "MultiPolygon", coordinates: [
    [[[145, -37.84], [145.04, -37.84], [145.04, -37.81], [145, -37.81], [145, -37.84]],
      [[145.01, -37.83], [145.03, -37.83], [145.03, -37.82], [145.01, -37.82], [145.01, -37.83]]],
    [[[145.05, -37.82], [145.052, -37.82], [145.052, -37.818], [145.05, -37.818], [145.05, -37.82]]],
  ] };
  const normalized = normalizeAreaJobRequest({ collectionMode: "tile", collectionPlannerVersion: "gsv-collection-units-v2", samplingIntervalMeters: 100, regionGeometry: geometry });
  const plan = buildGsvCollectionPlan(normalized);
  const reader = new GeoJSONReader();
  const polygon = reader.read(normalized.regionGeometry);
  const [left, top] = tilebelt.pointToTile(145, -37.81, 17);
  const [right, bottom] = tilebelt.pointToTile(145.052, -37.84, 17);
  const expected = [];
  for (let y = top; y <= bottom; y += 1) for (let x = left; x <= right; x += 1) {
    if (RelateOp.intersects(polygon, reader.read(tilebelt.tileToGeoJSON([x, y, 17])))) expected.push(`tile:17/${x}/${y}`);
  }
  assert.deepEqual(plan.unitIds, expected.sort());
  assert.equal(new Set(plan.componentIndices).size, 2);
  const sampleBody = { ...normalized, collectionMode: "sample", collectionPlannerVersion: "gsv-collection-units-v2", searchRadiusMeters: 100, includeHistory: true, includeAdjacent: true };
  delete sampleBody.collectionPlanFingerprint;
  const samples = await prepareAreaProbePlan(normalizeAreaJobRequest(sampleBody));
  const region = createAreaRegion(geometry, { simplify: false });
  assert.ok(samples.points.every(point => region.originalContains(point)));
  assert.equal(new Set(samples.points.map(point => point.componentIndex)).size, 2);
  assert.equal(buildGsvCollectionPlan(normalized, { shouldCancel: () => true }).cancelled, true);
  assert.throws(() => buildGsvCollectionPlan(normalized, { memoryBudgetBytes: 1 }), /内存/);
});

test("HTTP 规划接口使用实际服务与 Worker 返回一致的采集单位", async () => {
  const root = fileURLToPath(new URL("./.integration/gsv-collection-tests/", import.meta.url));
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, "http-"));
  const server = createServer({ areaJobStateFile: join(directory, "jobs.json") });
  const port = await listenOnFetchablePort(server);
  try {
    const version = await (await fetch(`http://127.0.0.1:${port}/version`)).json();
    assert.ok(version.features.includes("gsv-collection-modes-v1"));
    for (const mode of ["tile", "sample"]) {
      const body = request(mode);
      const response = await fetch(`http://127.0.0.1:${port}/v1/area/collection/plan`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      });
      assert.equal(response.status, 200);
      const value = await response.json();
      assert.equal(value.collectionPlanFingerprint, body.collectionPlanFingerprint);
      assert.equal(value.totalUnits, buildGsvCollectionPlan(body).unitIds.length);
      assert.ok(value.previewUnits.length <= 1000);
      assert.equal(Boolean(value.previewUnits[0].bounds), mode === "tile");
    }
  } finally {
    await server.shutdownAreaJobs();
    await new Promise(resolve => server.close(resolve));
  }
});

test("大型采集规划结果通过文件和响应流完整读取", async () => {
  const root = fileURLToPath(new URL("./.integration/gsv-collection-tests/", import.meta.url));
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, "stream-"));
  const body = request("sample", { samplingIntervalMeters: 20 });
  const plan = await prepareAreaProbePlan(body);
  assert.ok(plan.points.length > 25000);
  const value = { executionId: "planning-validation", plannedUnits: plan.points,
    successResults: [], uniquePanoIds: [], sampleResults: [] };
  const path = join(directory, "planning.json");
  let progress = 0;
  const bytes = await writeJsonFile(path, value, count => { progress = count; });
  assert.equal(progress, bytes);
  assert.deepEqual(await readJsonFile(path), value);
  const stream = await readAreaJobResponse({ jobId: "planning-validation", request: body,
    snapshot: { state: "completed", executionId: value.executionId, result: { outputPath: path }, revision: 1 } }, "result");
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const response = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  assert.deepEqual(response.plannedUnits, plan.points);
});

test("真实 Melbourne 区域按瓦片直接规划并保持唯一标识", () => {
  const dense = buildGsvCollectionPlan(request("tile"));
  const sparse = buildGsvCollectionPlan(request("tile", { samplingIntervalMeters: 1000 }));
  assert.ok(dense.unitIds.length > 0);
  assert.equal(new Set(dense.unitIds).size, dense.unitIds.length);
  assert.equal(dense.collectionSummary.allTilesSelected, true);
  assert.equal(dense.collectionSummary.candidateTiles, dense.unitIds.length);
  assert.ok(sparse.unitIds.length < dense.unitIds.length);
  assert.ok(sparse.unitIds.every(id => dense.unitIds.includes(id)));
  assert.deepEqual(buildGsvCollectionPlan(request("tile")).unitIds, dense.unitIds);
});

test("真实区域中的米制采样和明确提供的采样点保持对应", () => {
  const plan = buildGsvCollectionPlan(request("sample"));
  assert.ok(plan.unitIds.length > 1);
  assert.ok(plan.unitIds.every(id => id.startsWith("sample:")));
  const seed = { lat: plan.encodedPoints[0], lng: plan.encodedPoints[1] };
  const seeded = buildGsvCollectionPlan(request("sample", { seedPoints: [seed, seed] }));
  assert.equal(seeded.unitIds.length, 1);
  assert.equal(gsvDistanceMeters(seed, seed), 0);
  const supplied = request("sample", { seedPoints: [seed] });
  assert.equal(areaJobPlanIdentity(supplied).collectionPlanFingerprint, supplied.collectionPlanFingerprint);
  assert.throws(() => buildGsvCollectionPlan(request("sample", { seedPoints: [] })), /为空/);
});

test("自动采样跳过取整后越界的边缘点并保留内部点", async () => {
  const geometry = { type: "Polygon", coordinates: [[
    [116.00000004, 39], [116.01000004, 39], [116.01000004, 39.01],
    [116.0050000399999, 39.01], [116.0050000399999, 39.002],
    [116.00000004, 39.002], [116.00000004, 39],
  ]] };
  const region = createAreaRegion(geometry, { simplify: false });
  assert.equal(region.originalContains({ lat: 39.005, lng: 116.00500003999998 }), true);
  assert.equal(region.originalContains({ lat: 39.005, lng: 116.005 }), false);
  const body = normalizeAreaJobRequest({ regionGeometry: geometry, collectionMode: "sample", collectionPlannerVersion: "gsv-collection-units-v2", samplingIntervalMeters: 100 });
  const plan = buildGsvCollectionPlan(body);
  const samples = await prepareAreaProbePlan(body);
  assert.ok(samples.points.length > 40);
  assert.ok(samples.points.every(region.originalContains));
  assert.ok(samples.points.every(point => point.searchRadiusMeters === body.searchRadiusMeters));
  assert.deepEqual(samples.points.map(point => point.unitId), plan.unitIds);
  assert.equal(plan.unitIds.includes("sample:39.0050000,116.0050000"), false);
  assert.equal(samples.collectionSummary.plannedUnits, samples.points.length);
  assert.equal(samples.collectionPlanFingerprint, body.collectionPlanFingerprint);
});

test("提供的采样点跳过取整后进入区域外部或内部空洞的点", () => {
  const geometry = { type: "Polygon", coordinates: [
    [[116.00000004, 39], [116.01, 39], [116.01, 39.01], [116.00000004, 39.01], [116.00000004, 39]],
    [[116.00400006, 39.004], [116.006, 39.004], [116.006, 39.006], [116.00400006, 39.006], [116.00400006, 39.004]],
  ] };
  const region = createAreaRegion(geometry, { simplify: false });
  const edge = { lat: 39.005, lng: 116.000000041 };
  const holeEdge = { lat: 39.005, lng: 116.004000059 };
  assert.ok([edge, holeEdge].every(region.originalContains));
  assert.equal(region.originalContains({ lat: holeEdge.lat, lng: 116.0040001 }), false);
  const body = normalizeAreaJobRequest({ regionGeometry: geometry, collectionMode: "sample", collectionPlannerVersion: "gsv-collection-units-v2", samplingIntervalMeters: 100,
    seedPoints: [edge, holeEdge, { lat: 39.002, lng: 116.002 }, { lat: 39, lng: 116.002 },
      { lat: 39.002, lng: 116.002 }, { lat: 39.02, lng: 116.002 }] });
  const plan = buildGsvCollectionPlan(body);
  assert.deepEqual(plan.unitIds, ["sample:39.0000000,116.0020000", "sample:39.0020000,116.0020000"]);
  assert.equal(plan.collectionSummary.plannedUnits, 2);
  assert.throws(() => buildGsvCollectionPlan({ ...body, seedPoints: [{ lat: NaN, lng: 116.002 }] }), /无效的经纬度/);
  assert.throws(() => buildGsvCollectionPlan({ ...body, seedPoints: [edge, holeEdge] }), /没有可用的采样点/);
});

test("MultiPolygon 中无法保留采样点的部分允许跳过，全部没有可用点时报告错误", () => {
  const tiny = [[116.00000001, 39.00000001], [116.00000004, 39.00000001],
    [116.00000004, 39.00000004], [116.00000001, 39.00000004], [116.00000001, 39.00000001]];
  const body = normalizeAreaJobRequest({ regionGeometry: { type: "Polygon", coordinates: [tiny] },
    collectionMode: "sample", collectionPlannerVersion: "gsv-collection-units-v2", samplingIntervalMeters: 100 });
  assert.throws(() => buildGsvCollectionPlan(body), /没有可用的采样点/);
  const geometry = { type: "MultiPolygon", coordinates: [[tiny], [[
    [116.01, 39], [116.02, 39], [116.02, 39.01], [116.01, 39.01], [116.01, 39],
  ]]] };
  const plan = buildGsvCollectionPlan(normalizeAreaJobRequest({ regionGeometry: geometry,
    collectionMode: "sample", collectionPlannerVersion: "gsv-collection-units-v2", samplingIntervalMeters: 100 }));
  const region = createAreaRegion(geometry, { simplify: false });
  const retained = region.components.find(component => component.bounds.minLng === 116.01);
  assert.ok(plan.unitIds.length > 40);
  assert.ok([...plan.componentIndices].every(index => index === retained.componentIndex));
});

test("实际 version 3 journal 按已确认字节恢复采样结果并核实参数身份", async () => {
  const root = fileURLToPath(new URL("./.integration/gsv-collection-tests/", import.meta.url));
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, "journal-"));
  const body = request("sample");
  const identity = areaJobPlanIdentity(body);
  const path = join(directory, "collection.ndjson");
  const loaded = await loadAreaJobJournalForRequest(path, identity);
  const writer = await createAreaJobJournalWriter(path, identity, loaded);
  const plan = buildGsvCollectionPlan(body);
  assert.ok(plan.unitIds.length >= 2);
  const observations = plan.unitIds.slice(0, 2).map((sampleId, index) => ({
    sampleId, location: { lat: plan.encodedPoints[index * 4], lng: plan.encodedPoints[index * 4 + 1] },
    searchRadiusMeters: body.searchRadiusMeters, rootPanoId: null, matches: [], requestAttempts: index + 2,
  }));
  assert.equal(writer.append({ type: "probe", key: observations[0].sampleId, observation: observations[0] }), true);
  assert.equal(writer.flush(), true);
  const prefixBytes = writer.committedBytes;
  assert.ok(prefixBytes > 0);
  assert.equal(writer.append({ type: "probe", key: observations[1].sampleId, observation: observations[1] }), true);
  assert.equal(writer.flush(), true);
  const completeBytes = writer.committedBytes;
  assert.ok(completeBytes > prefixBytes);
  for await (const { value: header } of jsonLineValues(path)) {
    assert.equal(header.type, "header");
    assert.equal(header.version, 3);
    break;
  }
  const timestamp = Date.now();
  const job = { jobId: "journal-prefix", request: body,
    snapshot: { state: "completed", startedAtMillis: timestamp, coverage: {} } };
  const prefix = await loadAreaJobJournal(path, identity, { required: true, committedBytes: prefixBytes });
  assert.equal(prefix.journalBytes, prefixBytes);
  assert.deepEqual([...prefix.completedProbeKeys], [observations[0].sampleId]);
  assert.deepEqual([...prefix.completedProbeObservations.values()], observations.slice(0, 1));
  assert.equal(prefix.requestAttempts, 2);
  const prefixResult = areaJobResultFromJournal(job, prefix, timestamp);
  assert.equal(prefixResult.checkedLocations, 1);
  assert.equal(prefixResult.requestAttempts, 2);
  assert.deepEqual(prefixResult.sampleResults, observations.slice(0, 1));
  const restored = await loadAreaJobJournalForRequest(path, identity);
  assert.equal(restored.journalBytes, completeBytes);
  assert.deepEqual([...restored.completedProbeKeys], observations.map(item => item.sampleId));
  assert.deepEqual([...restored.completedProbeObservations.values()], observations);
  assert.equal(restored.requestAttempts, 5);
  const restoredResult = areaJobResultFromJournal(job, restored, timestamp);
  assert.equal(restoredResult.checkedLocations, 2);
  assert.equal(restoredResult.requestAttempts, 5);
  assert.deepEqual(restoredResult.sampleResults, observations);
  await assert.rejects(loadAreaJobJournalForRequest(path, areaJobPlanIdentity(request("sample", { includeAdjacent: false }))), /无法恢复/);
  assert.throws(() => updateAreaJobRequest(body, { includeAdjacent: false }, { hasExecuted: true }), /新.*批次/);
});

test("collectionMode 请求必须显式提供受支持的采集规划版本", () => {
  assert.throws(() => normalizeAreaJobRequest({ boundsCoordinates: bounds, collectionMode: "tile" }), /collectionPlannerVersion/);
  assert.throws(() => normalizeAreaJobRequest({ boundsCoordinates: bounds, collectionMode: "tile", collectionPlannerVersion: "gsv-collection-units-v9" }), /不支持/);
  const v1 = normalizeAreaJobRequest({ boundsCoordinates: bounds, collectionMode: "sample", collectionPlannerVersion: "gsv-collection-units-v1" });
  assert.equal(v1.collectionPlannerVersion, "gsv-collection-units-v1");
});

test("panoone.gsv declares the collection settings its collector accepts", () => {
  const settings = new URL("../plugins/panoone.gsv/collection-settings.json", import.meta.url);
  const { properties, "x-panoone-collection": collection } = JSON.parse(readFileSync(settings, "utf8"));
  assert.deepEqual(properties.collectionMode.enum, gsvOptions.GSV_COLLECTION_MODES);
  assert.deepEqual(properties.collectionPlannerVersion.enum, gsvOptions.GSV_COLLECTION_PLANNER_VERSIONS);
  assert.equal(properties.collectionPlannerVersion.default, gsvOptions.GSV_COLLECTION_PLANNER_VERSION);
  assert.deepEqual(properties.radiusMultiplier.enum, gsvOptions.GSV_RADIUS_MULTIPLIERS);
  assert.equal(collection.requestIntervalMs, gsvOptions.GSV_REQUEST_INTERVAL_MS);
  assert.equal(collection.resultBoundaryPolicy, "query-unit");
});
