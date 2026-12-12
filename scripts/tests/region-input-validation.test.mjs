import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { build } from "esbuild";

const bundle = await build({
  entryPoints: [path.resolve("src/lib/regionInputValidation.ts")],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
});
const { validateBoundsInput, validateRegionJsonInput } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

test("empty and whitespace bounds identify each missing field before geometry parsing", () => {
  assert.deepEqual(validateBoundsInput(["", " ", "\t", "\n"]), {
    ok: false,
    issues: { west: "missing", south: "missing", east: "missing", north: "missing" },
  });
  assert.equal(validateBoundsInput(["0", "0", "1"]).issues.north, "missing");
  assert.deepEqual(validateBoundsInput([]).issues, {
    west: "missing", south: "missing", east: "missing", north: "missing",
  });
});

test("non-finite entries remain distinguishable from missing entries and zero", () => {
  const input = ["abc", "-Infinity", "1e309", "NaN"];
  assert.deepEqual(validateBoundsInput(input).issues, {
    west: "not-finite", south: "not-finite", east: "not-finite", north: "not-finite",
  });
  assert.deepEqual(input, ["abc", "-Infinity", "1e309", "NaN"]);
  assert.equal(validateBoundsInput(["0", "0", "1", "1"]).ok, true);
});

test("WGS84 longitude and latitude violations belong to their fields", () => {
  assert.deepEqual(validateBoundsInput(["-181", "-91", "181", "91"]).issues, {
    west: "longitude-range", south: "latitude-range", east: "longitude-range", north: "latitude-range",
  });
  assert.deepEqual(validateBoundsInput(["-10", "-90", "10", "90"]).issues, {
    south: "supported-latitude", north: "supported-latitude",
  });
});

test("reversed or equal rectangle edges identify both fields in the affected axis", () => {
  for (const input of [["20", "0", "10", "1"], ["10", "0", "10", "1"]]) {
    assert.deepEqual(validateBoundsInput(input).issues, { west: "longitude-order", east: "longitude-order" });
  }
  for (const input of [["0", "20", "1", "10"], ["0", "10", "1", "10"]]) {
    assert.deepEqual(validateBoundsInput(input).issues, { south: "latitude-order", north: "latitude-order" });
  }
  assert.deepEqual(validateBoundsInput(["1", "1", "0", "0"]).issues, {
    west: "longitude-order", east: "longitude-order", south: "latitude-order", north: "latitude-order",
  });
});

test("current 180 degree span and 85 degree latitude constraints are preserved", () => {
  assert.deepEqual(validateBoundsInput(["-100", "0", "100", "1"]).issues, {
    west: "longitude-span", east: "longitude-span",
  });
  assert.equal(validateBoundsInput(["0", "-85", "180", "85"]).ok, true);
  assert.equal(validateBoundsInput(["-180", "-85", "0", "85"]).ok, true);
});

test("valid decimal bounds pass through the shared parser without changing their input", () => {
  const input = [" 116.38 ", "39.90", "116.40", "39.92"];
  const result = validateBoundsInput(input);
  assert.equal(result.ok, true);
  assert.equal(result.geometry.type, "Polygon");
  const ring = result.geometry.coordinates[0];
  assert.equal(ring.length, 5);
  assert.deepEqual([...new Set(ring.map(([longitude]) => longitude))].sort(), [116.38, 116.4]);
  assert.deepEqual([...new Set(ring.map(([, latitude]) => latitude))].sort(), [39.9, 39.92]);
  assert.deepEqual(input, [" 116.38 ", "39.90", "116.40", "39.92"]);
});

test("JSON distinguishes missing input, invalid syntax and invalid geometry", () => {
  assert.deepEqual(validateRegionJsonInput("  "), { ok: false, issue: "missing" });
  assert.equal(validateRegionJsonInput("[[1,2],]").issue, "syntax");
  for (const input of ["null", "{}", '{"type":"Point","coordinates":[0,0]}', "[[0,0],[1,1],[2,2]]"]) {
    assert.equal(validateRegionJsonInput(input).issue, "geometry");
  }
  assert.equal(validateRegionJsonInput("[[0,0],[1,1]]").issue, "vertices");
  assert.equal(validateRegionJsonInput("[[0,0],[1,0],[1,86]]").issue, "coordinates");
  assert.equal(validateRegionJsonInput("[-100,0,100,1]").issue, "longitude-span");
});

test("JSON accepts valid coordinate pairs and all supported GeoJSON area containers", () => {
  const ring = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]];
  const polygon = { type: "Polygon", coordinates: [ring] };
  for (const value of [
    ring,
    polygon,
    { type: "MultiPolygon", coordinates: [[ring]] },
    { type: "Feature", properties: {}, geometry: polygon },
    { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: polygon }] },
  ]) {
    assert.equal(validateRegionJsonInput(JSON.stringify(value)).ok, true);
  }
});
