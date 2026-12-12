import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AREA_PROBE_FAILURE_CATEGORIES,
  classifyAreaProbeFailure,
  createAreaProbeHttpError,
  parseRetryAfterMillis,
} from "./area-probe-feedback.js";
import { createAreaProbeScheduler } from "./area-probe-scheduler.js";

describe("area probe protocol feedback", () => {
  it("backs off on repeated mocked timeouts and recovers after healthy probes", async () => {
    const summary = await runTransientRecoveryScenario(() => {
      const error = new Error("The operation was aborted due to timeout");
      error.name = "TimeoutError";
      return error;
    });

    assert.equal(summary.policy.totalFailures, 4);
    assert.ok(summary.policy.decreaseCount >= 2);
    assert.ok(summary.policy.backoffCount >= 2);
    assert.equal(summary.finalConcurrency, 4);
    assert.ok(summary.policy.increaseCount >= 3);
    assert.equal(classifyAreaProbeFailure(Object.assign(new Error("request timed out"), { code: "ETIMEDOUT" })).category, AREA_PROBE_FAILURE_CATEGORIES.TIMEOUT);
  });

  it("backs off on repeated mocked 5xx responses and recovers after healthy probes", async () => {
    const summary = await runTransientRecoveryScenario(() => createAreaProbeHttpError(
      "Google Street View RPC",
      mockResponse(503),
    ));

    assert.equal(summary.policy.totalFailures, 4);
    assert.ok(summary.policy.decreaseCount >= 2);
    assert.ok(summary.policy.backoffCount >= 2);
    assert.equal(summary.finalConcurrency, 4);
    assert.ok(summary.policy.increaseCount >= 3);
    assert.equal(classifyAreaProbeFailure(createAreaProbeHttpError("metadata", mockResponse(502))).category, AREA_PROBE_FAILURE_CATEGORIES.SERVER_ERROR);
  });

  it("applies immediate mocked 429 pressure and honors Retry-After", async () => {
    const response = mockResponse(429, "0.025");
    const error = createAreaProbeHttpError("Google Street View GeoPhoto", response);
    const feedback = classifyAreaProbeFailure(error);
    assert.deepEqual(feedback, {
      outcome: "failure",
      pressure: "throttle",
      category: AREA_PROBE_FAILURE_CATEGORIES.RATE_LIMIT,
      retryAfterMs: 25,
    });

    const scheduler = createAreaProbeScheduler({
      concurrency: 2,
      initialConcurrency: 2,
      minConcurrency: 1,
      stopPollIntervalMs: 1,
      policy: {
        healthyWindowSize: 2,
        increaseStep: 1,
        baseBackoffMs: 2,
        maxBackoffMs: 50,
      },
    });
    const summary = await scheduler.run({
      probes: Array.from({ length: 8 }, (_, index) => index),
      async execute(probe) {
        return probe === 0 ? feedback : { outcome: "success", pressure: "normal" };
      },
    });

    assert.equal(summary.policy.totalFailures, 1);
    assert.equal(summary.policy.decreaseCount, 1);
    assert.equal(summary.policy.backoffCount, 1);
    assert.equal(summary.policy.lastBackoffMillis, 25);
    assert.equal(summary.finalConcurrency, 2);
    assert.ok(summary.policy.increaseCount >= 1);
  });

  it("classifies quota and transport failures and parses both Retry-After forms", () => {
    const quota = classifyAreaProbeFailure(new Error("Google metadata API status OVER_QUERY_LIMIT"));
    assert.equal(quota.category, AREA_PROBE_FAILURE_CATEGORIES.QUOTA);
    assert.equal(quota.pressure, "throttle");

    const transportError = Object.assign(new Error("fetch failed"), { code: "ECONNRESET" });
    const transport = classifyAreaProbeFailure(transportError);
    assert.equal(transport.category, AREA_PROBE_FAILURE_CATEGORIES.TRANSPORT);
    assert.equal(transport.pressure, "transient");

    assert.equal(parseRetryAfterMillis("1.5", 0), 1_500);
    const now = Date.UTC(2026, 0, 1, 0, 0, 0);
    assert.equal(parseRetryAfterMillis(new Date(now + 5_000).toUTCString(), now), 5_000);
    assert.equal(parseRetryAfterMillis("not-a-delay", now), undefined);
  });
});

async function runTransientRecoveryScenario(createError) {
  const scheduler = createAreaProbeScheduler({
    concurrency: 4,
    initialConcurrency: 4,
    minConcurrency: 1,
    stopPollIntervalMs: 1,
    policy: {
      healthyWindowSize: 2,
      increaseStep: 1,
      failureWindowSize: 2,
      minimumFailureSamples: 2,
      failureRateThreshold: 0.5,
      baseBackoffMs: 2,
      maxBackoffMs: 4,
    },
  });
  return scheduler.run({
    probes: Array.from({ length: 16 }, (_, index) => index),
    async execute(probe) {
      return probe < 4
        ? classifyAreaProbeFailure(createError())
        : { outcome: "success", pressure: "normal" };
    },
  });
}

function mockResponse(status, retryAfter = null) {
  return {
    ok: false,
    status,
    headers: {
      get(name) {
        return name.toLowerCase() === "retry-after" ? retryAfter : null;
      },
    },
  };
}
