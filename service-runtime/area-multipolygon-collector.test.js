import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import { findAreaBaselineSpec } from "../scripts/benchmarks/area-baseline-areas.mjs";
import { createAreaRegion } from "../plugins/panoone.gsv/collector/region.mjs";
import { prepareAreaProbePlan } from "../plugins/panoone.gsv/collector/probe-plan.mjs";
import { parseRegionGeometry, regionPolygons } from "./region-geometry.js";
import { areaProbeKey, createAreaJobJournalWriter, loadAreaJobJournal } from "./area/journal.js";
import { collectAreaMetadata } from "./area/gsv-collector.js";
import { AREA_LEGACY_PLANNER_VERSION, AREA_REGION_PLANNER_VERSION, normalizeAreaJobRequest, updateAreaJobRequest } from "./area/request.js";
import { sanitizeAreaJobInput } from "./area/snapshot.js";
import { serverVersion } from "./http/version.js";

const melbourne = findAreaBaselineSpec("melbourne-small");
const newYork = findAreaBaselineSpec("new-york-medium");
const ringFor = (area) => {
  const ring = area.boundsCoordinates.map(({ lng, lat }) => [lng, lat]);
  return [...ring, ring[0]];
};
const distantGeometry = { type: "MultiPolygon", coordinates: [[ringFor(melbourne)], [ringFor(newYork)]] };
const rectangle = (west, south, east, north) => [[west, south], [east, south], [east, north], [west, north], [west, south]];
const holeGeometry = {
  type: "Polygon",
  coordinates: [rectangle(0, 0, 0.01, 0.01), rectangle(0.002, 0.002, 0.008, 0.008)],
};
const temporaryRoot = fileURLToPath(new URL("../.integration/test-temp/", import.meta.url));

function coordinateKey(point) {
  return `${point.lat.toFixed(7)},${point.lng.toFixed(7)}`;
}

describe("完整区域几何的 Google 规划与恢复", () => {
  it("服务能力声明包含区域几何版本及两个规划版本", () => {
    const version = serverVersion({ areaMetadataConcurrency: 4, areaMetadataInitialConcurrency: 4 });
    assert.ok(version.features.includes("area-region-geometry-v2"));
    assert.equal(version.areaMetadata.regionGeometrySchemaVersion, 2);
    assert.deepEqual(version.areaMetadata.regionGeometryTypes, ["Polygon", "MultiPolygon"]);
    assert.deepEqual(version.areaMetadata.supportedPlannerVersions, [AREA_LEGACY_PLANNER_VERSION, AREA_REGION_PLANNER_VERSION]);
  });

  it("保存全部 Polygon 和内部空洞并核实请求几何身份", () => {
    const request = normalizeAreaJobRequest({ regionGeometry: distantGeometry, crawlingDistanceMeters: 400 });
    assert.equal(request.plannerVersion, AREA_REGION_PLANNER_VERSION);
    assert.match(request.geometryFingerprint, /^sha256:[a-f0-9]{64}$/);
    assert.equal(regionPolygons(request.regionGeometry).length, 2);
    assert.equal(request.boundsCoordinates, undefined);
    assert.deepEqual(normalizeAreaJobRequest(request), request);
    assert.throws(() => normalizeAreaJobRequest({ ...request, regionGeometry: holeGeometry }), /geometryFingerprint/);
    assert.throws(() => normalizeAreaJobRequest({ ...request, plannerVersion: "unrecognized" }), /规划版本/);
    assert.throws(() => normalizeAreaJobRequest({ regionGeometry: distantGeometry, boundsCoordinates: melbourne.boundsCoordinates }), /不一致/);
    const legacy = normalizeAreaJobRequest({ boundsCoordinates: melbourne.boundsCoordinates });
    assert.equal(legacy.plannerVersion, AREA_LEGACY_PLANNER_VERSION);
    assert.deepEqual(legacy.boundsCoordinates, melbourne.boundsCoordinates);
    const summary = sanitizeAreaJobInput(normalizeAreaJobRequest({ regionGeometry: holeGeometry }));
    assert.equal(summary.polygonCount, 1);
    assert.equal(summary.holeCount, 1);
    assert.deepEqual(summary.boundsExtents, { minLat: 0, maxLat: 0.01, minLng: 0, maxLng: 0.01 });
  });

  it("相距较远的区域分别规划并使用累计资源预算", async () => {
    const request = { regionGeometry: distantGeometry, crawlingDistanceMeters: 400, usesOfficialMetadata: true };
    const plan = await prepareAreaProbePlan(request, { memoryBudgetBytes: 16 * 1024 ** 2 });
    assert.equal(plan.cancelled, false);
    assert.equal(plan.regionSummary.polygonCount, 2);
    assert.equal(plan.resourceEstimate.estimateKind, "component-grid-upper-bound");
    assert.ok(plan.resourceEstimate.estimatedMemoryBytes < 16 * 1024 ** 2);
    assert.ok(plan.points.length > 0 && plan.points.length < 1_000);
    const region = createAreaRegion(distantGeometry, { simplify: false });
    for (const component of region.components) {
      const points = plan.points.filter((point) => point.componentIndex === component.componentIndex);
      assert.ok(points.length > 0);
      assert.ok(points.every(component.originalContains));
    }
    const reordered = { type: "MultiPolygon", coordinates: [...distantGeometry.coordinates].reverse() };
    const repeated = await prepareAreaProbePlan({ ...request, regionGeometry: reordered });
    assert.equal(repeated.geometryFingerprint, plan.geometryFingerprint);
    assert.deepEqual(repeated.points, plan.points);
    assert.equal(new Set(plan.points.map(coordinateKey)).size, plan.points.length);
    await assert.rejects(prepareAreaProbePlan(request, { memoryBudgetBytes: 1024 }), { code: "AREA_PLANNING_MEMORY_LIMIT" });
  });

  it("未执行任务可以更新范围，已经执行的任务保持原有几何和规划身份", () => {
    const original = normalizeAreaJobRequest({ boundsCoordinates: melbourne.boundsCoordinates, crawlingDistanceMeters: 400 });
    const updated = updateAreaJobRequest(original, { regionGeometry: distantGeometry });
    assert.equal(updated.plannerVersion, AREA_REGION_PLANNER_VERSION);
    assert.notEqual(updated.geometryFingerprint, original.geometryFingerprint);
    assert.equal(updated.boundsCoordinates, undefined);
    assert.throws(() => updateAreaJobRequest(updated, { regionGeometry: holeGeometry }, { hasExecuted: true }), { status: 409 });
    assert.throws(() => updateAreaJobRequest(updated, { boundsCoordinates: melbourne.boundsCoordinates }, { hasExecuted: true }), { status: 409 });
    const equivalent = updateAreaJobRequest(original, { regionGeometry: { type: "Polygon", coordinates: [ringFor(melbourne)] } }, { hasExecuted: true });
    assert.deepEqual(equivalent.boundsCoordinates, original.boundsCoordinates);
    assert.equal(equivalent.regionGeometry, undefined);
    assert.equal(equivalent.plannerVersion, original.plannerVersion);
    assert.equal(equivalent.geometryFingerprint, original.geometryFingerprint);
    const second = updateAreaJobRequest(updated, { options: { outdoorOnly: false } }, { hasExecuted: true });
    assert.equal(second.geometryFingerprint, updated.geometryFingerprint);
  });

  it("独立 bbox 输入转换为完整几何，已有几何或坐标数组具有范围优先级", () => {
    const bbox = [0, 0, 0.01, 0.01];
    const request = normalizeAreaJobRequest({ bbox });
    assert.equal(request.plannerVersion, AREA_REGION_PLANNER_VERSION);
    assert.deepEqual(request.regionGeometry, parseRegionGeometry({ bbox }));
    assert.equal(request.boundsCoordinates, undefined);
    const summaryOnly = normalizeAreaJobRequest({ regionGeometry: holeGeometry, bbox });
    assert.deepEqual(summaryOnly.regionGeometry, parseRegionGeometry(holeGeometry));
    const legacy = normalizeAreaJobRequest({ boundsCoordinates: melbourne.boundsCoordinates, bbox });
    assert.equal(legacy.plannerVersion, AREA_LEGACY_PLANNER_VERSION);
    assert.deepEqual(legacy.boundsCoordinates, melbourne.boundsCoordinates);
    const changed = updateAreaJobRequest(legacy, { bbox });
    assert.deepEqual(changed.regionGeometry, request.regionGeometry);
    assert.equal(changed.plannerVersion, AREA_REGION_PLANNER_VERSION);
    assert.throws(() => updateAreaJobRequest(legacy, { bbox }, { hasExecuted: true }), { status: 409 });
    assert.throws(() => normalizeAreaJobRequest({ bbox: [0, 0, 0, 1] }), /无效/);
  });

  it("原始几何完整排除内部空洞并保留空洞中的独立区域", async () => {
    const geometry = { type: "MultiPolygon", coordinates: [holeGeometry.coordinates, [rectangle(0.004, 0.004, 0.006, 0.006)]] };
    const region = createAreaRegion(geometry, { simplify: false });
    assert.equal(region.summary.polygonCount, 2);
    assert.equal(region.summary.holeCount, 1);
    assert.equal(region.originalContains({ lat: 0.003, lng: 0.003 }), false);
    assert.equal(region.originalContains({ lat: 0.005, lng: 0.005 }), true);
    assert.equal(region.originalContains({ lat: 0.002, lng: 0.005 }), true);
    const plan = await prepareAreaProbePlan({ regionGeometry: geometry, crawlingDistanceMeters: 100, usesOfficialMetadata: true });
    assert.ok(plan.points.every(region.originalContains));
    assert.equal(new Set(plan.points.map((point) => point.componentIndex)).size, 2);
  });

  it("重叠和重复 Polygon 合并为同一有效范围", async () => {
    const first = { type: "Polygon", coordinates: [rectangle(0, 0, 0.006, 0.01)] };
    const second = { type: "Polygon", coordinates: [rectangle(0.004, 0, 0.01, 0.01)] };
    const collection = { type: "FeatureCollection", features: [first, second, first].map((geometry) => ({ type: "Feature", properties: {}, geometry })) };
    const request = { regionGeometry: collection, crawlingDistanceMeters: 100, usesOfficialMetadata: true };
    const plan = await prepareAreaProbePlan(request);
    const rectanglePlan = await prepareAreaProbePlan({ ...request, regionGeometry: { type: "Polygon", coordinates: [rectangle(0, 0, 0.01, 0.01)] } });
    assert.equal(plan.regionSummary.polygonCount, 1);
    assert.equal(plan.points.length, rectanglePlan.points.length);
    assert.deepEqual(plan.points, rectanglePlan.points);
  });

  it("保留 hybrid 和 legacy 的搜索参数以及坐标去重规则", async () => {
    const request = { regionGeometry: holeGeometry, crawlingDistanceMeters: 250 };
    const hybrid = await prepareAreaProbePlan({ ...request, usesRecommendedHybrid: true });
    const legacy = await prepareAreaProbePlan({ ...request, usesStreetViewDownloadCompatibility: true });
    const region = createAreaRegion(holeGeometry, { simplify: false });
    assert.ok(hybrid.points.some((point) => point.searchProfile === "dense-geophoto"));
    assert.ok(hybrid.points.some((point) => point.searchProfile === "legacy-wide-geophoto"));
    for (const plan of [hybrid, legacy]) {
      assert.ok(plan.points.every(region.originalContains));
      assert.equal(new Set(plan.points.map(coordinateKey)).size, plan.points.length);
      assert.ok(plan.points.filter((point) => point.searchProfile === "legacy-wide-geophoto")
        .every((point) => point.searchRadiusMeters === 1000));
    }
  });

  it("没有网格点的有效区域使用内部坐标并支持种子点所属区域", async () => {
    const triangle = { type: "Polygon", coordinates: [[[0, 0.0004], [0.0004, 0], [0.0004, 0.0004], [0, 0.0004]]] };
    const plan = await prepareAreaProbePlan({ regionGeometry: triangle, crawlingDistanceMeters: 500, usesOfficialMetadata: true });
    const region = createAreaRegion(triangle);
    assert.equal(plan.points.length, 1);
    assert.ok(region.originalContains(plan.points[0]));
    const first = createAreaRegion(distantGeometry).components[0].interiorPoint;
    const seeds = await prepareAreaProbePlan({ regionGeometry: distantGeometry, crawlingDistanceMeters: 400, usesOfficialMetadata: true,
      seedPoints: [first, first, { lat: 0, lng: 0 }] });
    assert.equal(seeds.seedPointCount, 1);
    assert.equal(new Set(seeds.points.map((point) => point.componentIndex)).size, 2);
  });

  it("真实 Worker 在多个区域规划期间响应取消", async () => {
    let cancelled = false;
    const plan = await prepareAreaProbePlan({ regionGeometry: distantGeometry, crawlingDistanceMeters: 20 }, {
      shouldCancel: () => cancelled,
      onProgress: (progress) => { if (progress.stage === "sampling") cancelled = true; },
    });
    assert.equal(plan.cancelled, true);
    assert.deepEqual(plan.points, []);
  });

  it("新版 journal 核实几何和规划身份，旧版 journal 保持可恢复", async () => {
    mkdirSync(temporaryRoot, { recursive: true });
    const directory = mkdtempSync(join(temporaryRoot, "region-journal-"));
    const path = join(directory, "probes.ndjson");
    const request = normalizeAreaJobRequest({ regionGeometry: holeGeometry, crawlingDistanceMeters: 100 });
    const plan = await prepareAreaProbePlan({ ...request, usesOfficialMetadata: true });
    const key = areaProbeKey(plan.points[0]);
    const writer = await createAreaJobJournalWriter(path, request);
    writer.append({ type: "probe", key, observation: { status: "completed" } });
    assert.equal(writer.flush(), true);
    const loaded = await loadAreaJobJournal(path, request);
    assert.equal(loaded.geometryFingerprint, request.geometryFingerprint);
    assert.equal(loaded.plannerVersion, request.plannerVersion);
    assert.deepEqual([...loaded.completedProbeKeys], [key]);
    const other = normalizeAreaJobRequest({ regionGeometry: distantGeometry });
    await assert.rejects(loadAreaJobJournal(path, other), /无法恢复/);
    await assert.rejects(createAreaJobJournalWriter(path, other), /无法恢复/);
    const header = JSON.parse(readFileSync(path, "utf8").split("\n")[0]);
    assert.equal(header.version, 2);
    const legacyPath = join(directory, "legacy.ndjson");
    const legacyRequest = normalizeAreaJobRequest({ boundsCoordinates: melbourne.boundsCoordinates });
    writeFileSync(legacyPath, `${JSON.stringify({ type: "header", version: 1 })}\n${JSON.stringify({ type: "probe", key })}\n`);
    assert.deepEqual([...(await loadAreaJobJournal(legacyPath, legacyRequest)).completedProbeKeys], [key]);
    await assert.rejects(loadAreaJobJournal(legacyPath, request), /无法恢复/);
  });

  it("采集器完整规划新范围并报告缺少 official key 的实际配置错误", async () => {
    const result = await collectAreaMetadata({ regionGeometry: holeGeometry, strategy: "official-metadata", crawlingDistanceMeters: 400 });
    assert.equal(result.terminationReason, "configuration-error");
    assert.deepEqual(result.input.regionGeometry, parseRegionGeometry(holeGeometry));
    assert.equal(result.coverage.plannerVersion, AREA_REGION_PLANNER_VERSION);
    assert.equal(result.coverage.rangePreparation.holeCount, 1);
    assert.equal(result.coverageQa.probeSummary.plannedProbes, result.checkedLocations);
    assert.equal(result.coverageQa.probeSummary.failedProbes, result.checkedLocations);
  });
});
