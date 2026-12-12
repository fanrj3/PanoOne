import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { regionGeometriesEqual } from "../../service-runtime/region-geometry.js";

const bundle = await build({
  entryPoints: [path.resolve("src/lib/regionGeometry.ts")],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
});
const geometry = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);
const {
  editableRegionPolygons, geometryFromEditablePolygons, parseRegionGeometry, regionAreaKm2,
  regionBounds, regionCounts, regionIsRectangle, regionPayload, regionSelectionForPolygon, removeRegionPart,
  sourceRegionGeometry, translateRegionPolygon, updateRegionVertex,
} = geometry;

const outer = [[118.70, 31.90], [118.74, 31.90], [118.74, 31.94], [118.70, 31.94]];
const hole = [[118.71, 31.91], [118.72, 31.91], [118.72, 31.92], [118.71, 31.92]];
const distant = [[118.90, 32.10], [118.92, 32.10], [118.92, 32.12], [118.90, 32.12]];
const region = geometryFromEditablePolygons([[outer, hole], [distant]]);

test("区域读取保留全部 Polygon 与内部空洞", () => {
  const payload = {
    type: "FeatureCollection",
    features: [
      { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [outer, hole] } },
      { type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [distant] } },
    ],
  };
  assert.ok(regionGeometriesEqual(parseRegionGeometry(payload), region));
  assert.deepEqual(regionCounts(region), { polygons: 2, holes: 1, vertices: 12 });
  assert.deepEqual(regionBounds(region), [118.70, 31.90, 118.92, 32.12]);
});

test("区域导出重新读取后保留完整几何与坐标精度", () => {
  const exported = JSON.parse(regionPayload(region));
  assert.equal(exported.features.length, 1);
  assert.equal(exported.features[0].geometry.type, "MultiPolygon");
  assert.ok(regionGeometriesEqual(exported, region));
  const precise = parseRegionGeometry([[118.700000123, 31.900000456], [118.74, 31.9], [118.72, 31.94]]);
  assert.deepEqual(parseRegionGeometry(JSON.parse(regionPayload(precise))), precise);
});

test("旧范围读取与完整范围读取使用同一校验", () => {
  assert.ok(regionGeometriesEqual(sourceRegionGeometry({ kind: "area", boundsCoordinates: outer }), parseRegionGeometry(outer)));
  assert.ok(regionGeometriesEqual(sourceRegionGeometry({ kind: "area", regionGeometry: region }), region));
  assert.equal(sourceRegionGeometry({ kind: "import" }), null);
  assert.ok(regionGeometriesEqual(sourceRegionGeometry({ kind: "area", bbox: [118.70, 31.90, 118.74, 31.94] }), parseRegionGeometry(outer)));
  assert.throws(() => sourceRegionGeometry({ kind: "area", regionGeometry: region, boundsCoordinates: outer }), /不一致/);
});

test("面积累计全部 Polygon 并扣除内部空洞", () => {
  const radians = Math.PI / 180;
  const rectangleArea = (west, south, east, north) => 6371.0088 ** 2 * (east - west) * radians
    * (Math.sin(north * radians) - Math.sin(south * radians));
  const expected = rectangleArea(118.70, 31.90, 118.74, 31.94)
    - rectangleArea(118.71, 31.91, 118.72, 31.92)
    + rectangleArea(118.90, 32.10, 118.92, 32.12);
  assert.ok(Math.abs(regionAreaKm2(region) - expected) < 1e-7);
  assert.equal(regionAreaKm2(null), 0);
});

test("顶点编辑只更新所选 Polygon 的对应边界", () => {
  const polygons = editableRegionPolygons(region);
  const point = polygons[0][1][0];
  const changed = updateRegionVertex(region, 0, 1, 0, [point[0] + 0.001, point[1] + 0.001]);
  const updated = editableRegionPolygons(changed);
  assert.ok(regionGeometriesEqual(geometryFromEditablePolygons([updated[1]]), geometryFromEditablePolygons([polygons[1]])));
  assert.deepEqual(updated[0][0], polygons[0][0]);
  assert.equal(regionCounts(changed).holes, 1);
  assert.throws(() => updateRegionVertex(region, 0, 1, 0, [119.5, 33]), /无效/);
});

test("移动 Polygon 时外环及内部空洞共同移动", () => {
  const polygons = editableRegionPolygons(region);
  const expected = polygons.map((polygon, index) => index === 0
    ? polygon.map((ring) => ring.map(([longitude, latitude]) => [longitude + 0.05, latitude + 0.05])) : polygon);
  const translated = translateRegionPolygon(region, 0, 0.05, 0.05);
  assert.ok(regionGeometriesEqual(translated, geometryFromEditablePolygons(expected)));
  assert.deepEqual(regionCounts(translated), regionCounts(region));
  assert.throws(() => translateRegionPolygon(region, 0, 100, 0), /WGS84/);
});

test("删除空洞和 Polygon 保留其余范围", () => {
  const withoutHole = removeRegionPart(region, 0, 1);
  assert.ok(regionGeometriesEqual(withoutHole, geometryFromEditablePolygons([[outer], [distant]])));
  assert.ok(regionAreaKm2(withoutHole) > regionAreaKm2(region));
  const withoutFirst = removeRegionPart(region, 0, 0);
  assert.ok(regionGeometriesEqual(withoutFirst, parseRegionGeometry(distant)));
  assert.equal(removeRegionPart(withoutFirst, 0, 0), null);
});

test("矩形判断包含完整 Polygon 结构", () => {
  assert.equal(regionIsRectangle(parseRegionGeometry(outer)), true);
  assert.equal(regionIsRectangle(geometryFromEditablePolygons([[outer, hole]])), false);
  assert.equal(regionIsRectangle(region), false);
  assert.equal(regionIsRectangle(null), false);
});

test("重叠 Feature 的面积按合并后的区域计算", () => {
  const merged = parseRegionGeometry({
    type: "FeatureCollection",
    features: [outer, [[118.72, 31.90], [118.76, 31.90], [118.76, 31.94], [118.72, 31.94]]]
      .map((ring) => ({ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [ring] } })),
  });
  const expected = parseRegionGeometry([118.70, 31.90, 118.76, 31.94]);
  assert.ok(regionGeometriesEqual(merged, expected));
  assert.ok(Math.abs(regionAreaKm2(merged) - regionAreaKm2(expected)) < 1e-8);
});

test("移动越过其他 Polygon 后保持选择编辑对象及内部环", () => {
  const polygons = editableRegionPolygons(region);
  const targetPolygon = polygons[0].map((ring) => ring.map(([longitude, latitude]) => [longitude + 0.4, latitude + 0.4]));
  const moved = translateRegionPolygon(region, 0, 0.4, 0.4);
  const selected = regionSelectionForPolygon(moved, targetPolygon, 1);
  const selectedPolygon = editableRegionPolygons(moved)[selected.polygonIndex];
  assert.ok(regionGeometriesEqual(geometryFromEditablePolygons([selectedPolygon]), geometryFromEditablePolygons([targetPolygon])));
  assert.ok(regionGeometriesEqual(parseRegionGeometry(selectedPolygon[selected.ringIndex]), parseRegionGeometry(targetPolygon[1])));
});

test("合并 Polygon 后保持选择包含编辑区域的 Polygon", () => {
  const targetPolygon = [outer];
  const merged = geometryFromEditablePolygons([[outer], [[[118.72, 31.90], [118.76, 31.90], [118.76, 31.94], [118.72, 31.94]]]]);
  const selected = regionSelectionForPolygon(merged, targetPolygon);
  assert.equal(selected.polygonIndex, 0);
  assert.equal(selected.ringIndex, 0);
  assert.throws(() => regionSelectionForPolygon(merged, [distant]), /未保留/);
});

test("内部环重新排序后保持选择编辑的空洞", () => {
  const anotherHole = [[118.725, 31.925], [118.73, 31.925], [118.73, 31.93], [118.725, 31.93]];
  const targetPolygon = [outer, anotherHole, hole];
  const reordered = geometryFromEditablePolygons([targetPolygon]);
  const selected = regionSelectionForPolygon(reordered, targetPolygon, 2);
  const selectedRing = editableRegionPolygons(reordered)[selected.polygonIndex][selected.ringIndex];
  assert.ok(regionGeometriesEqual(parseRegionGeometry(selectedRing), parseRegionGeometry(hole)));
});
