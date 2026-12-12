#!/usr/bin/env node
// Plugin budgets (design §18), for the Node.js and Python fake-source plugins:
//
//   Plugin cold start            Node.js ≤ 1 s, Python ≤ 2 s
//   Idle plugin memory           Node.js ≤ 80 MiB, Python ≤ 150 MiB per process
//   Record streaming through PPP ≥ 50,000 records/s sustained
//
//   node scripts/benchmarks/plugins.mjs [--starts 5] [--records 200000] [--python python] [--out result.json]
//
// Cold start is the time from asking the host to start a plugin to the end of
// the initialize handshake. The first start after a while is the coldest
// (files not cached); the report gives it and the median of the rest.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { PluginHost } from "../../service-runtime/plugins/plugin-host.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const { values } = parseArgs({
  options: {
    starts: { type: "string", default: "5" },
    records: { type: "string", default: "200000" },
    python: { type: "string", default: process.env.PANOONE_TEST_PYTHON || "python" },
    out: { type: "string" },
  },
});
const STARTS = Number(values.starts);
const RECORDS = Number(values.records);
const BUDGET = {
  coldStartMs: { node: 1000, python: 2000 },
  idleMemoryMiB: { node: 80, python: 150 },
  recordsPerSecond: 50_000,
};
const PLUGINS = {
  node: { id: "bench.node", version: "0", dir: join(ROOT, "scripts", "fixtures", "plugins", "fake-source"), runtime: { type: "node", entry: "main.mjs" } },
  python: { id: "bench.python", version: "0", dir: join(ROOT, "scripts", "fixtures", "plugins", "fake-source-py"), runtime: { type: "python", entry: "main.py" } },
};
const REGION = { type: "Polygon", coordinates: [[[116.3, 39.9], [116.4, 39.9], [116.4, 40.0], [116.3, 40.0], [116.3, 39.9]]] };

/** Resident memory of a process in bytes (working set on Windows). */
function residentBytes(pid) {
  if (process.platform === "linux") {
    const match = /VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, "utf8"));
    return Number(match[1]) * 1024;
  }
  if (process.platform === "win32") {
    return Number(execFileSync("powershell.exe", ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).WorkingSet64`], { encoding: "utf8" }).trim());
  }
  return Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).trim()) * 1024;
}

const median = (list) => {
  const sorted = [...list].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};
const round = (value, digits = 1) => Math.round(value * 10 ** digits) / 10 ** digits;

const stateDir = mkdtempSync(join(tmpdir(), "panoone-plugin-bench-"));
const host = new PluginHost({ stateDir, kernelVersion: "0.7.0-bench", runtimes: { python: values.python }, timing: { idleMs: 0 } });
for (const plugin of Object.values(PLUGINS)) host.add(plugin);

const results = {};
try {
  for (const [runtime, plugin] of Object.entries(PLUGINS)) {
    const starts = [];
    for (let index = 0; index < STARTS; index += 1) {
      const begin = performance.now();
      await host.start(plugin.id);
      starts.push(performance.now() - begin);
      if (index < STARTS - 1) await host.stop(plugin.id);
    }
    await host.call(plugin.id, "source.parseIds", { namespace: "fake", text: "fake-000001" });
    await sleep(2000);
    const memoryMiB = residentBytes(host.supervisor(plugin.id).pid) / 1024 / 1024;

    let received = 0;
    const begin = performance.now();
    await host.call(plugin.id, "source.discover", { namespace: "fake", region: REGION, settings: { count: RECORDS, batchSize: 1000 }, taskId: `bench-${runtime}` }, {
      onRecords: (batch) => {
        received += batch.records.length;
      },
    });
    const seconds = (performance.now() - begin) / 1000;
    await host.stop(plugin.id);

    results[runtime] = {
      coldStartMs: { first: round(starts[0]), medianOfRest: round(median(starts.slice(1))), all: starts.map((value) => round(value)) },
      idleMemoryMiB: round(memoryMiB),
      streaming: { records: received, seconds: round(seconds, 2), recordsPerSecond: Math.round(received / seconds) },
    };
  }
} finally {
  await host.stopAll();
  rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

const verdict = {};
for (const runtime of Object.keys(PLUGINS)) {
  verdict[runtime] = {
    coldStart: results[runtime].coldStartMs.first <= BUDGET.coldStartMs[runtime],
    idleMemory: results[runtime].idleMemoryMiB <= BUDGET.idleMemoryMiB[runtime],
    streaming: results[runtime].streaming.recordsPerSecond >= BUDGET.recordsPerSecond,
  };
}
const result = {
  benchmark: "plugin-budgets",
  node: process.version,
  python: execFileSync(values.python, ["--version"], { encoding: "utf8" }).trim(),
  platform: `${process.platform}-${process.arch}`,
  cpu: cpus()[0]?.model ?? "unknown",
  cores: cpus().length,
  budget: BUDGET,
  results,
  verdict,
  withinBudget: Object.values(verdict).every((checks) => Object.values(checks).every(Boolean)),
};
console.log(JSON.stringify(result, null, 2));
if (values.out) writeFileSync(values.out, `${JSON.stringify(result, null, 2)}\n`);
