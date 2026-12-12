import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  AREA_PROBE_SCHEDULER_MODE,
  AREA_PROBE_SCHEDULER_MODES,
  AREA_PROBE_SCHEDULER_STATES,
  AREA_PROBE_SCHEDULER_VERSION,
  createAreaProbeScheduler,
  normalizeAreaProbeConcurrency,
  normalizeAreaProbeSchedulerMode,
} from "./area-probe-scheduler.js";

describe("area probe scheduler", () => {
  it("dispatches each probe once while respecting the fixed-mode cap", async () => {
    const scheduler = createAreaProbeScheduler({ concurrency: 3, mode: AREA_PROBE_SCHEDULER_MODES.FIXED });
    const probes = Array.from({ length: 11 }, (_, index) => `probe-${index}`);
    const seen = [];
    let active = 0;
    let maxActive = 0;

    const summary = await scheduler.run({
      probes,
      async execute(probe, context) {
        active += 1;
        maxActive = Math.max(maxActive, active);
        seen.push({ probe, index: context.index, workerIndex: context.workerIndex });
        await new Promise((resolve) => setTimeout(resolve, 2));
        active -= 1;
      },
    });

    assert.equal(scheduler.version, AREA_PROBE_SCHEDULER_VERSION);
    assert.equal(scheduler.mode, AREA_PROBE_SCHEDULER_MODES.FIXED);
    assert.equal(scheduler.concurrency, 3);
    assert.equal(maxActive, 3);
    assert.equal(summary.peakConcurrency, 3);
    assert.equal(summary.finalConcurrency, 3);
    assert.equal(summary.policy, null);
    assert.equal(summary.plannedProbes, 11);
    assert.equal(summary.dispatchedProbes, 11);
    assert.equal(summary.completedProbes, 11);
    assert.equal(summary.skippedProbes, 0);
    assert.equal(summary.stopRequested, false);
    assert.deepEqual(seen.map((item) => item.index).sort((a, b) => a - b), probes.map((_, index) => index));
    assert.deepEqual(new Set(seen.map((item) => item.probe)), new Set(probes));
  });

  it("ramps adaptive concurrency within configured bounds", async () => {
    const states = [];
    const scheduler = createAreaProbeScheduler({
      concurrency: 4,
      initialConcurrency: 1,
      minConcurrency: 1,
      stateSampleIntervalMs: 0,
      policy: { healthyWindowSize: 2, increaseStep: 1 },
    });
    let active = 0;
    let maxActive = 0;
    const summary = await scheduler.run({
      probes: Array.from({ length: 16 }, (_, index) => index),
      onState(snapshot) {
        states.push(snapshot);
      },
      async execute() {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 2));
        active -= 1;
        return { outcome: "success" };
      },
    });

    assert.equal(scheduler.mode, AREA_PROBE_SCHEDULER_MODE);
    assert.equal(scheduler.initialConcurrency, 1);
    assert.equal(scheduler.maxConcurrency, 4);
    assert.equal(summary.finalConcurrency, 4);
    assert.equal(summary.peakTargetConcurrency, 4);
    assert.ok(maxActive >= 2);
    assert.ok(maxActive <= 4);
    assert.ok(summary.policy.increaseCount >= 3);
    assert.ok(states.some((snapshot) => snapshot.state === AREA_PROBE_SCHEDULER_STATES.WARMING_UP));
    assert.ok(states.some((snapshot) => snapshot.state === AREA_PROBE_SCHEDULER_STATES.STEADY));
    assert.equal(states.at(-1).state, AREA_PROBE_SCHEDULER_STATES.COMPLETED);
    assert.equal(states.at(-1).activeConcurrency, 0);
    assert.equal(states.at(-1).targetConcurrency, 4);
    assert.ok(states.every(Object.isFrozen));
  });

  it("reduces target concurrency and pauses new claims after generic pressure", async () => {
    const states = [];
    const scheduler = createAreaProbeScheduler({
      concurrency: 4,
      initialConcurrency: 2,
      minConcurrency: 1,
      stopPollIntervalMs: 2,
      stateSampleIntervalMs: 0,
      policy: {
        failureWindowSize: 2,
        minimumFailureSamples: 2,
        failureRateThreshold: 0.5,
        baseBackoffMs: 4,
        maxBackoffMs: 8,
      },
    });
    const startedAt = Date.now();
    const summary = await scheduler.run({
      probes: Array.from({ length: 6 }, (_, index) => index),
      onState(snapshot) {
        states.push(snapshot);
      },
      async execute(probe) {
        return probe < 2 ? { outcome: "failure" } : { outcome: "success" };
      },
    });

    assert.equal(summary.completedProbes, 6);
    assert.ok(summary.policy.decreaseCount >= 1);
    assert.ok(summary.policy.backoffCount >= 1);
    assert.ok(Date.now() - startedAt >= 3, "Generic pressure should pause subsequent claims briefly");
    const backingOff = states.find((snapshot) => snapshot.state === AREA_PROBE_SCHEDULER_STATES.BACKING_OFF);
    assert.ok(backingOff, "Pressure must be observable as a backing-off scheduler state");
    assert.ok(backingOff.recentFailureRate >= 0.5);
    assert.ok(backingOff.backoffRemainingMillis > 0);
  });

  it("polls for cancellation while adaptive dispatch is backing off", async () => {
    const scheduler = createAreaProbeScheduler({
      concurrency: 2,
      initialConcurrency: 1,
      minConcurrency: 1,
      stopPollIntervalMs: 2,
      stateSampleIntervalMs: 0,
      policy: { baseBackoffMs: 500, maxBackoffMs: 500 },
    });
    let stop = false;
    let started = 0;
    const states = [];
    setTimeout(() => {
      stop = true;
    }, 8);
    const startedAt = Date.now();
    const summary = await scheduler.run({
      probes: [1, 2, 3],
      shouldStop: () => stop,
      getStopReason: () => stop ? "cancelled" : null,
      onState(snapshot) {
        states.push(snapshot);
      },
      async execute() {
        started += 1;
        return { outcome: "failure", pressure: "throttle" };
      },
    });

    assert.equal(started, 1);
    assert.equal(summary.stopRequested, true);
    assert.equal(summary.stopReason, "cancelled");
    assert.equal(summary.skippedProbes, 2);
    assert.ok(Date.now() - startedAt < 250, "Cancellation should not wait for the full backoff window");
    assert.equal(states.at(-1).state, AREA_PROBE_SCHEDULER_STATES.CANCELLED);
  });

  it("stops claiming new probes while allowing already dispatched work to finish", async () => {
    const scheduler = createAreaProbeScheduler({ concurrency: 3, mode: AREA_PROBE_SCHEDULER_MODES.FIXED, stateSampleIntervalMs: 0 });
    let stop = false;
    let started = 0;
    const states = [];
    const summary = await scheduler.run({
      probes: Array.from({ length: 10 }, (_, index) => index),
      shouldStop: () => stop,
      getStopReason: () => stop ? "cancelled" : null,
      onState(snapshot) {
        states.push(snapshot);
      },
      async execute() {
        started += 1;
        if (started === 3) stop = true;
        await new Promise((resolve) => setTimeout(resolve, 2));
      },
    });

    assert.equal(started, 3);
    assert.equal(summary.dispatchedProbes, 3);
    assert.equal(summary.completedProbes, 3);
    assert.equal(summary.skippedProbes, 7);
    assert.equal(summary.stopRequested, true);
    assert.ok(states.some((snapshot) => snapshot.state === AREA_PROBE_SCHEDULER_STATES.DRAINING));
    assert.equal(states.at(-1).state, AREA_PROBE_SCHEDULER_STATES.CANCELLED);
  });

  it("can stop before dispatch and handles empty plans", async () => {
    const scheduler = createAreaProbeScheduler({ concurrency: 4 });
    let calls = 0;
    const stopped = await scheduler.run({
      probes: [1, 2, 3],
      shouldStop: () => true,
      execute: async () => {
        calls += 1;
      },
    });
    const empty = await scheduler.run({
      probes: [],
      execute: async () => {
        calls += 1;
      },
    });

    assert.equal(calls, 0);
    assert.equal(stopped.dispatchedProbes, 0);
    assert.equal(stopped.skippedProbes, 3);
    assert.equal(stopped.stopRequested, true);
    assert.equal(empty.plannedProbes, 0);
    assert.equal(empty.peakConcurrency, 0);
  });

  it("normalizes concurrency, mode, and scheduler bounds", () => {
    assert.equal(normalizeAreaProbeConcurrency(undefined, { fallback: 24, min: 4, max: 512 }), 24);
    assert.equal(normalizeAreaProbeConcurrency("8", { fallback: 24, min: 4, max: 512 }), 8);
    assert.equal(normalizeAreaProbeConcurrency(8.9, { fallback: 24, min: 4, max: 512 }), 8);
    assert.equal(normalizeAreaProbeConcurrency(0, { fallback: 24, min: 4, max: 512 }), 4);
    assert.equal(normalizeAreaProbeConcurrency(900, { fallback: 24, min: 4, max: 512 }), 512);
    assert.equal(normalizeAreaProbeConcurrency(Number.NaN, { fallback: 24, min: 4, max: 512 }), 24);
    assert.equal(normalizeAreaProbeSchedulerMode(undefined), AREA_PROBE_SCHEDULER_MODE);
    assert.equal(normalizeAreaProbeSchedulerMode("FIXED-CONCURRENCY"), AREA_PROBE_SCHEDULER_MODES.FIXED);
    assert.throws(() => normalizeAreaProbeConcurrency(8, { min: 10, max: 4 }), /max concurrency/);
    assert.throws(() => normalizeAreaProbeSchedulerMode("unbounded"), /Unsupported/);
  });

  it("propagates worker failures and validates its run contract", async () => {
    const scheduler = createAreaProbeScheduler({ concurrency: 2, mode: AREA_PROBE_SCHEDULER_MODES.FIXED });
    let started = 0;
    await assert.rejects(
      scheduler.run({
        probes: [1, 2, 3, 4],
        async execute(probe) {
          started += 1;
          if (probe === 1) throw new Error("probe failed");
          await new Promise((resolve) => setTimeout(resolve, 2));
        },
      }),
      /probe failed/,
    );
    assert.equal(started, 2, "A fatal worker failure must stop new probe claims while in-flight work settles");
    await assert.rejects(scheduler.run({ probes: null, execute: async () => {} }), /probes array/);
    await assert.rejects(scheduler.run({ probes: [], execute: null }), /execute function/);
    await assert.rejects(scheduler.run({ probes: [], execute: async () => {}, shouldStop: true }), /shouldStop/);
    await assert.rejects(scheduler.run({ probes: [], execute: async () => {}, getStopReason: true }), /getStopReason/);
    await assert.rejects(scheduler.run({ probes: [], execute: async () => {}, onState: true }), /onState/);
  });

  it("keeps the collector, Docker image, test command, and component documentation wired together", () => {
    const collectorSource = readFileSync(new URL("../plugins/panoone.gsv/collector/metadata.mjs", import.meta.url), "utf8");
    const dockerfile = readFileSync(new URL("./Dockerfile", import.meta.url), "utf8");
    const packageJson = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
    const docs = readFileSync(new URL("../docs/area/area-probe-scheduler.md", import.meta.url), "utf8");

    assert.match(collectorSource, /createAreaProbeScheduler/);
    assert.doesNotMatch(collectorSource, /function mapWithConcurrency/);
    assert.match(dockerfile, /area-probe-scheduler-policy\.js/);
    assert.equal(packageJson.scripts["test:scheduler"], "node --test area-probe-feedback.test.js area-probe-scheduler-policy.test.js area-probe-scheduler.test.js");
    for (const phrase of [
      "Component version: `p6.2-adaptive-v2`",
      "Default mode: `adaptive-concurrency`",
      "Fallback mode: `fixed-concurrency`",
      "npm --prefix service-runtime run test:scheduler",
      "The scheduler owns:",
      "The collector still owns:",
    ]) {
      assert.ok(docs.includes(phrase), `Scheduler docs must mention ${phrase}`);
    }
  });
});
