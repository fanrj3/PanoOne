import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { build } from "esbuild";

async function loadModule(path) {
  const result = await build({ entryPoints: [resolve(path)], bundle: true, format: "esm", platform: "node", write: false });
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`);
}

const [{ metadataStepIssues, prepareMetadataSteps }, { metadataCellPresentation, metadataColumnLabel, metadataFieldLabel, metadataVisibleColumns }, { keyvalueConditionsReady }] = await Promise.all([
  loadModule("src/models/metadataSession.ts"), loadModule("src/lib/metadataPresentation.ts"),
  loadModule("src/lib/keyvalueFilter.ts"),
]);

// These definitions use the same defaults, visibility and numeric bounds as the operation catalog.
const operations = [
  { name: "filter_year", label: "按年份筛选", defaults: { name: "filter_year", years: [2024, 2025] }, fields: [{ key: "years", label: "拍摄年份", type: "list", itemType: "integer" }] },
  { name: "random_sample", label: "随机抽样", defaults: { name: "random_sample", mode: "fraction", frac: 0.3, count: 100, seed: 42 }, fields: [
    { key: "mode", label: "抽样方式", type: "choice", choices: ["fraction", "count"] },
    { key: "frac", label: "抽样比例", type: "number", min: 0, max: 1, visibleWhen: { mode: "fraction" } },
    { key: "count", label: "抽样数量", type: "number", min: 1, integer: true, visibleWhen: { mode: "count" } },
    { key: "seed", label: "随机种子", type: "number", min: -9007199254740991, max: 9007199254740991, integer: true },
  ] },
  { name: "filter_by_polygon", label: "按多边形范围筛选", defaults: { name: "filter_by_polygon", polygon: { type: "Polygon", coordinates: [] } }, fields: [{ key: "polygon", label: "范围 GeoJSON", type: "json" }] },
  { name: "filter_by_keyvalue", label: "按字段值筛选", defaults: { name: "filter_by_keyvalue", logic: "and", conditions: [] }, fields: [
    { key: "logic", label: "条件关系", type: "choice", choices: ["and", "or"] },
    { key: "conditions", label: "筛选条件", type: "json" },
  ] },
  { name: "filter_by_shape", label: "按形状范围筛选", defaults: { name: "filter_by_shape", shape_path: "", buffer: 0, mode: "include" }, fields: [
    { key: "shape_path", label: "形状 GeoJSON", type: "file" },
    { key: "buffer", label: "缓冲距离（米）", type: "number", min: 0 },
    { key: "mode", label: "保留方式", type: "choice", choices: ["include", "exclude"] },
  ] },
  { name: "filter_image_type", label: "按影像类型筛选", defaults: { name: "filter_image_type", image_type: "panorama" }, fields: [{ key: "image_type", label: "影像类型", type: "choice", choices: ["panorama", "perspective"] }] },
  { name: "custom", label: "自定义", defaults: { name: "custom", text: "", path: "", enabled: false }, fields: [
    { key: "text", label: "可选文本", type: "text" }, { key: "path", label: "可选文件", type: "file" }, { key: "enabled", label: "启用", type: "boolean" },
  ] },
];

test("malformed year arrays report the step and field without exposing SyntaxError", () => {
  const steps = [{ name: "filter_year" }, { name: "filter_year", years: "2024,2025" }];
  assert.deepEqual(metadataStepIssues(steps, operations), [{ position: 1, key: "years", message: "拍摄年份需要数组，例如 [2024, 2025]。" }]);
  assert.throws(() => prepareMetadataSteps(steps, operations), (error) => error instanceof Error && !(error instanceof SyntaxError) && error.message === "拍摄年份需要数组，例如 [2024, 2025]。");
  for (const years of ["{}", "2024", "[2024,]", null]) {
    assert.equal(metadataStepIssues([{ name: "filter_year", years }], operations)[0].key, "years");
  }
});

test("valid array and JSON strings are decoded without mutating the saved recipe", () => {
  const steps = [{ name: "filter_year", years: "[2024,2025]" }, { name: "filter_by_polygon", polygon: '{"type":"Polygon","coordinates":[]}' }];
  const prepared = prepareMetadataSteps(steps, operations);
  assert.deepEqual(prepared[0].years, [2024, 2025]);
  assert.deepEqual(prepared[1].polygon, { type: "Polygon", coordinates: [] });
  assert.equal(steps[0].years, "[2024,2025]");
  assert.equal(metadataStepIssues(steps, operations).length, 0);
});

test("year lists validate integer items and the backend's supported year range", () => {
  for (const years of [[], [0], [10000], [2024.5], ["2024"], [true], [Infinity]]) {
    assert.equal(metadataStepIssues([{ name: "filter_year", years }], operations).length, 1, JSON.stringify(years));
  }
  assert.equal(metadataStepIssues([{ name: "filter_year", years: [1, 2024, 9999] }], operations).length, 0);
});

test("default selectors determine visibility and hidden invalid values are removed", () => {
  const fraction = prepareMetadataSteps([{ name: "random_sample", count: NaN }], operations)[0];
  assert.equal(fraction.mode, "fraction");
  assert.equal(fraction.frac, 0.3);
  assert.equal("count" in fraction, false);
  const count = prepareMetadataSteps([{ name: "random_sample", mode: "count", frac: "invalid" }], operations)[0];
  assert.equal(count.count, 100);
  assert.equal("frac" in count, false);
});

test("visible numeric parameters require finite numbers within declared bounds", () => {
  for (const frac of [NaN, Infinity, -Infinity, null, "", false, "0.3", -0.1, 1.1]) {
    assert.equal(metadataStepIssues([{ name: "random_sample", frac }], operations)[0].key, "frac", String(frac));
  }
  for (const frac of [0, 0.3, 1]) assert.equal(metadataStepIssues([{ name: "random_sample", frac }], operations).length, 0);
  const issues = metadataStepIssues([{ name: "random_sample", mode: "count", count: 1.5, seed: 9007199254740992 }], operations);
  assert.deepEqual(issues.map(({ key }) => key), ["count", "seed"]);
  assert.match(issues[0].message, /整数/);
});

test("JSON values require an object or array and failures use localized field names", () => {
  for (const polygon of ["{", "null", "false", "42", null, false]) {
    const issues = metadataStepIssues([{ name: "filter_by_polygon", polygon }], operations, "en");
    assert.equal(issues[0].key, "polygon");
    assert.match(issues[0].message, /^Area GeoJSON requires a valid JSON object or array/);
  }
  for (const language of ["zh", "en", "es", "ja"]) {
    assert.doesNotMatch(metadataStepIssues([{ name: "filter_year", years: "2024,2025" }], operations, language)[0].message, /SyntaxError|Unexpected/);
  }
});

test("choices and booleans validate without inventing requirements for optional text or files", () => {
  assert.equal(metadataStepIssues([{ name: "custom" }], operations).length, 0);
  assert.equal(metadataStepIssues([{ name: "custom", enabled: "false" }], operations)[0].key, "enabled");
  assert.equal(metadataStepIssues([{ name: "filter_image_type", image_type: "unknown" }], operations)[0].key, "image_type");
  assert.equal(metadataStepIssues([{ name: "unsupported" }], operations)[0].key, "name");
});

test("key-value checks preserve all conditions and allow zero, false and empty-value operators", () => {
  const valid = { key: "year", op: ">=", value: 0 };
  for (const conditions of [[], {}, [valid, null], [valid, { key: "", op: "==", value: 2024 }], [{ key: "year", op: "invalid", value: 2024 }], [{ key: "year", op: "==", value: null }], [{ key: "year", op: "==" }]]) {
    assert.equal(metadataStepIssues([{ name: "filter_by_keyvalue", conditions }], operations)[0].key, "conditions");
  }
  const conditions = [valid, { key: "is_pano", op: "==", value: false }, { key: "date", op: "empty" }];
  assert.deepEqual(prepareMetadataSteps([{ name: "filter_by_keyvalue", conditions: JSON.stringify(conditions) }], operations)[0].conditions, conditions);
  assert.equal(metadataStepIssues([{ name: "filter_by_keyvalue", conditions, logic: "xor" }], operations)[0].key, "logic");
});

test("explicit empty comparison strings are accepted consistently for processing and preview", () => {
  for (const value of ["", "  ", 0, false]) {
    const conditions = [{ key: "copyright", op: "==", value }];
    assert.equal(keyvalueConditionsReady(conditions), true, JSON.stringify(value));
    assert.equal(metadataStepIssues([{ name: "filter_by_keyvalue", conditions }], operations).length, 0);
    assert.deepEqual(prepareMetadataSteps([{ name: "filter_by_keyvalue", conditions: JSON.stringify(conditions) }], operations)[0].conditions, conditions);
  }
  for (const condition of [{ key: "copyright", op: "==", value: null }, { key: "copyright", op: "==" }, { key: "", op: "==", value: "" }, { key: "  ", op: "==", value: "" }]) {
    assert.equal(keyvalueConditionsReady([condition]), false);
    assert.equal(metadataStepIssues([{ name: "filter_by_keyvalue", conditions: [condition] }], operations)[0].key, "conditions");
  }
  for (const op of ["empty", "not_empty"]) {
    const conditions = [{ key: "copyright", op }];
    assert.equal(keyvalueConditionsReady(conditions), true);
    assert.equal(metadataStepIssues([{ name: "filter_by_keyvalue", conditions }], operations).length, 0);
  }
});

test("shape filters require their existing input path and a nonnegative buffer", () => {
  assert.equal(metadataStepIssues([{ name: "filter_by_shape" }], operations)[0].key, "shape_path");
  assert.equal(metadataStepIssues([{ name: "filter_by_shape", shape_path: "area.geojson", buffer: -1 }], operations)[0].key, "buffer");
  assert.equal(metadataStepIssues([{ name: "filter_by_shape", shape_path: "area.geojson", buffer: 0 }], operations).length, 0);
});

test("legacy aliases still normalize before validation and preparation", () => {
  assert.deepEqual(prepareMetadataSteps([{ name: "only_pano" }], operations)[0], { name: "filter_image_type", image_type: "panorama" });
  const count = prepareMetadataSteps([{ name: "sample_by_frac", frac: 12 }], operations)[0];
  assert.equal(count.name, "random_sample");
  assert.equal(count.mode, "count");
  assert.equal(count.count, 12);
  assert.equal("frac" in count, false);
});

test("Mapillary capture timestamps use UTC and keep the exact original milliseconds in details", () => {
  assert.deepEqual(metadataCellPresentation("captured_at", 0, "en"), { text: "1970-01-01 00:00:00 UTC", detail: "Original timestamp: 0 ms" });
  assert.equal(metadataCellPresentation("captured_at", "0").text, "1970-01-01 00:00:00 UTC");
  assert.deepEqual(metadataCellPresentation("captured_at", 1709251200123, "en"), { text: "2024-03-01 00:00:00.123 UTC", detail: "Original timestamp: 1709251200123 ms" });
});

test("invalid or out-of-range capture timestamps remain visible and cannot throw", () => {
  for (const value of ["invalid", "2024-03", Infinity, NaN, -1, 8640000000000001, 0.5, false]) {
    const result = metadataCellPresentation("captured_at", value, "en");
    assert.equal(result.text, String(value));
    assert.match(result.detail, /original value preserved/);
  }
  for (const value of [null, undefined, ""]) assert.deepEqual(metadataCellPresentation("captured_at", value), { text: "—" });
});

test("metadata labels translate known enum values while preserving dates, IDs and custom values", () => {
  for (const date of ["2024", "2024-03", "2024-03-01", "invalid", 2024]) assert.deepEqual(metadataCellPresentation("date", date), { text: String(date) });
  assert.deepEqual(metadataCellPresentation("source_id", "001234567890123456789"), { text: "001234567890123456789" });
  assert.deepEqual(metadataCellPresentation("year", null), { text: "—" });
  assert.equal(metadataColumnLabel("captured_at", "en"), "Captured at (UTC)");
  assert.equal(metadataColumnLabel("longitude", "ja"), "経度");
  assert.equal(metadataFieldLabel("radius", "zh", "邻域半径（米）"), "邻域半径（米）");
  assert.equal(metadataFieldLabel("years", "es"), "Años de captura");
  assert.equal(metadataColumnLabel("custom_field", "en"), "custom_field");
  assert.equal(metadataColumnLabel("sequence_id", "zh"), "序列 ID");
  assert.equal(metadataColumnLabel("sequence", "zh"), "序列 ID");
  assert.equal(metadataFieldLabel("sample_per_sequence", "zh", "每条 sequence 数量"), "每条序列数量");
  assert.equal(metadataFieldLabel("keep_count", "zh"), "序列数量");
  assert.equal(metadataFieldLabel("samples_per_sequence", "zh", "每条 sequence 标签数量"), "每条序列标签数量");
  const expected = {
    image_type: { panorama: ["全景影像", "Panorama", "Panorámica", "パノラマ画像"], perspective: ["普通影像", "Perspective image", "Imagen en perspectiva", "通常画像"] },
    capture_type: { current: ["当前", "Current", "Actual", "現在"], historic: ["历史", "Historic", "Histórica", "過去"], adjacent: ["相邻", "Adjacent", "Adyacente", "隣接"] },
    time_precision: { year: ["年", "Year", "Año", "年"], month: ["月", "Month", "Mes", "月"], day: ["日", "Day", "Día", "日"], millisecond: ["毫秒", "Millisecond", "Milisegundo", "ミリ秒"] },
  };
  for (const [key, values] of Object.entries(expected)) {
    for (const [value, labels] of Object.entries(values)) {
      for (const [index, language] of ["zh", "en", "es", "ja"].entries()) {
        const result = metadataCellPresentation(key, value, language);
        assert.equal(result.text, labels[index]);
        assert.equal(result.detail.split(": ").at(-1), value);
      }
    }
    for (const value of ["unknown", "custom_value", "second", 0, false]) assert.deepEqual(metadataCellPresentation(key, value), { text: String(value) });
  }
  assert.deepEqual(metadataCellPresentation("custom_field", "panorama"), { text: "panorama" });
  const row = Object.freeze({ image_type: "panorama", time_precision: "month" });
  metadataCellPresentation("image_type", row.image_type);
  metadataCellPresentation("time_precision", row.time_precision);
  assert.deepEqual(row, { image_type: "panorama", time_precision: "month" });
});

test("compact coordinates preserve exact values in the raw view", () => {
  const longitude = -73.99041431558454;
  assert.deepEqual(metadataCellPresentation("longitude", longitude), { text: "-73.990414", detail: String(longitude) });
  assert.deepEqual(metadataCellPresentation("latitude", 0), { text: "0" });
  assert.deepEqual(metadataCellPresentation("latitude", "40.7405000"), { text: "40.7405000" });
});

test("empty columns are hidden only for complete, non-raw results", () => {
  const columns = ["year", "heading", "is_pano", "name"];
  const rows = [{ year: null, heading: 0, is_pano: false }, { year: "", name: "x" }];
  assert.deepEqual(metadataVisibleColumns(columns, rows, 2, false), columns.slice(1));
  assert.equal(metadataVisibleColumns(columns, rows, 2, true), columns);
  assert.equal(metadataVisibleColumns(columns, rows, 3, false), columns);
  assert.equal(metadataVisibleColumns(columns, [], 0, false), columns);
  assert.equal(metadataVisibleColumns(columns, [{}], 1, false), columns);
});

const { metadataFlowLayout, nearestFlowGap } = await loadModule("src/views/metadataFlowLayout.ts");

test("wrapped flows keep every insertion gap halfway between consecutive nodes", () => {
  for (const width of [260, 390, 680, 932, 1200]) {
    for (const count of [1, 2, 3, 4, 7, 8, 13, 23, 100]) {
      const layout = metadataFlowLayout(count, width);
      const occupied = new Set();
      for (let i = 0; i <= count; i++) {
        const a = layout.node(i), b = layout.node(i + 1);
        const { position, direction } = layout.edge(i);
        const step = [b.gridColumn - a.gridColumn, b.gridRow - a.gridRow];
        assert.deepEqual(step, {down:[0, 2], left:[-2, 0], right:[2, 0]}[direction]);
        assert.equal(position.gridRow * 2, a.gridRow + b.gridRow);
        assert.equal(position.gridColumn * 2, a.gridColumn + b.gridColumn);
        occupied.add(JSON.stringify(a));
        occupied.add(JSON.stringify(position));
      }
      occupied.add(JSON.stringify(layout.node(count + 1)));
      assert.equal(occupied.size, 2 * count + 3);
    }
  }
});

test("drag targets include the downward turn and the reverse row", () => {
  const gaps = [{x:120,y:30}, {x:260,y:30}, {x:340,y:80}, {x:260,y:130}, {x:120,y:130}];
  assert.equal(nearestFlowGap(gaps, 330, 83), 2);
  assert.equal(nearestFlowGap(gaps, 265, 140), 3);
  assert.equal(nearestFlowGap(gaps, 120, 135), 4);
});
