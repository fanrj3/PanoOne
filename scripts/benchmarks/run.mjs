// Benchmarks for the performance budgets of docs/architecture/all-in-plugin.md §18,
// measured on fixture servers with injected latency (latency.mjs). M0 records the
// 0.6.6 reference numbers; later milestones compare against them.
//
// Usage: node scripts/benchmarks/run.mjs [--runs N] [--warmup N] [--tui <path>]
//          [--label <name>] [--out <file>] [--keep] [workload ...]
//
// Each workload runs --warmup times unrecorded, then --runs times, each in a fresh
// workspace with a fresh fixture server and services. Build the binaries in release
// mode with fixture redirection:
//   cargo build --release --manifest-path src-tauri/Cargo.toml --no-default-features \
//     --features test-fixtures --bin panoon-tui --bin panoon-worker
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { cpus, release, tmpdir, totalmem } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

import { startFixtureServer } from "../fixtures/fixture-server.mjs";
import { createServices, freePort, run, waitFor } from "../goldens/run.mjs";
import { describeProfile, withLatency } from "./latency.mjs";
import { WORKLOADS } from "./workloads.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const exe = process.platform === "win32" ? ".exe" : "";

function parseArgs(argv) {
  const options = {
    runs: 5,
    warmup: 1,
    tui: process.env.PANOONE_BENCH_TUI || join(ROOT, "src-tauri", "target", "release", `panoon-tui${exe}`),
    label: "local",
    out: null,
    keep: false,
    names: [],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--runs") options.runs = Number(argv[++index]);
    else if (arg === "--warmup") options.warmup = Number(argv[++index]);
    else if (arg === "--tui") options.tui = resolve(argv[++index]);
    else if (arg === "--label") options.label = argv[++index];
    else if (arg === "--out") options.out = resolve(argv[++index]);
    else if (arg === "--keep") options.keep = true;
    else options.names.push(arg);
  }
  options.out ??= join(ROOT, "baselines", "benchmarks", `${options.label}.json`);
  return options;
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

function requestsByHost(requests) {
  const hosts = {};
  for (const request of requests) {
    const entry = (hosts[request.host] ??= { total: 0, failed: 0 });
    entry.total += 1;
    if (request.status >= 400) entry.failed += 1;
  }
  return hosts;
}

async function runOnce(workload, options) {
  const fixture = await startFixtureServer({ routes: withLatency(workload.routes()) });
  const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), `panoone-bench-${workload.name}-`)));
  const output = join(workspace, "output");
  mkdirSync(output, { recursive: true });
  const env = {
    ...process.env,
    PANOONE_TEST_FIXTURE_ORIGIN: fixture.origin,
    PANOON_DIAGNOSTICS_DIR: join(workspace, "diagnostics"),
    PANOON_CLI_CONFIG: join(workspace, "cli-config.json"),
    // The service keeps tokens, approvals and plugins per user, and clears pending plugin
    // installs when it starts; keep those out of the user's own directories.
    PANOONE_KERNEL_DIR: join(workspace, "kernel"),
    PANOONE_CONFIG_DIR: join(workspace, "config"),
    PANOONE_PLUGINS_DIR: join(workspace, "plugins"),
    MAPILLARY_ACCESS_TOKEN: "",
    NO_PROXY: "127.0.0.1,localhost,::1", no_proxy: "127.0.0.1,localhost,::1",
    HTTP_PROXY: "", HTTPS_PROXY: "", ALL_PROXY: "", http_proxy: "", https_proxy: "", all_proxy: "",
    ...workload.env,
  };
  const services = createServices(workspace, options.keep);
  const context = {
    workspace, output, fixture, env, waitFor, freePort,
    python: process.env.PANOONE_GOLDEN_PYTHON || "python",
    bin: (name) => join(dirname(options.tui), `${name}${exe}`),
    tui: (args, extra = {}) => run(options.tui, args, { ...env, ...extra }),
    exec: (command, args, { env: extra = {}, input } = {}) => run(command, args, { ...env, ...extra }, input),
    start: (name, command, args, extra = {}, options) => services.start(name, command, args, { ...env, ...extra }, options),
  };
  try {
    await workload.prepare?.(context);
    Object.assign(context, await workload.start?.(context));
    const before = fixture.requests.length;
    const started = performance.now();
    const result = await workload.measure(context);
    const wallMs = Math.round(performance.now() - started);
    const requests = fixture.requests.slice(before);
    const check = workload.check(context, result);
    if (!check.ok) {
      throw new Error(`${workload.name}: ${check.detail}\n${result.stderr.slice(-1500)}`);
    }
    const tiles = workload.tileHost ? requests.filter((request) => request.host === workload.tileHost && request.status === 200).length : null;
    return { wallMs, detail: check.detail, requests: requestsByHost(requests), tiles, unmatched: fixture.misses.length };
  } finally {
    await services.stopAll();
    await fixture.close();
    if (options.keep) console.log(`kept ${workspace}`);
    else rmSync(workspace, { recursive: true, force: true });
  }
}

function commandVersion(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true });
  return (result.stdout || result.stderr || "").trim().split(/\r?\n/)[0] || null;
}

function machine(options) {
  const cpu = cpus();
  const git = (args) => commandVersion("git", ["-c", "safe.directory=*", "-C", ROOT, ...args]);
  return {
    platform: `${process.platform} ${release()}`,
    cpu: cpu[0]?.model?.trim() ?? null,
    logicalCores: cpu.length,
    memoryGiB: Math.round(totalmem() / 2 ** 30),
    node: process.version,
    python: commandVersion(process.env.PANOONE_GOLDEN_PYTHON || "python", ["--version"]),
    commit: git(["rev-parse", "HEAD"]),
    tui: {
      path: relative(ROOT, options.tui).replaceAll("\\", "/"),
      sha256: createHash("sha256").update(readFileSync(options.tui)).digest("hex"),
    },
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!existsSync(options.tui)) throw new Error(`panoon-tui not found at ${options.tui}; see the build command at the top of this file`);
  const workloads = WORKLOADS.filter((workload) => options.names.length ? options.names.includes(workload.name) : !workload.optIn);
  if (!workloads.length) throw new Error("no workload matched");
  const report = {
    label: options.label,
    recordedAt: new Date().toISOString(),
    machine: machine(options),
    runs: options.runs,
    warmup: options.warmup,
    latencyProfile: describeProfile(),
    workloads: [],
  };
  for (const workload of workloads) {
    for (let index = 0; index < options.warmup; index += 1) await runOnce(workload, options);
    const runs = [];
    for (let index = 0; index < options.runs; index += 1) runs.push(await runOnce(workload, options));
    const walls = runs.map((item) => item.wallMs);
    const medianMs = median(walls);
    const entry = {
      name: workload.name,
      budget: workload.budget,
      workload: workload.workload,
      medianMs,
      minMs: Math.min(...walls),
      maxMs: Math.max(...walls),
      wallMs: walls,
      detail: runs[0].detail,
      requests: runs[0].requests,
      ...(workload.tileHost ? { tilesPerSecond: Math.round((runs[0].tiles / (medianMs / 1000)) * 10) / 10 } : {}),
    };
    report.workloads.push(entry);
    // Written after every workload, so a run that is stopped keeps what it measured.
    mkdirSync(dirname(options.out), { recursive: true });
    writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`${workload.name}: median ${(medianMs / 1000).toFixed(2)} s (${walls.map((ms) => (ms / 1000).toFixed(2)).join(", ")})${entry.tilesPerSecond ? `, ${entry.tilesPerSecond} tiles/s` : ""}`);
  }
  console.log(`wrote ${relative(ROOT, options.out)}`);
}

main().catch((error) => { console.error(error.stack ?? error.message); process.exitCode = 1; });
