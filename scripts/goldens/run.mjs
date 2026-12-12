#!/usr/bin/env node
// Golden runner for the all-in-plugin refactor (M0, docs/architecture/all-in-plugin.md §20.1).
//
// Each scenario runs 0.6.6 code against a fixture server and records what it
// produced: exit codes, the summary line, every output file with its SHA-256,
// download_manifest.csv rows, the failed list, and the requests it made. The
// record is compared with baselines/goldens/<scenario>.json (or written there
// with --update). Later milestones run the same scenarios against the new code.
//
// Usage: node scripts/goldens/run.mjs [--update] [--tui <path>] [--keep] [scenario ...]
//
// A scenario module exports {name, description, routes(), steps, env?, prepare?,
// manifestKey?, volatileColumns?, volatileKeys?, unorderedJson?, ignoreFiles?, unstableRequests?,
// uncountedRequests?, masks?}; a step is {name, args(context),
// env?, allowFailure?, capture?} where capture records only that folder of the output.
// Instead of args a step can give run(context), and a scenario can give start(context)
// for long-running services (stopped after the last step; a returned `server` URL is
// masked as <service>) and summary(stdout). The context offers tui(args), exec(command,
// args, {env, input}), python, bin(name), start(name, command, args), freePort() and
// waitFor(). Python runs from this checkout with PANOONE_GOLDEN_PYTHON (default: python).
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

import { startFixtureServer } from "../fixtures/fixture-server.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCENARIOS = join(ROOT, "scripts", "goldens", "scenarios");
const GOLDENS = join(ROOT, "baselines", "goldens");
const exe = process.platform === "win32" ? ".exe" : "";

function parseArgs(argv) {
  const options = { update: false, keep: false, tui: process.env.PANOONE_GOLDEN_TUI ?? "", names: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--update") options.update = true;
    else if (arg === "--keep") options.keep = true;
    else if (arg === "--tui") options.tui = argv[++index];
    else options.names.push(arg);
  }
  if (!options.tui) {
    const target = process.env.CARGO_TARGET_DIR ?? join(ROOT, "src-tauri", "target");
    options.tui = join(target, "debug", `panoon-tui${exe}`);
  }
  return options;
}

export function run(command, args, env, input) {
  return new Promise((resolvePromise, reject) => {
    const stdin = input === undefined ? "ignore" : "pipe";
    const child = spawn(command, args, { cwd: ROOT, env, windowsHide: true, stdio: [stdin, "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
    if (input !== undefined) child.stdin.end(input);
  });
}

// A free loopback port for a service the scenario starts.
export function freePort() {
  return new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolvePromise(port));
    });
  });
}

// Long-running processes (a controller, workers) that a scenario starts. Stopping
// kills the whole tree: on Windows the controller's Node child outlives its parent.
export function createServices(workspace, keep) {
  const children = [];
  return {
    start(name, command, args, env, { input } = {}) {
      const child = spawn(command, args, { cwd: ROOT, env, windowsHide: true, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
      const log = [];
      child.stdout.on("data", (chunk) => log.push(chunk));
      child.stderr.on("data", (chunk) => log.push(chunk));
      const exited = new Promise((resolvePromise) => child.on("close", (code) => resolvePromise(code)));
      const service = { name, child, exited, output: () => Buffer.concat(log).toString("utf8") };
      children.push(service);
      if (child.stdin) {
        child.stdin.on("error", (error) => log.push(Buffer.from(error.message)));
        child.stdin.end(input);
      }
      return service;
    },
    async stopAll() {
      for (const service of children.reverse()) {
        if (service.child.exitCode === null && service.child.pid) {
          if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(service.child.pid), "/T", "/F"], { windowsHide: true });
          else service.child.kill("SIGTERM");
        }
        await Promise.race([service.exited, delay(5000)]);
        if (keep) writeFileSync(join(workspace, `${service.name}.service.log`), service.output());
      }
    },
  };
}

// Polls until check() returns a truthy value or the time runs out.
export async function waitFor(description, check, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await delay(250);
  }
  throw new Error(`timed out waiting for ${description}${last ? `: ${last.message}` : ""}`);
}

function walk(directory, base = directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? walk(path, base) : [relative(base, path).replaceAll("\\", "/")];
  }).sort();
}

const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");

// Minimal RFC 4180 reader: quoted fields, doubled quotes, CRLF or LF.
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') { field += '"'; index += 1; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ",") { row.push(field); field = ""; }
    else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      row.push(field); rows.push(row); row = []; field = "";
    } else field += char;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const [header = [], ...body] = rows;
  return { header, rows: body.map((cells) => Object.fromEntries(header.map((name, i) => [name, cells[i] ?? ""]))) };
}

// Requests as a sorted multiset: concurrency makes their order vary. Requests matching
// one of the scenario's unstableRequests patterns are left out: 0.6.6 sends them or not
// depending on timing (a tile download stopped when another tile of the panorama fails).
// Requests matching uncountedRequests are recorded once: 0.6.6 sends them a number of
// times that depends on timing (concurrent probes missing a cache that is still empty).
function requestSummary(requests, { unstable = [], uncounted = [] } = {}) {
  const counts = new Map();
  for (const request of requests) {
    const key = `${request.method} ${request.host}${request.path}${request.search} -> ${request.status}`;
    if (unstable.some((pattern) => pattern.test(key))) continue;
    counts.set(key, uncounted.some((pattern) => pattern.test(key)) ? 1 : (counts.get(key) ?? 0) + 1);
  }
  return [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([key, count]) => (count === 1 ? key : `${key} x${count}`));
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const VOLATILE_KEY = /At(Millis|Ms)?$|^elapsed|[Dd]uration/;

// Replaces run-specific values (paths, the fixture port, UUIDs, timestamps) with markers.
function normalizeValue(value, context) {
  if (typeof value === "string") {
    let text = value;
    for (const [needle, marker] of context.replacements) text = text.split(needle).join(marker);
    for (const [pattern, marker] of context.patterns ?? []) text = text.replace(pattern, marker);
    // Paths in the workspace are written with "/" so goldens do not depend on the platform.
    if (text.includes("<workspace>")) text = text.replaceAll("\\\\", "/").replaceAll("\\", "/");
    return text.replace(UUID, "<uuid>");
  }
  if (Array.isArray(value)) return value.map((item) => normalizeValue(item, context));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name,
      (VOLATILE_KEY.test(name) || context.volatileKeys.has(name)) && (typeof item === "number" || typeof item === "string")
        ? "<volatile>" : normalizeValue(item, context)]));
  }
  return value;
}

function sortArrayAt(value, path, key) {
  if (path.length) {
    if (!value || typeof value !== "object" || !(path[0] in value)) return value;
    return Array.isArray(value)
      ? value.map((item, index) => (String(index) === String(path[0]) ? sortArrayAt(item, path.slice(1), key) : item))
      : { ...value, [path[0]]: sortArrayAt(value[path[0]], path.slice(1), key) };
  }
  if (!Array.isArray(value)) return value;
  const sortKey = (item) => (key === undefined ? JSON.stringify(item) : String(item?.[key]));
  return [...value].sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
}

const PRESENT_ONLY = /(^|\/)\.panoon\/|\.sqlite$|\.lock$/;
// SQLite side files come and go with checkpoints, so their presence is not behaviour.
const ALWAYS_IGNORED = [/\.sqlite-(wal|shm|journal)$/];

function captureOutput(output, scenario, context) {
  const volatile = new Set(scenario.volatileColumns ?? []);
  const ignored = [...ALWAYS_IGNORED, ...(scenario.ignoreFiles ?? [])];
  const files = walk(output).filter((path) => !ignored.some((pattern) => pattern.test(path)));
  const record = { files: {} };
  for (const path of files) {
    const bytes = readFileSync(join(output, path));
    const name = normalizeValue(path, context);
    // Several files can share a name once UUIDs are masked (task checkpoints).
    const entry = (value) => {
      record.files[name] = name in record.files ? [record.files[name], value].flat() : value;
    };
    if (path.endsWith(".json")) {
      let value = normalizeValue(JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, "")), context);
      // {file, key, path?}: sorts the array at path (top level when absent) by key.
      for (const unordered of (scenario.unorderedJson ?? []).filter(({ file }) => file.test(path))) {
        value = sortArrayAt(value, unordered.path ?? [], unordered.key);
      }
      entry({ json: value });
    } else if (/\.(ndjson|jsonl)$/.test(path)) {
      // Journals append in the order work finishes, so lines are compared as a sorted set.
      const lines = bytes.toString("utf8").split(/\r?\n/).filter(Boolean)
        .map((line) => normalizeValue(JSON.parse(line), context));
      entry({ jsonLines: lines.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) });
    } else if (PRESENT_ONLY.test(path)) {
      // Databases and locks (the download index, discovery checkpoints) change on every
      // run; their effect shows in reruns.
      entry({ present: true });
    } else if (path.endsWith(".csv")) {
      const { header, rows } = parseCsv(bytes.toString("utf8").replace(/^﻿/, ""));
      const key = scenario.manifestKey ?? "panoid";
      entry({
        header,
        rows: rows.map((row) => Object.fromEntries(Object.entries(row).map(([name, value]) => [name, volatile.has(name) ? "<volatile>" : value])))
          .map((row) => normalizeValue(row, context))
          .sort((a, b) => String(a[key]).localeCompare(String(b[key]))),
      });
    } else if (path.endsWith(".txt")) {
      entry({ lines: normalizeValue(bytes.toString("utf8").split(/\r?\n/).filter(Boolean).sort(), context) });
    } else {
      entry({ bytes: bytes.length, sha256: sha256(bytes) });
    }
  }
  for (const [name, value] of Object.entries(record.files)) {
    if (Array.isArray(value)) record.files[name] = value.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  }
  return record;
}

function summaryLine(stdout) {
  return stdout.split(/\r?\n/).filter((line) => /^done state=/.test(line.trim())).map((line) => line.trim().replace(/ elapsed=\S+/g, ""));
}

// The error a failed run ends with: the message of its last stderr line, which the
// CLI writes as JSON with diagnostics (ids, a stack, a report path) that vary per run.
function errorLine(result, context) {
  if (result.code === 0) return undefined;
  const line = result.stderr.split(/\r?\n/).map((text) => text.trim()).filter(Boolean).at(-1);
  if (!line) return undefined;
  try {
    const parsed = JSON.parse(line);
    if (typeof parsed?.message === "string") return normalizeValue(parsed.message, context);
  } catch {
    // Not JSON: keep the line as it is.
  }
  return normalizeValue(line, context);
}

async function runScenario(scenario, options) {
  const fixture = await startFixtureServer({ routes: scenario.routes() });
  // The resolved long path: on Windows the temporary folder can be an 8.3 short path, and
  // 0.6.6 behaves differently when a path and its resolved form differ (see F-022).
  const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), `panoone-golden-${scenario.name}-`)));
  const output = join(workspace, "output");
  mkdirSync(output, { recursive: true });
  const env = {
    ...process.env,
    PANOONE_TEST_FIXTURE_ORIGIN: fixture.origin,
    PANOON_DIAGNOSTICS_DIR: join(workspace, "diagnostics"),
    // panoon-tui records every download in its CLI history; keep that out of the user's config.
    PANOON_CLI_CONFIG: join(workspace, "cli-config.json"),
    // The service keeps tokens, approvals and plugins per user, and clears pending plugin
    // installs when it starts; keep those out of the user's own directories.
    PANOONE_KERNEL_DIR: join(workspace, "kernel"),
    PANOONE_CONFIG_DIR: join(workspace, "config"),
    PANOONE_PLUGINS_DIR: join(workspace, "plugins"),
    MAPILLARY_ACCESS_TOKEN: "",
    NO_PROXY: "127.0.0.1,localhost,::1", no_proxy: "127.0.0.1,localhost,::1",
    HTTP_PROXY: "", HTTPS_PROXY: "", ALL_PROXY: "", http_proxy: "", https_proxy: "", all_proxy: "",
    ...scenario.env,
  };
  const record = { scenario: scenario.name, description: scenario.description, steps: [] };
  const masks = { replacements: [], patterns: scenario.masks ?? [], volatileKeys: new Set(scenario.volatileKeys ?? []) };
  // The temporary folder can be a Windows 8.3 short path (C:\Users\RUNNER~1\...) while
  // runtimes that resolve paths write the long form, so both are masked.
  const workspaces = [...new Set([workspace, realpathSync.native(workspace)])];
  // The Python runtime's error messages write the user's home folder as <USER_HOME>.
  const home = homedir();
  for (const path of [...workspaces]) {
    if (home && path.toLowerCase().startsWith(`${home.toLowerCase()}${sep}`)) workspaces.push(`<USER_HOME>${path.slice(home.length)}`);
  }
  masks.replacements.push(
    ...workspaces.flatMap((path) => [
      [JSON.stringify(path).slice(1, -1), "<workspace>"], [path, "<workspace>"], [path.replaceAll("\\", "/"), "<workspace>"],
    ]),
    [fixture.origin, "<fixture>"],
  );
  const services = createServices(workspace, options.keep);
  const context = {
    output, workspace, fixture, env, waitFor, freePort,
    bin: (name) => join(dirname(options.tui), `${name}${exe}`),
    tui: (args, extra = {}) => run(options.tui, args, { ...env, ...extra }),
    python: process.env.PANOONE_GOLDEN_PYTHON || "python",
    exec: (command, args, { env: extra = {}, input } = {}) => run(command, args, { ...env, ...extra }, input),
    start: (name, command, args, extra = {}) => services.start(name, command, args, { ...env, ...extra }),
  };
  try {
    await scenario.prepare?.(context);
    Object.assign(context, await scenario.start?.(context));
    // A service the scenario started listens on a free port that changes per run.
    if (context.server) masks.replacements.push([context.server, "<service>"]);
    for (const step of scenario.steps) {
      const before = fixture.requests.length;
      const result = step.run
        ? await step.run(context)
        : await run(options.tui, step.args(context), { ...env, ...step.env });
      if (options.keep) writeFileSync(join(workspace, `${step.name}.log`), `${result.stdout}\n--- stderr ---\n${result.stderr}`);
      record.steps.push({
        name: step.name,
        exitCode: result.code,
        summary: (scenario.summary ?? summaryLine)(result.stdout),
        error: errorLine(result, masks),
        requests: requestSummary(fixture.requests.slice(before), { unstable: scenario.unstableRequests, uncounted: scenario.uncountedRequests }),
        output: captureOutput(step.capture ? join(output, step.capture) : output, scenario, masks),
      });
      if (result.code !== 0 && !step.allowFailure) {
        throw new Error(`${scenario.name}/${step.name} exited with ${result.code}\n${result.stderr.slice(-2000)}`);
      }
    }
    record.unmatchedRequests = fixture.misses;
  } finally {
    await services.stopAll();
    await fixture.close();
    if (options.keep) console.log(`kept ${workspace}`);
    else rmSync(workspace, { recursive: true, force: true });
  }
  return record;
}

// Up to `limit` differences, so one CI run shows more than the first.
function differences(expected, actual, path = "", found = [], limit = 5) {
  if (found.length >= limit || isDeepStrictEqual(expected, actual)) return found;
  if (expected && actual && typeof expected === "object" && typeof actual === "object") {
    for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
      differences(expected[key], actual[key], `${path}/${key}`, found, limit);
    }
    return found;
  }
  found.push({ path: path || "/", expected, actual });
  return found;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!existsSync(options.tui) || !statSync(options.tui).isFile()) {
    throw new Error(`panoon-tui not found at ${options.tui}; build it with: cargo build --manifest-path src-tauri/Cargo.toml --no-default-features --features test-fixtures --bin panoon-tui`);
  }
  const files = readdirSync(SCENARIOS).filter((file) => file.endsWith(".mjs")).sort();
  const scenarios = [];
  for (const file of files) {
    const scenario = (await import(pathToFileURL(join(SCENARIOS, file)).href)).default;
    if (!options.names.length || options.names.includes(scenario.name)) scenarios.push(scenario);
  }
  if (!scenarios.length) throw new Error("no scenario matched");
  mkdirSync(GOLDENS, { recursive: true });
  let failed = 0;
  for (const scenario of scenarios) {
    const record = await runScenario(scenario, options);
    const path = join(GOLDENS, `${scenario.name}.json`);
    if (record.unmatchedRequests.length) {
      failed += 1;
      console.error(`FAIL ${scenario.name}: requests without a fixture route: ${JSON.stringify(record.unmatchedRequests)}`);
    } else if (options.update) {
      writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`);
      console.log(`updated ${relative(ROOT, path)}`);
    } else if (!existsSync(path)) {
      failed += 1;
      console.error(`FAIL ${scenario.name}: no golden at ${relative(ROOT, path)}; run with --update to record one`);
    } else {
      // Compare the record as it would be stored, so keys JSON drops (undefined) do not count.
      const found = differences(JSON.parse(readFileSync(path, "utf8")), JSON.parse(JSON.stringify(record)));
      if (found.length) {
        failed += 1;
        console.error(`FAIL ${scenario.name}`);
        for (const difference of found) {
          console.error(`  at ${difference.path}\n    expected: ${JSON.stringify(difference.expected)}\n    actual:   ${JSON.stringify(difference.actual)}`);
        }
      } else console.log(`ok ${scenario.name}`);
    }
  }
  if (failed) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error.stack ?? error.message); process.exitCode = 1; });
}
