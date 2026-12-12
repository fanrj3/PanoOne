import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import * as geo from "../src/geo.mjs";
import * as scheduling from "../src/scheduling.mjs";

const sdkRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const polygon = [
  { lat: -37.8136, lng: 145.0406 },
  { lat: -37.8136, lng: 145 },
  { lat: -37.84, lng: 145 },
  { lat: -37.84, lng: 145.0406 },
];

test("the SDK source imports only its own files and node: built-ins", () => {
  const offenders = [];
  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) { walk(path); continue; }
      if (!/\.m?js$/.test(entry.name)) continue;
      const source = readFileSync(path, "utf8");
      for (const [, specifier] of source.matchAll(/(?:^|\n)\s*(?:import|export)\b[^"'`;]*?from\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g)) {
        if (!specifier) continue;
        if (specifier.startsWith("node:")) continue;
        const target = specifier.startsWith(".") ? resolve(dirname(path), specifier) : null;
        if (!target || !target.startsWith(sdkRoot + sep)) offenders.push(`${relative(sdkRoot, path)} -> ${specifier}`);
      }
    }
  };
  walk(join(sdkRoot, "src"));
  assert.deepEqual(offenders, []);
});

test("the geo toolkit exposes region geometry, tiling and point helpers", () => {
  for (const name of ["parseRegionGeometry", "regionPolygons", "regionBounds", "regionLegacyBounds", "regionGeometriesEqual",
    "regionContainingPolygonIndex", "planDeterministicPolygonTiles", "AreaPolygonTilingError", "normalizeBounds",
    "coordinateExtents", "pointInPolygon", "buildAreaSamplePoints", "spatiallyInterleavePoints", "sampleSpatialResults",
    "spatialHash"]) {
    assert.ok(name in geo, `geo toolkit must export ${name}`);
  }
  const region = geo.parseRegionGeometry({ boundsCoordinates: polygon });
  assert.equal(region.type, "Polygon");
  assert.equal(geo.regionPolygons(region).length, 1);
  const plan = geo.planDeterministicPolygonTiles({ boundsCoordinates: polygon, targetTileSizeMeters: 1_500 });
  assert.equal(plan.planId, "tiles-dd9ba5e750df9be1");
  assert.equal(plan.tiles.length, 6);
  assert.equal(geo.pointInPolygon({ lat: -37.82, lng: 145.02 }, polygon), true);
  assert.equal(geo.pointInPolygon({ lat: -37.9, lng: 145.02 }, polygon), false);
  const points = geo.buildAreaSamplePoints(polygon, 500);
  assert.ok(points.length > 10 && points.every((point) => geo.pointInPolygon(point, polygon)));
  assert.deepEqual(geo.coordinateExtents(polygon), { minLat: -37.84, maxLat: -37.8136, minLng: 145, maxLng: 145.0406 });
});

test("the scheduling toolkit exposes the adaptive scheduler, its policy and failure feedback", () => {
  for (const name of ["createAreaProbeScheduler", "normalizeAreaProbeSchedulerMode", "normalizeAreaProbeConcurrency",
    "AREA_PROBE_SCHEDULER_VERSION", "createAdaptiveConcurrencyPolicy", "AREA_PROBE_FEEDBACK_OUTCOMES",
    "classifyAreaProbeFailure", "createAreaProbeHttpError", "parseRetryAfterMillis", "AREA_PROBE_FAILURE_CATEGORIES"]) {
    assert.ok(name in scheduling, `scheduling toolkit must export ${name}`);
  }
  assert.equal(scheduling.parseRetryAfterMillis("2", 0), 2_000);
  const scheduler = scheduling.createAreaProbeScheduler({ initialConcurrency: 4, maxConcurrency: 8 });
  assert.equal(typeof scheduler, "object");
});
