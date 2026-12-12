import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { findAreaBaselineSpec } from "../scripts/benchmarks/area-baseline-areas.mjs";
import { prepareAreaProbePlan } from "../plugins/panoone.gsv/collector/probe-plan.mjs";
import { collectAreaMetadata } from "./area/gsv-collector.js";

const area = findAreaBaselineSpec("new-york-medium");
const previousArea = findAreaBaselineSpec("melbourne-small");
let seedPoints;
let completedProbeKeys;

function probeKey(point) {
  return [
    point.lat.toFixed(7),
    point.lng.toFixed(7),
    point.searchProfile ?? "",
    point.searchRadiusMeters ?? "",
  ].join(":");
}

function collectionRequest() {
  return {
    strategy: "dense-rpc-grid",
    boundsCoordinates: area.boundsCoordinates,
    crawlingDistanceMeters: area.crawlingDistanceMeters,
    seedPoints,
  };
}

before(async () => {
  const plan = await prepareAreaProbePlan({
    bounds: area.boundsCoordinates,
    crawlingDistanceMeters: area.crawlingDistanceMeters,
  });
  seedPoints = plan.points.slice(0, 20_000);
  assert.equal(seedPoints.length, 20_000);
  completedProbeKeys = new Set(seedPoints.map(probeKey));
  completedProbeKeys.add(probeKey(previousArea.boundsCoordinates[0]));
  assert.equal(completedProbeKeys.size, seedPoints.length + 1);
});

describe("元信息采集规划与 checkpoint 恢复", () => {
  it("规划接入后保留 beta2 的默认策略和显式策略", async () => {
    const cases = [
      { policy: {}, executionStrategy: "streetviewdownload-geophoto", searchMode: "geophoto", legacyCompatibility: true },
      { policy: { strategy: "dense-rpc-grid" }, executionStrategy: "dense-rpc-probe", searchMode: "rpc", legacyCompatibility: false },
      { policy: { strategy: "hybrid" }, executionStrategy: "recommended-hybrid-geophoto", searchMode: "geophoto", legacyCompatibility: false },
      { policy: { strategy: "official-metadata" }, executionStrategy: "metadata-grid", searchMode: "metadata", legacyCompatibility: false },
      { policy: { options: { searchMode: "rpc", legacyCompatibility: false } }, executionStrategy: "dense-rpc-probe", searchMode: "rpc", legacyCompatibility: false },
    ];
    for (const expected of cases) {
      let cancelled = false;
      let planned = false;
      const result = await collectAreaMetadata({
        boundsCoordinates: previousArea.boundsCoordinates,
        crawlingDistanceMeters: previousArea.crawlingDistanceMeters,
        ...expected.policy,
      }, {
        shouldCancel: () => cancelled,
        onPlan: () => { planned = true; cancelled = true; },
      });
      assert.equal(planned, true);
      assert.equal(result.terminationReason, "cancelled");
      assert.equal(result.coverage.executionStrategy, expected.executionStrategy);
      assert.equal(result.coverage.searchMode, expected.searchMode);
      assert.equal(result.input.options.legacyCompatibility, expected.legacyCompatibility);
      assert.deepEqual(result.input.boundsCoordinates, previousArea.boundsCoordinates);
      assert.ok(result.coverage.rangePreparation.originalVertexCount >= 4);
      assert.equal(result.coverage.probeDensity.probeCount, result.coverage.checkedLocations);
      assert.ok(result.coverage.probeDensity.estimatedCoverageTiles > 0);
      assert.equal(result.checkedLocations, 0);
    }
  });

  it("只计入当前计划匹配的完成坐标并跳过全部已完成请求", async () => {
    let planSnapshot;
    const schedulerSnapshots = [];
    const result = await collectAreaMetadata(collectionRequest(), {
      completedProbeKeys,
      onPlan: (plan) => {
        assert.equal(plan.progress.checkedLocations, seedPoints.length);
        assert.equal(plan.progress.totalLocations, seedPoints.length);
        planSnapshot = plan;
      },
      onSchedulerState: (snapshot) => schedulerSnapshots.push(snapshot),
    });
    assert.ok(planSnapshot);
    assert.equal(result.checkedLocations, seedPoints.length);
    assert.equal(result.coverage.checkedLocations, seedPoints.length);
    assert.equal(result.terminationReason, null);
    assert.equal(result.errorCount, 0);
    assert.deepEqual(result.successResults, []);
    assert.deepEqual(result.input.boundsCoordinates, area.boundsCoordinates);
    assert.ok(schedulerSnapshots.length > 0);
    assert.ok(schedulerSnapshots.every((snapshot) => snapshot.plannedProbes === 0
      && snapshot.dispatchedProbes === 0 && snapshot.activeConcurrency === 0));
    assert.equal(schedulerSnapshots.at(-1).state, "completed");
  });

  it("在 Worker 规划取消时保留 checkpoint 完成数量", async () => {
    let cancelled = false;
    let cancellationStage;
    let receivedPlan = false;
    const result = await collectAreaMetadata(collectionRequest(), {
      completedProbeKeys,
      shouldCancel: () => cancelled,
      onPlanningProgress: (progress) => {
        if (progress.stage === "sampling") {
          cancellationStage = progress.stage;
          cancelled = true;
        }
      },
      onPlan: () => { receivedPlan = true; },
    });
    assert.equal(cancellationStage, "sampling");
    assert.equal(receivedPlan, false);
    assert.equal(result.terminationReason, "cancelled");
    assert.equal(result.checkedLocations, completedProbeKeys.size);
    assert.equal(result.coverage.checkedLocations, completedProbeKeys.size);
    assert.equal(result.errorCount, 0);
    assert.deepEqual(result.successResults, []);
  });

  it("在分批匹配 checkpoint 期间取消时保留完成数量", async () => {
    let cancelled = false;
    let comparedPoints = 0;
    let receivedPlan = false;
    const result = await collectAreaMetadata(collectionRequest(), {
      completedProbeKeys,
      shouldCancel: () => cancelled,
      onPlanningProgress: (progress) => {
        if (progress.stage === "resuming") {
          comparedPoints = progress.processedCandidates;
          cancelled = true;
        }
      },
      onPlan: () => { receivedPlan = true; },
    });
    assert.equal(comparedPoints, 16_384);
    assert.equal(receivedPlan, false);
    assert.equal(result.terminationReason, "cancelled");
    assert.equal(result.checkedLocations, completedProbeKeys.size);
    assert.equal(result.coverage.checkedLocations, completedProbeKeys.size);
    assert.equal(result.errorCount, 0);
    assert.deepEqual(result.successResults, []);
  });
});
