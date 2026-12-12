import assert from "node:assert/strict";
import test from "node:test";

import { CHECKPOINT_METHODS, CheckpointRouter } from "./checkpoints.js";

const failure = (category, code) => (error) => {
  assert.equal(error.name, "PluginCallError");
  assert.deepEqual([error.data.category, error.data.code], [category, code]);
  return true;
};

test("kernel.checkpoint.* reaches the store bound to the plugin's task, without the task ID", async () => {
  const router = new CheckpointRouter();
  const methods = router.methods();
  assert.deepEqual(Object.keys(methods), CHECKPOINT_METHODS.map((name) => `kernel.checkpoint.${name}`));
  const calls = [];
  const values = new Map();
  const unbind = router.bind("panoone.gsv", "task-1", {
    get: ({ key }) => (calls.push(["get", key]), { value: values.get(key) ?? null }),
    put: ({ key, value }) => { calls.push(["put", key]); values.set(key, value); },
    list: async (params) => (calls.push(["list", params]), { entries: [{ n: 1 }], next: null }),
    append: async ({ entries }) => { calls.push(["append", entries.length]); },
  });
  const plugin = { pluginId: "panoone.gsv" };
  assert.equal(await methods["kernel.checkpoint.put"]({ taskId: "task-1", key: "cursor", value: 7 }, plugin), null);
  assert.deepEqual(await methods["kernel.checkpoint.get"]({ taskId: "task-1", key: "cursor" }, plugin), { value: 7 });
  assert.deepEqual(await methods["kernel.checkpoint.list"]({ taskId: "task-1", after: "120" }, plugin), { entries: [{ n: 1 }], next: null });
  assert.equal(await methods["kernel.checkpoint.append"]({ taskId: "task-1", entries: [{}, {}] }, plugin), null);
  assert.deepEqual(calls, [["put", "cursor"], ["get", "cursor"], ["list", { after: "120" }], ["append", 2]]);

  // Another plugin, another task, or the task after it ends: no checkpoint.
  await assert.rejects(methods["kernel.checkpoint.get"]({ taskId: "task-1", key: "cursor" }, { pluginId: "other.plugin" }),
    failure("unsupported", "checkpoint_unavailable"));
  await assert.rejects(methods["kernel.checkpoint.list"]({ taskId: "task-2" }, plugin), failure("unsupported", "checkpoint_unavailable"));
  await assert.rejects(methods["kernel.checkpoint.list"]({}, plugin), failure("unsupported", "checkpoint_unavailable"));
  unbind();
  await assert.rejects(methods["kernel.checkpoint.list"]({ taskId: "task-1" }, plugin), failure("unsupported", "checkpoint_unavailable"));
});

test("a checkpoint store offers only some methods, and malformed calls are refused", async () => {
  const router = new CheckpointRouter();
  const methods = router.methods();
  const plugin = { pluginId: "p.journal" };
  const unbind = router.bind("p.journal", "t", { list: () => ({ entries: [], next: null }), append: () => undefined });
  assert.throws(() => router.bind("p.journal", "t", {}), /already has a checkpoint/);
  await assert.rejects(methods["kernel.checkpoint.get"]({ taskId: "t", key: "k" }, plugin), failure("unsupported", "checkpoint_method_unavailable"));
  await assert.rejects(methods["kernel.checkpoint.append"]({ taskId: "t", entries: "x" }, plugin), failure("invalid_data", "invalid_checkpoint_entries"));
  assert.equal(await methods["kernel.checkpoint.append"]({ taskId: "t", entries: [] }, plugin), null);

  const keyed = router.bind("p.keyed", "t", { get: () => ({ value: 1 }), put: () => undefined });
  await assert.rejects(methods["kernel.checkpoint.get"]({ taskId: "t" }, { pluginId: "p.keyed" }), failure("invalid_data", "invalid_checkpoint_key"));
  await assert.rejects(methods["kernel.checkpoint.put"]({ taskId: "t", key: 3, value: 1 }, { pluginId: "p.keyed" }), failure("invalid_data", "invalid_checkpoint_key"));

  // A stale unbind leaves a newer binding of the same task alone.
  unbind();
  const rebound = router.bind("p.journal", "t", { list: () => ({ entries: [{ again: true }], next: null }) });
  unbind();
  assert.deepEqual(await methods["kernel.checkpoint.list"]({ taskId: "t" }, plugin), { entries: [{ again: true }], next: null });
  rebound();
  keyed();
});
