import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createDistributedSessionStore } from "./distributed-session-store.js";

test("controller persistence keeps Worker device records without session tokens", async () => {
  const root = await mkdtemp(join(tmpdir(), "panoon-worker-registry-"));
  const stateFile = join(root, "distributed-jobs.json");
  try {
    const workers = new Map([["node_stable", {
      nodeId: "node_stable",
      nodeToken: "secret-session-token",
      name: "Office Mac",
      state: "running",
      transportScope: "lan",
      lastHeartbeatMillis: 100,
      metrics: { success: 4 },
    }]]);
    createDistributedSessionStore(stateFile, new Map(), workers).persist(true);
    const restored = new Map();
    createDistributedSessionStore(stateFile, new Map(), restored);
    assert.equal(restored.get("node_stable").name, "Office Mac");
    assert.equal(restored.get("node_stable").state, "offline");
    assert.equal(restored.get("node_stable").nodeToken, "");
    assert.ok(restored.get("node_stable").leftAtMillis);
    assert.equal(JSON.stringify(restored.get("node_stable")).includes("secret-session-token"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("periodic checkpoints yield and cannot overwrite a newer forced checkpoint", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "panoon-worker-checkpoint-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const filename = join(root, "jobs.json");
  const job = { jobId: "fixture", state: "running",
    tasks: Array.from({ length: 300 }, (_, index) => ({ taskId: String(index), state: "queued" })) };
  const jobs = new Map([[job.jobId, job]]);
  const store = createDistributedSessionStore(filename, jobs);
  const periodic = store.persist();
  job.tasks[0].state = "completed";
  store.persist(true);
  await periodic;
  const saved = JSON.parse(await readFile(filename, "utf8"));
  assert.equal(saved.jobs[0].tasks[0].state, "completed");
  assert.equal(saved.jobs[0].tasks.length, 300);
  const periodicFilename = join(root, "periodic.json");
  await createDistributedSessionStore(periodicFilename, jobs).persist();
  assert.deepEqual(JSON.parse(await readFile(periodicFilename, "utf8")), saved);
});
