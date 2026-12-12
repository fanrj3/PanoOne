import test from "node:test";
import assert from "node:assert/strict";
import { collectionFailure, collectionProgress, COLLECTION_RETRY_DELAYS, COLLECTION_STALL_MILLIS } from "./collection-recovery.js";

test("连续五次恢复失败停止，并使用全部五个等待间隔", () => {
  const state = { consecutiveFailures: 0, lastProgressAtMillis: 1000 };
  let timestamp = 1000;
  for (const delay of COLLECTION_RETRY_DELAYS) {
    assert.equal(collectionFailure(state, timestamp), true);
    assert.equal(state.nextRetryAtMillis - timestamp, delay);
    timestamp = state.nextRetryAtMillis;
  }
  assert.equal(collectionFailure(state, timestamp), false);
  assert.equal(state.consecutiveFailures, 5);
  assert.equal(state.status, "failed");
  assert.equal(state.nextRetryAtMillis, null);
});

test("有效搜索点与分页重置连续失败次数和停滞时间", () => {
  const state = { consecutiveFailures: 4, recoveryAttempt: true, lastProgressAtMillis: 1000, nextRetryAtMillis: 2000 };
  collectionProgress(state, 3000);
  assert.equal(state.lastProgressAtMillis, 3000);
  assert.equal(state.consecutiveFailures, 0);
  assert.equal(collectionFailure(state, 3000), true);
  assert.equal(state.nextRetryAtMillis, 33_000);
});

test("限流等待受到十五分钟无进展期限限制", () => {
  const state = { consecutiveFailures: 0, lastProgressAtMillis: 1000 };
  assert.equal(collectionFailure(state, 1000, 120_000), true);
  assert.equal(state.nextRetryAtMillis, 121_000);
  assert.equal(collectionFailure(state, 1000, 2 * COLLECTION_STALL_MILLIS), true);
  assert.equal(state.nextRetryAtMillis, 1000 + COLLECTION_STALL_MILLIS);
  assert.equal(collectionFailure(state, 1000 + COLLECTION_STALL_MILLIS), false);
});
