import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AREA_PROBE_FEEDBACK_OUTCOMES,
  AREA_PROBE_PRESSURE_LEVELS,
  createAdaptiveConcurrencyPolicy,
} from "./area-probe-scheduler-policy.js";

describe("adaptive area probe concurrency policy", () => {
  it("increases concurrency additively after a healthy window", () => {
    let timestamp = 1_000;
    const policy = createAdaptiveConcurrencyPolicy({
      minConcurrency: 2,
      maxConcurrency: 8,
      initialConcurrency: 2,
      increaseStep: 2,
      healthyWindowSize: 3,
      now: () => timestamp,
    });

    policy.record({ outcome: AREA_PROBE_FEEDBACK_OUTCOMES.SUCCESS });
    policy.record({ outcome: AREA_PROBE_FEEDBACK_OUTCOMES.EMPTY });
    assert.equal(policy.getSnapshot().targetConcurrency, 2);
    timestamp += 1;
    const increased = policy.record({ outcome: AREA_PROBE_FEEDBACK_OUTCOMES.SUCCESS });

    assert.equal(increased.targetConcurrency, 4);
    assert.equal(increased.increaseCount, 1);
    assert.equal(increased.recentFailureRate, 0);
  });

  it("reduces concurrency multiplicatively after sustained generic failures", () => {
    let timestamp = 2_000;
    const policy = createAdaptiveConcurrencyPolicy({
      minConcurrency: 2,
      maxConcurrency: 16,
      initialConcurrency: 16,
      failureWindowSize: 4,
      minimumFailureSamples: 4,
      failureRateThreshold: 0.5,
      decreaseFactor: 0.5,
      baseBackoffMs: 100,
      maxBackoffMs: 1_000,
      now: () => timestamp,
    });

    policy.record({ outcome: AREA_PROBE_FEEDBACK_OUTCOMES.SUCCESS });
    policy.record({ outcome: AREA_PROBE_FEEDBACK_OUTCOMES.FAILURE });
    policy.record({ outcome: AREA_PROBE_FEEDBACK_OUTCOMES.SUCCESS });
    const reduced = policy.record({ outcome: AREA_PROBE_FEEDBACK_OUTCOMES.FAILURE });

    assert.equal(reduced.targetConcurrency, 8);
    assert.equal(reduced.decreaseCount, 1);
    assert.equal(reduced.backoffCount, 1);
    assert.equal(reduced.backoffRemainingMillis, 100);
    timestamp += 100;
    assert.equal(policy.getBackoffDelayMillis(), 0);
  });

  it("honors explicit generic pressure and bounds exponential backoff", () => {
    let timestamp = 5_000;
    const policy = createAdaptiveConcurrencyPolicy({
      minConcurrency: 1,
      maxConcurrency: 8,
      initialConcurrency: 8,
      baseBackoffMs: 10,
      maxBackoffMs: 25,
      now: () => timestamp,
    });

    const first = policy.record({
      outcome: AREA_PROBE_FEEDBACK_OUTCOMES.FAILURE,
      pressure: AREA_PROBE_PRESSURE_LEVELS.THROTTLE,
      retryAfterMs: 20,
    });
    assert.equal(first.targetConcurrency, 4);
    assert.equal(first.lastBackoffMillis, 20);
    timestamp += 20;

    policy.record({ outcome: AREA_PROBE_FEEDBACK_OUTCOMES.FAILURE, pressure: AREA_PROBE_PRESSURE_LEVELS.THROTTLE });
    timestamp += 25;
    const bounded = policy.record({ outcome: AREA_PROBE_FEEDBACK_OUTCOMES.FAILURE, pressure: AREA_PROBE_PRESSURE_LEVELS.THROTTLE });
    assert.equal(bounded.targetConcurrency, 1);
    assert.equal(bounded.lastBackoffMillis, 25);
    assert.equal(bounded.pressureLevel, 3);
  });

  it("validates policy bounds and feedback", () => {
    assert.throws(
      () => createAdaptiveConcurrencyPolicy({ minConcurrency: 4, maxConcurrency: 2 }),
      /maxConcurrency/,
    );
    assert.throws(
      () => createAdaptiveConcurrencyPolicy({ minConcurrency: 1, maxConcurrency: 2, decreaseFactor: 0 }),
      /decreaseFactor/,
    );
    const policy = createAdaptiveConcurrencyPolicy({ minConcurrency: 1, maxConcurrency: 2 });
    assert.throws(() => policy.record({ outcome: "unknown" }), /Unsupported area probe outcome/);
  });
});
