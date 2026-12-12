import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { setImmediate as yieldExecution } from "node:timers/promises";
import { findAreaBaselineSpec } from "../scripts/benchmarks/area-baseline-areas.mjs";
import {
  createAreaCoverageQaAccumulator,
  prepareAreaCoverageQaAccumulator,
} from "../plugins/panoone.gsv/collector/coverage-qa.mjs";
import { prepareAreaProbePlan } from "../plugins/panoone.gsv/collector/probe-plan.mjs";
import { createAreaRegion } from "../plugins/panoone.gsv/collector/region.mjs";

const area = findAreaBaselineSpec("melbourne-small");
let densePlan;
let officialPlan;

function coverageOptions(plan) {
  return {
    boundsCoordinates: area.boundsCoordinates,
    probes: plan.points,
    probeSpacingMeters: plan.probeSpacingMeters,
  };
}

describe("区域覆盖统计的异步初始化", () => {
  before(async () => {
    densePlan = await prepareAreaProbePlan({
      bounds: area.boundsCoordinates,
      crawlingDistanceMeters: 100,
    });
    officialPlan = await prepareAreaProbePlan({
      bounds: area.boundsCoordinates,
      crawlingDistanceMeters: area.crawlingDistanceMeters,
      usesOfficialMetadata: true,
    });
    assert.equal(densePlan.cancelled, false);
    assert.equal(officialPlan.cancelled, false);
    assert.ok(densePlan.points.length > 12_000);
    assert.ok(officialPlan.points.length > 0 && officialPlan.points.length < 4_096);
    const region = createAreaRegion(area.boundsCoordinates);
    assert.ok(densePlan.points.every(region.workingContains));
    assert.ok(officialPlan.points.every(region.workingContains));
  });

  it("真实规划点的异步初始化结果与同步结果一致", async () => {
    for (const plan of [densePlan, officialPlan]) {
      const options = coverageOptions(plan);
      const synchronous = createAreaCoverageQaAccumulator(options);
      const asynchronous = await prepareAreaCoverageQaAccumulator(options);
      assert.ok(asynchronous);
      const snapshot = asynchronous.snapshot();
      assert.deepEqual(snapshot, synchronous.snapshot());
      assert.equal(snapshot.probeSummary.plannedProbes, plan.points.length);
      assert.equal(snapshot.probeSummary.unprocessedProbes, plan.points.length);
      assert.equal(snapshot.probeSummary.checkedProbes, 0);
      assert.equal(snapshot.cells.reduce((total, cell) => total + cell.plannedProbes, 0), plan.points.length);
      assert.ok(snapshot.cellGrid.populatedCells > 1);
      assert.ok(snapshot.cellGrid.populatedCells <= snapshot.cellGrid.maxCells);
    }
  });

  it("分批初始化期间允许实际事件循环继续执行", async () => {
    let finished = false;
    let eventLoopTurns = 0;
    const progress = [];
    const activity = (async () => {
      while (!finished) {
        await yieldExecution();
        if (!finished) eventLoopTurns += 1;
      }
    })();
    let accumulator;
    try {
      accumulator = await prepareAreaCoverageQaAccumulator(coverageOptions(densePlan), {
        onProgress: (event) => progress.push({ ...event, eventLoopTurns }),
      });
    } finally {
      finished = true;
      await activity;
    }
    assert.ok(accumulator);
    assert.ok(progress.length >= 2);
    assert.ok(eventLoopTurns >= progress.length);
    for (let index = 0; index < progress.length; index += 1) {
      const event = progress[index];
      assert.equal(event.stage, "coverage");
      assert.equal(event.totalPoints, densePlan.points.length);
      assert.ok(event.processedCandidates > 0 && event.processedCandidates <= event.totalPoints);
      if (index > 0) {
        assert.ok(event.processedCandidates > progress[index - 1].processedCandidates);
        assert.ok(event.eventLoopTurns > progress[index - 1].eventLoopTurns);
      }
    }
    assert.equal(accumulator.snapshot().probeSummary.plannedProbes, densePlan.points.length);
  });

  it("通过实际事件循环接收取消后返回 null 并终止初始化", async () => {
    let cancelled = false;
    const progress = [];
    const accumulator = await prepareAreaCoverageQaAccumulator(coverageOptions(densePlan), {
      shouldCancel: () => cancelled,
      onProgress: (event) => {
        progress.push(event);
        setImmediate(() => { cancelled = true; });
      },
    });
    assert.equal(cancelled, true);
    assert.equal(accumulator, null);
    assert.equal(progress.length, 1);
    assert.ok(progress[0].processedCandidates < densePlan.points.length);
    await yieldExecution();
    assert.equal(progress.length, 1);
  });

  it("较少规划点在调用前已经取消时直接返回 null", async () => {
    const progress = [];
    const accumulator = await prepareAreaCoverageQaAccumulator(coverageOptions(officialPlan), {
      shouldCancel: () => true,
      onProgress: (event) => progress.push(event),
    });
    assert.equal(accumulator, null);
    assert.deepEqual(progress, []);
  });
});
