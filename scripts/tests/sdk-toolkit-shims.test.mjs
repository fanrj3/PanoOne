// The service runtime's old module paths re-export the SDK toolkits (M5 step 1), so kernel,
// desktop and test imports keep working and share one copy of each function and constructor.
import assert from "node:assert/strict";
import test from "node:test";
import * as geo from "../../sdk/node/src/geo.mjs";
import * as scheduling from "../../sdk/node/src/scheduling.mjs";
import * as jsts from "../../sdk/node/src/vendor/jsts.bundle.mjs";
import * as region from "../../service-runtime/region-geometry.js";
import * as tiler from "../../service-runtime/area-polygon-tiler.js";
import * as areaGeo from "../../service-runtime/area/geo.js";
import * as scheduler from "../../service-runtime/area-probe-scheduler.js";
import * as policy from "../../service-runtime/area-probe-scheduler-policy.js";
import * as feedback from "../../service-runtime/area-probe-feedback.js";
import * as kernelJsts from "../../service-runtime/geometry/jsts.bundle.mjs";

const same = (shim, toolkit, label) => {
  const names = Object.keys(shim);
  assert.ok(names.length > 0, `${label} must export something`);
  for (const name of names) {
    if (name in toolkit) assert.equal(shim[name], toolkit[name], `${label}.${name} must be the SDK export`);
  }
};

test("kernel geometry paths re-export the SDK geo toolkit", () => {
  same(region, geo, "region-geometry");
  same(tiler, geo, "area-polygon-tiler");
  assert.equal(Object.keys(kernelJsts).length, Object.keys(jsts).length);
  same(kernelJsts, jsts, "geometry/jsts.bundle");
  for (const name of ["normalizeBounds", "coordinateExtents", "pointInPolygon", "buildAreaSamplePoints",
    "spatiallyInterleavePoints", "sampleSpatialResults", "spatialHash"]) {
    assert.equal(areaGeo[name], geo[name], `area/geo.${name} must be the SDK export`);
  }
});

test("kernel scheduler paths re-export the SDK scheduling toolkit", () => {
  same(scheduler, scheduling, "area-probe-scheduler");
  same(policy, scheduling, "area-probe-scheduler-policy");
  same(feedback, scheduling, "area-probe-feedback");
  assert.equal(Object.keys(scheduler).length + Object.keys(policy).length + Object.keys(feedback).length,
    Object.keys(scheduling).length);
});
