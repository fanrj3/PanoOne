import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { initializeDirectories, lockDirectory, maintainLogs } from "./storage.js";
import { reserveEvents } from "./capacity.js";
import { createRuntimeLogger } from "./logger.js";

const rootFor = (name) => resolve(fileURLToPath(new URL("../../", import.meta.url)),
  ".integration/runtime-logging/node", `${name}-${randomUUID()}`);

test("capacity contention defers allocation and maintenance, then retries after release", async () => {
  const root = rootFor("capacity-contention");
  initializeDirectories(root);
  const directory = join(root, "runs", randomUUID(), "processes", randomUUID());
  await mkdir(directory, { recursive: true });
  const release = await lockDirectory(join(root, "capacity.guard"));
  try {
    const started = performance.now();
    assert.equal(await reserveEvents(root, directory, 512), 0);
    assert.equal(await maintainLogs(root), false);
    assert(performance.now() - started < 2000, "Capacity contention must not consume the five-second writer watchdog");
    const omission = JSON.parse(await readFile(join(root, "capacity-omission.json"), "utf8"));
    assert.equal(omission.cause, "capacityContention");
    assert.equal(omission.unknownEventCount, true);
    await assert.rejects(readFile(join(root, "maintenance.json")), { code: "ENOENT" });
  } finally { await release(); }
  assert((await reserveEvents(root, directory, 512)) >= 512);
  assert.equal(await maintainLogs(root), true);
});

test("worker logger keeps critical emergency evidence while capacity is busy and resumes normal writes", async (context) => {
  const root = rootFor("capacity-critical");
  initializeDirectories(root);
  const release = await lockDirectory(join(root, "capacity.guard"));
  const logger = createRuntimeLogger({ root });
  context.after(() => logger.close());
  try {
    await logger.ready;
    const event = await logger.recordCritical("operation.failed", "争用期间的实际错误", new Error("preserved-critical-cause"), "TEST_CRITICAL");
    const emergency = await readFile(join(logger.directory, "emergency.jsonl"), "utf8");
    assert(emergency.includes(event.eventId));
    assert(emergency.includes("preserved-critical-cause"));
  } finally { await release(); }
  await delay(1100);
  const resumed = await logger.recordEvent("info", "operation.started", "容量释放后恢复写入");
  await logger.flushLogs();
  assert((await readFile(join(logger.directory, "events.jsonl"), "utf8")).includes(resumed.eventId));
});

test("real controller survives a capacity lock held beyond the former fatal timeout", { timeout: 25000 }, async () => {
  const root = rootFor("capacity-controller");
  initializeDirectories(root);
  const release = await lockDirectory(join(root, "capacity.guard"));
  const socket = createServer();
  await new Promise((resolve) => socket.listen(0, "127.0.0.1", resolve));
  const port = socket.address().port;
  await new Promise((resolve) => socket.close(resolve));
  const child = spawn(process.execPath, [fileURLToPath(new URL("../server.js", import.meta.url))], {
    env: { ...process.env, PORT: String(port), PANOON_DIAGNOSTICS_DIR: root,
      PANOON_AREA_JOB_STATE_FILE: join(root, "state", "queue.json"),
      PANOON_LOG_RUN_ID: randomUUID(), PANOON_LOG_PROCESS_ID: randomUUID() },
    windowsHide: true, stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const exited = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  const health = async () => {
    try { return (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(500) })).ok; }
    catch { return false; }
  };
  try {
    const deadline = Date.now() + 10000;
    while (!(await health()) && Date.now() < deadline && child.exitCode === null) await delay(100);
    assert.equal(await health(), true, stderr);
    await delay(6100);
    assert.equal(child.exitCode, null, stderr);
    assert.equal(await health(), true, stderr);
    assert.equal(stderr.includes("LOG_WRITE_FAILED"), false, stderr);
  } finally {
    await release();
    child.kill();
    await exited;
  }
});
