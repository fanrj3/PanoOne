import { PointLocator, Coordinate, Location, GeoJSONReader } from "./geometry/jsts.bundle.mjs";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findAreaBaselineSpec } from "../scripts/benchmarks/area-baseline-areas.mjs";
import { createAreaRegion } from "../plugins/panoone.gsv/collector/region.mjs";
import { prepareAreaProbePlan } from "../plugins/panoone.gsv/collector/probe-plan.mjs";

const area = findAreaBaselineSpec("melbourne-small");
const bounds = area.boundsCoordinates.flatMap((start, index, corners) => {
  const end = corners[(index + 1) % corners.length];
  return Array.from({ length: 1_000 }, (_, step) => ({
    lat: start.lat + (end.lat - start.lat) * step / 1_000,
    lng: start.lng + (end.lng - start.lng) * step / 1_000,
  }));
});
const ring = bounds.map(({ lng, lat }) => [lng, lat]);
const geometry = new GeoJSONReader().read({ type: "Polygon", coordinates: [[...ring, ring[0]]] });

describe("多边形化简与边界索引", () => {
  it("化简具有 4000 个顶点的范围并保持原始输入及原始边界判断", async (context) => {
    const original = structuredClone(bounds);
    const region = createAreaRegion(bounds);
    assert.deepEqual(bounds, original);
    assert.equal(region.summary.originalVertexCount, 4_001);
    assert.ok(region.summary.workingVertexCount < 100);
    assert.ok(region.summary.toleranceMeters >= 1 && region.summary.toleranceMeters <= 50);
    assert.ok(Math.abs(region.summary.workingAreaSquareMeters / region.summary.originalAreaSquareMeters - 1) < 0.001);
    assert.ok(bounds.every(region.originalContains));
    const plan = await prepareAreaProbePlan({
      bounds,
      crawlingDistanceMeters: area.crawlingDistanceMeters,
      usesOfficialMetadata: true,
    });
    assert.equal(plan.cancelled, false);
    assert.deepEqual(plan.regionSummary, region.summary);
    assert.ok(plan.points.length > 0);
    assert.ok(plan.points.every(region.workingContains));
    assert.deepEqual(bounds, original);
    context.diagnostic(JSON.stringify(region.summary));
  });

  it("边界索引与 JSTS 普通查询在内部、边界和外部给出相同结果", () => {
    const region = createAreaRegion(bounds, { simplify: false });
    const locator = new PointLocator();
    const extent = geometry.getEnvelopeInternal();
    const width = extent.getWidth();
    const height = extent.getHeight();
    const queries = [...bounds];
    for (let row = -2; row <= 42; row += 1) {
      for (let column = -2; column <= 42; column += 1) {
        queries.push({
          lat: extent.getMinY() + height * row / 40,
          lng: extent.getMinX() + width * column / 40,
        });
      }
    }
    let inside = 0;
    let outside = 0;
    for (const point of queries) {
      const expected = locator.locate(new Coordinate(point.lng, point.lat), geometry) !== Location.EXTERIOR;
      assert.equal(region.originalContains(point), expected);
      assert.equal(region.workingContains(point), expected);
      if (expected) inside += 1;
      else outside += 1;
    }
    assert.ok(inside > 0 && outside > 0);
    assert.equal(region.summary.toleranceMeters, 0);
    assert.equal(region.summary.workingVertexCount, region.summary.originalVertexCount);
  });

  it("小范围保持原有顶点", () => {
    const origin = area.boundsCoordinates[0];
    const small = [
      origin,
      { lat: origin.lat, lng: origin.lng + 0.0001 },
      { lat: origin.lat + 0.0001, lng: origin.lng + 0.0001 },
      { lat: origin.lat + 0.0001, lng: origin.lng },
    ];
    const region = createAreaRegion(small);
    assert.equal(region.summary.toleranceMeters, 0);
    assert.equal(region.summary.workingVertexCount, 5);
    assert.equal(region.summary.workingAreaSquareMeters, region.summary.originalAreaSquareMeters);
  });

  it("无效多边形和无效查询坐标立即报错", () => {
    const corners = area.boundsCoordinates;
    assert.throws(() => createAreaRegion([corners[0], corners[2], corners[1], corners[3]]), /无效/);
    assert.throws(() => createAreaRegion([{ lat: 91, lng: 0 }, corners[0], corners[1]]), /无效/);
    const region = createAreaRegion(corners);
    assert.throws(() => region.originalContains({ lat: Number.NaN, lng: 0 }), /有效/);
  });
});
