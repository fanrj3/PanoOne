import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createRuntimeLogger } from "../../service-runtime/observability/logger.js";
import { defaultSettings } from "../../service-runtime/observability/settings.js";
import { tryLockDirectory } from "../../service-runtime/observability/storage.js";

if (process.argv[2] === "writer") {
  const logger = createRuntimeLogger({ root: resolve(process.argv[3]) });
  await logger.ready;
  for (let count = 0; count < 4000; count += 1) await logger.recordEvent("info", "operation.progress", "共享容量写入检查", { count, summary: "x".repeat(7900) });
  await logger.close();
  process.stdout.write(JSON.stringify({ completed: true, count: 4000, identity: logger.identity }) + "\n");
} else {
  const root = resolve(".integration/runtime-logging", `shared-capacity-${randomUUID()}`);
  await mkdir(root, { recursive: true });
  const budget = 16 * 1024 * 1024;
  await writeFile(join(root, "settings.json"), JSON.stringify({ ...defaultSettings, level: "debug", logBudgetBytes: budget, debugExpiresAtMillis: Date.now() + 1800000 }));
  const parent = createRuntimeLogger({ root }); await parent.ready;
  const records = [], children = [];
  const launch = (name, executable, args) => {
    const child = spawn(executable, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...parent.childEnvironment(), PYTHONIOENCODING: "utf-8" } });
    const stderr = [], stdout = [];
    child.stderr.on("data", chunk => stderr.push(chunk));
    const lines = createInterface({ input: child.stdout });
    lines.on("line", line => { stdout.push(line); if (name === "rust" && JSON.parse(line).ready) child.stdin.end("close\n"); });
    const done = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", code => {
      lines.close(); records.push({ name, code, stdout, stderr: Buffer.concat(stderr).toString("utf8") }); resolve(code);
    }); });
    children.push({ child, done });
    return done;
  };
  let completed = false, maxAllocatedBytes = 0, samples = 0, busySamples = 0, activeReport;
  try {
    const running = [
      launch("node", process.execPath, ["scripts/tests/runtime-shared-capacity.mjs", "writer", root]),
      launch("python", resolve(".build-tools/mapillary-env/Scripts/python.exe"), ["scripts/tests/runtime_logging_probe.py", "capacity-source", root]),
      launch("rust", resolve("src-tauri/target/debug/examples/runtime_logging_probe.exe"), ["capacity-source", root]),
    ];
    let finished = false;
    const all = Promise.all(running).finally(() => { finished = true; });
    while (!finished) {
      const release = await tryLockDirectory(join(root, "capacity.guard"));
      if (!release) { busySamples += 1; await delay(100); continue; }
      let ledger;
      try { ledger = JSON.parse(await readFile(join(root, "capacity.json"), "utf8")); }
      finally { await release(); }
      const allocated = Object.values(ledger.allocations).reduce((sum, value) => sum + value, 0);
      maxAllocatedBytes = Math.max(maxAllocatedBytes, allocated); samples += 1;
      assert.ok(allocated <= budget, `预留容量超过限制：${allocated}`);
      if (!activeReport && samples >= 5) activeReport = parent.createDiagnosticsReport({ scope: "run" }).then(value => ({ value }), error => ({ error }));
      await delay(100);
    }
    await all;
    assert.ok(samples > 0, "需要取得实际容量记录");
    for (const record of records) assert.equal(record.code, 0, `${record.name}: ${record.stderr}`);
    assert.ok(activeReport, "需要在持续写入期间导出报告");
    const activeResult = await activeReport;
    if (activeResult.error) throw activeResult.error;
    assert.ok((await stat(activeResult.value.path)).size <= 8 * 1024 * 1024);
    assert.ok((await stat(join(root, "capacity-omission.json"))).size > 0);
    let eventBytes = 0;
    const processes = join(root, "runs", parent.identity.runId, "processes");
    for (const id of await readdir(processes)) for (const name of await readdir(join(processes, id))) {
      if (!/^events\.jsonl(?:\.[1-7])?$/.test(name)) continue;
      const bytes = (await stat(join(processes, id, name))).size;
      assert.ok(bytes <= 2 * 1024 * 1024); eventBytes += bytes;
    }
    assert.ok(eventBytes <= budget);
    const reports = await Promise.all(Array.from({ length: 3 }, () => parent.createDiagnosticsReport({ scope: "run" })));
    for (const report of reports) {
      assert.ok((await stat(report.path)).size <= 8 * 1024 * 1024);
      const value = JSON.parse(await readFile(report.path, "utf8"));
      assert.equal(value.bundle.collection.completeForRequestedScope, false);
      assert.ok(value.bundle.collection.omissions.some(item => item.reason === "retention"));
    }
    await parent.close();
    completed = true;
    await writeFile(join(root, "verification.json"), JSON.stringify({ completed, budget, eventBytes, maxAllocatedBytes, samples, busySamples, records }, null, 2));
  } finally {
    for (const { child } of children) if (child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.all(children.map(item => item.done));
    if (!completed) await writeFile(join(root, "verification.json"), JSON.stringify({ completed, budget, maxAllocatedBytes, samples, busySamples, records }, null, 2));
    process.stdout.write(`${join(root, "verification.json")}\n`);
  }
}
