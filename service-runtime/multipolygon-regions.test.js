import { GeoJSONReader, IndexedPointInAreaLocator, Coordinate, Location } from "./geometry/jsts.bundle.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { test } from "node:test";
import { parseRegionGeometry, regionPolygons, regionGeometriesEqual, regionLegacyBounds } from "./region-geometry.js";
import { createAreaCoverageQaAccumulator, prepareAreaCoverageQaAccumulator } from "../plugins/panoone.gsv/collector/coverage-qa.mjs";
import { planDeterministicPolygonTiles } from "./area-polygon-tiler.js";
import { createAreaTileCheckpointStore } from "./area-tile-checkpoint-store.js";
import { buildAreaTileMergeBundle } from "./area-tile-result-merger.js";

const first = [[[116, 39], [116.02, 39], [116.02, 39.02], [116, 39.02], [116, 39]],
  [[116.008, 39.008], [116.012, 39.008], [116.012, 39.012], [116.008, 39.012], [116.008, 39.008]]];
const second = [[[121, 31], [121.01, 31], [121.01, 31.01], [121, 31.01], [121, 31]]];
const input = { type: "MultiPolygon", coordinates: [first, second] };
const geometry = parseRegionGeometry(input);

test("区域读取保留全部多边形和内部空洞，并规范化等价输入", () => {
  assert.equal(regionPolygons(geometry).length, 2);
  assert.equal(regionPolygons(geometry)[0].length, 2);
  const collection = { type: "FeatureCollection", features: [second, first, first].map((coordinates) =>
    ({ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: coordinates.map((ring) => [...ring].reverse()) } })) };
  assert.deepEqual(parseRegionGeometry(collection), geometry);
  assert.equal(regionLegacyBounds(geometry), undefined);
  assert.equal(regionGeometriesEqual(input, collection), true);
});

test("区域校验标明无效要素位置，并拒绝冲突范围", () => {
  const invalid = { type: "Polygon", coordinates: [[[0, 0], [1, 1], [0, 1], [1, 0], [0, 0]]] };
  assert.throws(() => parseRegionGeometry({ type: "FeatureCollection", features: [
    { type: "Feature", geometry: { type: "Polygon", coordinates: second } },
    { type: "Feature", geometry: invalid },
  ] }), /features\[1\].geometry/);
  assert.throws(() => parseRegionGeometry({ regionGeometry: input, boundsCoordinates: second[0] }), /不一致/);
  assert.throws(() => parseRegionGeometry({ type: "Polygon", coordinates: [first[0], second[0]] }), /无效/);
  assert.throws(() => parseRegionGeometry({ type: "Polygon", coordinates: [[[0, 0, 5], [1, 0, 5], [0, 1, 5]]] }), /WGS84/);
  assert.throws(() => parseRegionGeometry({ type: "Polygon", coordinates: [[[false, 0], [1, 0], [0, 1]]] }), /WGS84/);
});

test("重叠范围通过真实几何并集计算面积", () => {
  const merged = parseRegionGeometry({ type: "MultiPolygon", coordinates: [
    [[[0, 0], [2, 0], [2, 2], [0, 2], [0, 0]]],
    [[[1, 0], [3, 0], [3, 2], [1, 2], [1, 0]]],
  ] });
  assert.equal(new GeoJSONReader().read(merged).getArea(), 6);
});

test("矩形范围文件使用完整几何规划格子", () => {
  const plan = planDeterministicPolygonTiles({ bbox: [116, 39, 116.001, 39.001] });
  assert.equal(plan.schemaVersion, 2);
  assert.equal(regionGeometriesEqual(plan.regionGeometry, [116, 39, 116.001, 39.001]), true);
});

test("覆盖统计使用独立网格并排除空洞内部格子", () => {
  const probes = [{ lng: 116.004, lat: 39.004, componentIndex: 0 }, { lng: 121.005, lat: 31.005, componentIndex: 1 }];
  const qa = createAreaCoverageQaAccumulator({ regionGeometry: geometry, probes, probeSpacingMeters: 50 });
  qa.recordProbe(probes[0]);
  qa.recordProbe(probes[1]);
  const snapshot = qa.snapshot();
  assert.equal(snapshot.schemaVersion, 2);
  assert.equal(snapshot.cellGrids.length, 2);
  assert.equal(snapshot.probeSummary.checkedProbes, 2);
  assert.equal(new Set(snapshot.gapClassification.cells.map((cell) => cell.cellId)).size, snapshot.gapClassification.cells.length);
  assert.ok(snapshot.cellGrid.totalCells < 200);
  assert.ok(snapshot.gapClassification.cells.every(({ bounds }) =>
    !(bounds.west >= 116.008 && bounds.east <= 116.012 && bounds.south >= 39.008 && bounds.north <= 39.012)));
  assert.throws(() => qa.recordProbe(probes[0]), /twice/);
  assert.throws(() => createAreaCoverageQaAccumulator({ regionGeometry: geometry,
    probes: [{ lng: 116.01, lat: 39.01, componentIndex: 0 }], probeSpacingMeters: 50 }), /不属于/);
});

test("覆盖统计初始化响应取消", async () => {
  const result = await prepareAreaCoverageQaAccumulator({ regionGeometry: geometry, probes: [], probeSpacingMeters: 50 }, { shouldCancel: () => true });
  assert.equal(result, null);
});

test("空洞边界的探测统计归入相邻有效格子", () => {
  const boundary = { lng: 0.01, lat: 0.01, componentIndex: 0 };
  const qa = createAreaCoverageQaAccumulator({ regionGeometry: { type: "Polygon", coordinates: [
    [[0, 0], [0.03, 0], [0.03, 0.03], [0, 0.03], [0, 0]],
    [[0.01, 0.01], [0.02, 0.01], [0.02, 0.02], [0.01, 0.02], [0.01, 0.01]],
  ] }, probes: [boundary], probeSpacingMeters: 250, maxCells: 9 });
  qa.recordProbe(boundary);
  const snapshot = qa.snapshot();
  assert.equal(snapshot.gapClassification.summary.inAreaCells, 8);
  assert.equal(snapshot.gapClassification.summary.outsideAreaCells, 1);
  assert.equal(snapshot.cells.reduce((sum, cell) => sum + cell.checkedProbes, 0), 1);
  assert.ok(snapshot.gapClassification.cells.every((cell) => cell.cellId !== "p0-r1-c1"));
});

test("多区域格子规划保持面积、空洞和确定性标识", () => {
  const plan = planDeterministicPolygonTiles({ regionGeometry: geometry, targetTileSizeMeters: 500 });
  assert.equal(plan.schemaVersion, 2);
  assert.equal(plan.grid.componentCount, 2);
  assert.ok(plan.grid.candidateTiles < 100);
  assert.ok(Math.abs(plan.summary.polygonAreaKm2 - plan.summary.tiledIntersectionAreaKm2) < 1e-8);
  const reordered = { type: "MultiPolygon", coordinates: [second, first].map((polygon) => polygon.map((ring) => [...ring].reverse())) };
  assert.deepEqual(planDeterministicPolygonTiles({ regionGeometry: reordered, targetTileSizeMeters: 500 }), plan);
  assert.throws(() => planDeterministicPolygonTiles({ regionGeometry: geometry, boundsCoordinates: second[0] }), /不一致/);
  const hole = new Coordinate(116.01, 39.01);
  assert.ok(plan.tiles.every((tile) => new IndexedPointInAreaLocator(new GeoJSONReader().read(tile.regionGeometry)).locate(hole) === Location.EXTERIOR));
});

test("完整范围经过 checkpoint、停止、合并和恢复后保持等价", () => {
  const base = fileURLToPath(new URL("../.integration/multipolygon-checkpoints/", import.meta.url));
  mkdirSync(base, { recursive: true });
  const root = mkdtempSync(join(base, "run-"));
  const plan = planDeterministicPolygonTiles({ regionGeometry: geometry, targetTileSizeMeters: 2000 });
  const store = createAreaTileCheckpointStore({ rootDir: root });
  const checkpoint = store.createCheckpoint({ jobId: "region-test", plan, collectionSettings: { crawlingDistanceMeters: 30 } });
  assert.equal(checkpoint.schemaVersion, 2);
  assert.deepEqual(checkpoint.plan.regionGeometry, geometry);
  const reloaded = createAreaTileCheckpointStore({ rootDir: root });
  assert.deepEqual(reloaded.loadCheckpoint("region-test"), checkpoint);
  const cancelled = reloaded.cancelCheckpoint("region-test");
  const bundle = buildAreaTileMergeBundle({ checkpoint: cancelled, partialResults: [] });
  const merged = JSON.parse(bundle.artifacts.find((artifact) => artifact.key === "json").bytes.toString());
  assert.deepEqual(merged.input.regionGeometry, geometry);
  reloaded.resumeUnfinishedTiles("region-test");
  const resumed = reloaded.loadCheckpoint("region-test");
  assert.deepEqual(resumed.plan.regionGeometry, geometry);
  assert.ok(resumed.tiles.every((tile) => tile.state === "queued"));
  assert.equal(reloaded.verifyCheckpoint("region-test").valid, true);
});
