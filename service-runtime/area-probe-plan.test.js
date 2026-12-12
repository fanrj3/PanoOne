import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { findAreaBaselineSpec } from "../scripts/benchmarks/area-baseline-areas.mjs";
import { prepareAreaProbePlan } from "../plugins/panoone.gsv/collector/probe-plan.mjs";

const smallArea = findAreaBaselineSpec("melbourne-small");
const mediumArea = findAreaBaselineSpec("new-york-medium");

function requestFor(area, options = {}) {
  return {
    bounds: area.boundsCoordinates,
    crawlingDistanceMeters: area.crawlingDistanceMeters,
    ...options,
  };
}

function coordinateKey(point) {
  return `${point.lat.toFixed(7)},${point.lng.toFixed(7)}`;
}

describe("区域搜索点 Worker 规划", () => {
  it("保留原始范围、网格起点、间距和重复规划顺序", async () => {
    const originalBounds = structuredClone(smallArea.boundsCoordinates);
    const request = requestFor(smallArea);
    const plan = await prepareAreaProbePlan(request);
    const repeated = await prepareAreaProbePlan(request);
    assert.equal(plan.cancelled, false);
    assert.equal(plan.seedPointCount, 0);
    assert.ok(plan.points.length > 1_000);
    assert.equal(plan.regionSummary.originalVertexCount, 5);
    assert.deepEqual(plan.points, repeated.points);
    assert.deepEqual(smallArea.boundsCoordinates, originalBounds);

    const minLat = Math.min(...originalBounds.map((point) => point.lat));
    const maxLat = Math.max(...originalBounds.map((point) => point.lat));
    const minLng = Math.min(...originalBounds.map((point) => point.lng));
    const maxLng = Math.max(...originalBounds.map((point) => point.lng));
    assert.equal(plan.probeSpacingMeters, smallArea.crawlingDistanceMeters / 13);
    const latitudeStep = plan.probeSpacingMeters / 111_320;
    const longitudeStep = plan.probeSpacingMeters / (111_320 * Math.cos(((minLat + maxLat) / 2) * Math.PI / 180));
    const keys = new Set();
    for (const point of plan.points) {
      assert.ok(point.lat >= minLat && point.lat <= maxLat);
      assert.ok(point.lng >= minLng && point.lng <= maxLng);
      const row = (point.lat - minLat) / latitudeStep;
      const column = (point.lng - minLng) / longitudeStep;
      assert.ok(Math.abs(row - Math.round(row)) * latitudeStep < 0.000000051);
      assert.ok(Math.abs(column - Math.round(column)) * longitudeStep < 0.000000051);
      assert.equal(point.searchProfile, undefined);
      assert.equal(point.searchRadiusMeters, undefined);
      keys.add(coordinateKey(point));
    }
    assert.equal(keys.size, plan.points.length);
    assert.ok(keys.has(coordinateKey({ lat: minLat, lng: minLng })));
  });

  it("保留 official、legacy 和 hybrid 的搜索参数及坐标去重", async () => {
    const dense = await prepareAreaProbePlan(requestFor(smallArea));
    const official = await prepareAreaProbePlan(requestFor(smallArea, { usesOfficialMetadata: true }));
    const legacy = await prepareAreaProbePlan(requestFor(smallArea, { usesStreetViewDownloadCompatibility: true }));
    const hybrid = await prepareAreaProbePlan(requestFor(smallArea, { usesRecommendedHybrid: true }));
    assert.equal(official.probeSpacingMeters, smallArea.crawlingDistanceMeters);
    assert.ok(official.points.length > 0 && official.points.length < dense.points.length);
    assert.ok(official.points.every((point) => point.searchProfile === undefined));
    assert.equal(legacy.probeSpacingMeters, smallArea.crawlingDistanceMeters);
    assert.ok(legacy.points.length > 0);
    assert.ok(legacy.points.every((point) => point.searchProfile === "legacy-wide-geophoto"
      && point.searchRadiusMeters === smallArea.crawlingDistanceMeters * 4));
    const denseKeys = new Set(dense.points.map(coordinateKey));
    const hybridDense = hybrid.points.filter((point) => point.searchProfile === "dense-geophoto");
    assert.deepEqual(new Set(hybridDense.map(coordinateKey)), denseKeys);
    const supplemental = hybrid.points.filter((point) => point.searchProfile === "legacy-wide-geophoto");
    assert.ok(supplemental.length > 0);
    assert.ok(supplemental.every((point) => !denseKeys.has(coordinateKey(point))));
    assert.equal(new Set(hybrid.points.map(coordinateKey)).size, hybrid.points.length);
  });

  it("保留 seed 输入顺序并过滤重复坐标与范围之外的坐标", async () => {
    const center = { lat: -37.8268, lng: 145.0203 };
    const boundary = smallArea.boundsCoordinates[0];
    const plan = await prepareAreaProbePlan(requestFor(smallArea, {
      seedPoints: [center, { lat: center.lat + 0.00000001, lng: center.lng }, { lat: 0, lng: 0 }, boundary],
    }));
    assert.equal(plan.seedPointCount, 2);
    assert.deepEqual(plan.points, [center, boundary]);
  });

  it("过滤经度 180 和纬度 90 边界之外的网格候选点", async () => {
    const areas = [
      { minLat: 0, maxLat: 0.001, minLng: 179.99, maxLng: 180 },
      { minLat: 89.99, maxLat: 90, minLng: 10, maxLng: 10.001 },
    ];
    for (const extent of areas) {
      const bounds = [
        { lat: extent.minLat, lng: extent.minLng },
        { lat: extent.minLat, lng: extent.maxLng },
        { lat: extent.maxLat, lng: extent.maxLng },
        { lat: extent.maxLat, lng: extent.minLng },
      ];
      const plan = await prepareAreaProbePlan({ bounds, crawlingDistanceMeters: 100 });
      assert.equal(plan.cancelled, false);
      assert.ok(plan.points.length > 0);
      for (const point of plan.points) {
        assert.ok(point.lat >= extent.minLat && point.lat <= extent.maxLat);
        assert.ok(point.lng >= extent.minLng && point.lng <= extent.maxLng);
      }
    }
  });

  it("在真实 Worker 规划期间响应取消并允许主线程计时器继续运行", async () => {
    let cancelled = false;
    let samplingStarted = false;
    let timerTicks = 0;
    const timer = setInterval(() => {
      if (samplingStarted) timerTicks += 1;
    }, 5);
    try {
      const plan = await prepareAreaProbePlan(requestFor(mediumArea, { crawlingDistanceMeters: 100 }), {
        shouldCancel: () => cancelled,
        onProgress: (progress) => {
          if (progress.stage === "sampling") samplingStarted = true;
          if (progress.stage === "ordering") cancelled = true;
        },
      });
      assert.equal(plan.cancelled, true);
      assert.deepEqual(plan.points, []);
      assert.ok(timerTicks > 0);
    } finally {
      clearInterval(timer);
    }
  });

  it("在主线程分批还原坐标期间响应取消", async () => {
    let cancelled = false;
    let materializedCount = 0;
    let totalPoints = 0;
    const plan = await prepareAreaProbePlan(requestFor(mediumArea, { crawlingDistanceMeters: 100 }), {
      shouldCancel: () => cancelled,
      onProgress: (progress) => {
        if (progress.stage === "materializing") {
          materializedCount = progress.processedCandidates;
          totalPoints = progress.totalPoints;
          cancelled = true;
        }
      },
    });
    assert.equal(plan.cancelled, true);
    assert.deepEqual(plan.points, []);
    assert.equal(materializedCount, 16_384);
    assert.ok(totalPoints > materializedCount);
  });

  it("传播 Worker 规划错误", async () => {
    await assert.rejects(prepareAreaProbePlan({ bounds: [], crawlingDistanceMeters: 100 }), {
      code: "AREA_PLANNING_FAILED",
    });
  });

  it("完整生成超过 250000 个 official 探测点和超过 25000 个 legacy 探测点", async () => {
    const official = await prepareAreaProbePlan(requestFor(mediumArea, {
      crawlingDistanceMeters: 10,
      usesOfficialMetadata: true,
    }));
    const legacy = await prepareAreaProbePlan(requestFor(mediumArea, {
      crawlingDistanceMeters: 10,
      usesStreetViewDownloadCompatibility: true,
    }));
    for (const plan of [official, legacy]) {
      assert.equal(plan.cancelled, false);
      assert.ok(plan.points.length > 250_000);
      assert.equal(plan.probeDensity.probeCount, plan.points.length);
      assert.equal(plan.probeDensity.excessive, true);
      assert.ok(plan.points.some((point) => point.lat > 40.774 && point.lng > -73.886));
    }
  });

  it("仅在超过区域预计瓦片数量四倍时提示并保留全部 seed 坐标", async () => {
    const bounds = [{ lat: 0, lng: 0 }, { lat: 0, lng: 0.001 }, { lat: 0.001, lng: 0.001 }, { lat: 0.001, lng: 0 }];
    const seedPoints = Array.from({ length: 5 }, (_, index) => ({ lat: 0.0001, lng: 0.0001 * (index + 1) }));
    for (const count of [4, 5]) {
      const plan = await prepareAreaProbePlan({ bounds, crawlingDistanceMeters: 100, seedPoints: seedPoints.slice(0, count) });
      assert.equal(plan.probeDensity.estimatedCoverageTiles, 1);
      assert.equal(plan.probeDensity.warningMultiple, 4);
      assert.equal(plan.probeDensity.excessive, count > 4);
      assert.deepEqual(plan.points.map(coordinateKey), seedPoints.slice(0, count).map(coordinateKey));
    }
    const manySeeds = Array.from({ length: 250_010 }, (_, index) => ({
      lat: 0.0001 + Math.floor(index / 1000) * 0.000001,
      lng: 0.0000001 + (index % 1000) * 0.0000009,
    }));
    const plan = await prepareAreaProbePlan({ bounds, crawlingDistanceMeters: 100, seedPoints: manySeeds });
    assert.equal(plan.seedPointCount, manySeeds.length);
    assert.equal(plan.points.length, manySeeds.length);
    assert.equal(coordinateKey(plan.points.at(-1)), coordinateKey(manySeeds.at(-1)));
  });
});
