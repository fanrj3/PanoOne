// Plugin host contract tests with real plugin processes: fake-source through
// the Node.js SDK (design §20.3) and a plugin that breaks the protocol on
// purpose (§20.4). Every message in both directions is validated against
// schemas/ppp-1.json, so the SDK, the kernel and the schema cannot drift.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import Ajv2020 from "ajv/dist/2020.js";

import { fakeRecord } from "../../scripts/fixtures/plugins/fake-source/records.mjs";
import { PluginHost } from "./plugin-host.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FAKE_DIR = join(ROOT, "scripts", "fixtures", "plugins", "fake-source");
const MISBEHAVING_DIR = join(ROOT, "scripts", "fixtures", "plugins");
const REGION = { type: "Polygon", coordinates: [[[116.3, 39.9], [116.4, 39.9], [116.4, 40.0], [116.3, 40.0], [116.3, 39.9]]] };

const pppSchema = JSON.parse(readFileSync(join(ROOT, "schemas", "ppp-1.json"), "utf8"));
const ajv = new Ajv2020({ strict: true, strictTypes: false, strictRequired: false, allErrors: true, allowUnionTypes: true });
const validateMessage = ajv.compile(pppSchema);

function validateMessages(direction, message) {
  if (!validateMessage(message)) {
    throw new Error(`${direction} ${JSON.stringify(message).slice(0, 300)}: ${ajv.errorsText(validateMessage.errors)}`);
  }
}

function makeHost(t, { timing, ...options } = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), "panoone-host-"));
  const events = [];
  const host = new PluginHost({
    stateDir,
    kernelVersion: "0.7.0-test",
    runtimes: { python: process.env.PANOONE_TEST_PYTHON || "python" },
    validateMessages,
    log: (level, event, fields) => events.push({ level, event, ...fields }),
    timing: { initializeTimeoutMs: 5000, backoffBaseMs: 20, cancelWithinMs: 500, shutdownTimeoutMs: 1000, idleMs: 0, ...timing },
    ...options,
  });
  t.after(async () => {
    await host.stopAll();
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { host, events, stateDir };
}

const fake = (id = "test.fake-source") => ({ id, version: "0.1.0", dir: FAKE_DIR, runtime: { type: "node", entry: "main.mjs" }, permissions: {}, config: { answer: 42 } });
const misbehaving = (mode) => ({ id: `test.${mode}`, version: "0.1.0", dir: MISBEHAVING_DIR, runtime: { type: "node", entry: "misbehaving.mjs", args: [mode] } });

function discover(host, id, settings, { taskId = "task-1", resume, onRecords, ...options } = {}) {
  const batches = [];
  const progress = [];
  const params = { namespace: "fake", region: REGION, settings, taskId, ...(resume !== undefined ? { resume: { cursor: resume } } : {}) };
  const call = host.call(id, "source.discover", params, {
    ...options,
    onRecords: async (batch) => {
      batches.push(batch);
      return onRecords?.(batch);
    },
    onProgress: (value) => progress.push(value),
  });
  return { call, batches, progress };
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

test("a plugin starts on its first call and answers through the SDK", async (t) => {
  const { host } = makeHost(t);
  host.add(fake());
  assert.equal(host.state("test.fake-source"), "stopped");
  const result = await host.call("test.fake-source", "source.parseIds", { namespace: "fake", text: "fake-000001\nnope\n\nfake-000002" });
  assert.deepEqual(result, { ids: ["fake-000001", "fake-000002"], invalid: [{ line: 2, source: "nope", reason: "not a fake-source ID" }] });
  assert.equal(host.state("test.fake-source"), "ready");
  const { protocolVersion, capabilities, contributions } = host.supervisor("test.fake-source").initializeResult;
  assert.deepEqual([protocolVersion, capabilities, contributions.tools.map((tool) => tool.name)], ["1.0", { fake: true, scopedEgress: true }, ["fake.runtime"]]);
  const tool = await host.call("test.fake-source", "tool.call", { name: "fake.echo", arguments: { a: 1 } });
  assert.deepEqual(tool.structuredContent, { a: 1 });
});

test("records stream in order with their cursors, and the call ends after the last batch", async (t) => {
  const { host } = makeHost(t);
  host.add(fake());
  const { call, batches, progress } = discover(host, "test.fake-source", { count: 2500, batchSize: 1000 });
  assert.deepEqual(await call, { summary: { records: 2500, completeness: "complete" } });
  assert.deepEqual(batches.map((batch) => [batch.batch, batch.records.length, batch.cursor]), [[1, 1000, "1000"], [2, 1000, "2000"], [3, 500, "2500"]]);
  assert.deepEqual(batches[1].records[7], fakeRecord(1007, REGION));
  assert.deepEqual(progress.at(-1), { stage: "discover", done: 2500, total: 2500, unit: "records" });
});

test("the SDK splits large emits into protocol batches, and only the last carries the new cursor", async (t) => {
  const { host } = makeHost(t);
  host.add(fake());
  const fresh = discover(host, "test.fake-source", { count: 2500, batchSize: 2500 });
  await fresh.call;
  assert.deepEqual(fresh.batches.map((batch) => [batch.records.length, batch.cursor]), [[1000, null], [1000, null], [500, "2500"]]);

  const resumed = discover(host, "test.fake-source", { count: 2600, batchSize: 2500 }, { taskId: "task-2", resume: "100" });
  assert.deepEqual(await resumed.call, { summary: { records: 2500, completeness: "complete" } });
  assert.deepEqual(resumed.batches.map((batch) => [batch.records.length, batch.cursor]), [[1000, "100"], [1000, "100"], [500, "2600"]]);
  assert.equal(resumed.batches[0].records[0].id, "fake-000100");
});

test("a plugin never has more than four batches unacknowledged", async (t) => {
  const { host } = makeHost(t);
  host.add(fake());
  const closed = new Promise((done) => host.once("streamClosed", done));
  const { call, batches } = discover(host, "test.fake-source", { count: 3000, batchSize: 100 }, { onRecords: () => sleep(15) });
  await call;
  const stats = await closed;
  assert.equal(batches.length, 30);
  assert.ok(stats.maxUnacked <= 4, `max unacknowledged ${stats.maxUnacked}`);
  assert.ok(stats.maxUnacked >= 2, "batches should be pipelined");
});

test("a batch the kernel cannot store cancels the call with that error", async (t) => {
  const { host } = makeHost(t);
  host.add(fake());
  const { call } = discover(host, "test.fake-source", { count: 5000, batchSize: 100, delayMs: 5 }, {
    onRecords: (batch) => {
      if (batch.batch === 2) throw new Error("disk full");
    },
  });
  await assert.rejects(call, (error) => error.category === "storage" && /disk full/.test(error.message));
  assert.equal(host.state("test.fake-source"), "ready");
  await host.call("test.fake-source", "source.parseIds", { namespace: "fake", text: "" });
});

test("cancellation is answered within the limit and the plugin keeps running", async (t) => {
  const { host } = makeHost(t);
  host.add(fake());
  const controller = new AbortController();
  let started;
  const { call } = discover(host, "test.fake-source", { count: 1000, batchSize: 10, delayMs: 50 }, {
    signal: controller.signal,
    onRecords: (batch) => {
      if (batch.batch === 1) {
        started = Date.now();
        controller.abort();
      }
    },
  });
  await assert.rejects(call, (error) => error.category === "cancelled");
  assert.ok(Date.now() - started < 500, `cancelled after ${Date.now() - started} ms`);
  assert.equal(host.state("test.fake-source"), "ready");
  await host.call("test.fake-source", "source.parseIds", { namespace: "fake", text: "" });
});

test("a plugin that ignores cancellation is cut off after cancelWithinMs", async (t) => {
  const { host, events } = makeHost(t, { timing: { cancelWithinMs: 300 } });
  host.add(fake());
  await host.call("test.fake-source", "source.parseIds", { namespace: "fake", text: "" });
  const controller = new AbortController();
  const call = host.call("test.fake-source", "command.run", { id: "fake.sleep", arguments: { ms: 5000, ignoreCancel: true } }, { signal: controller.signal });
  await sleep(50);
  const started = Date.now();
  controller.abort();
  await assert.rejects(call, (error) => error.category === "cancelled");
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 250 && elapsed < 2000, `cut off after ${elapsed} ms`);
  assert.ok(events.some((event) => event.event === "plugin.cancel_timeout" && event.method === "command.run"));
});

test("plugin errors keep their category, code and retry hints; unknown methods are unsupported", async (t) => {
  const { host } = makeHost(t);
  host.add(fake());
  await assert.rejects(discover(host, "test.fake-source", { count: 100, batchSize: 10, failAt: 30 }).call, (error) =>
    error.category === "network" && error.data.code === "fake_failure" && error.data.retryable === true && error.data.retryAfterMs === 10);
  await assert.rejects(host.call("test.fake-source", "source.estimate", { namespace: "fake", region: REGION, settings: {} }), (error) => error.category === "unsupported");
});

test("a crash fails the call, and the next call starts a new process after the backoff", async (t) => {
  const { host } = makeHost(t);
  host.add(fake());
  await host.call("test.fake-source", "source.parseIds", { namespace: "fake", text: "" });
  const firstPid = host.supervisor("test.fake-source").pid;
  await assert.rejects(host.call("test.fake-source", "command.run", { id: "fake.crash", arguments: {} }), (error) =>
    error.category === "plugin_error" && error.data.code === "plugin_crashed");
  assert.equal(host.state("test.fake-source"), "crashed");
  await host.call("test.fake-source", "source.parseIds", { namespace: "fake", text: "" });
  assert.notEqual(host.supervisor("test.fake-source").pid, firstPid);
});

test("more than maxRestarts crashes within the window suspend the plugin until it is resumed", async (t) => {
  const { host, events } = makeHost(t, { timing: { maxRestarts: 2, backoffBaseMs: 10 } });
  host.add(fake());
  for (let crash = 0; crash < 3; crash += 1) {
    await assert.rejects(discover(host, "test.fake-source", { count: 10, crashAt: 0 }, { taskId: `crash-${crash}` }).call);
  }
  assert.equal(host.state("test.fake-source"), "suspended");
  assert.ok(events.some((event) => event.event === "plugin.suspended"));
  await assert.rejects(host.call("test.fake-source", "source.parseIds", { namespace: "fake", text: "" }), (error) => error.data.code === "plugin_suspended");
  host.resume("test.fake-source");
  await host.call("test.fake-source", "source.parseIds", { namespace: "fake", text: "" });
});

test("a plugin that never answers initialize is stopped after the timeout", async (t) => {
  const { host } = makeHost(t, { timing: { initializeTimeoutMs: 400 } });
  host.add(misbehaving("silent"));
  const started = Date.now();
  await assert.rejects(host.call("test.silent", "command.run", { id: "x", arguments: {} }), (error) => error.data.code === "initialize_timeout");
  assert.ok(Date.now() - started < 3000);
  assert.equal(host.supervisor("test.silent").pid, null);
});

test("a plugin that refuses initialize or speaks another protocol version does not start", async (t) => {
  const { host } = makeHost(t);
  host.add(misbehaving("refuse"));
  host.add(misbehaving("old-protocol"));
  await assert.rejects(host.call("test.refuse", "command.run", { id: "x", arguments: {} }), (error) => error.data.code === "initialize_failed");
  await assert.rejects(host.call("test.old-protocol", "command.run", { id: "x", arguments: {} }), (error) => error.category === "unsupported" && error.data.code === "protocol_version");
  assert.equal(host.supervisor("test.refuse").pid, null);
  assert.equal(host.supervisor("test.old-protocol").pid, null);
});

test("protocol violations stop the plugin: garbage, an oversized line, an unknown response, closed output", async (t) => {
  const { host, events } = makeHost(t, { maxLineBytes: 64 * 1024 });
  for (const mode of ["garbage", "oversized", "unknown-response"]) {
    host.add(misbehaving(mode));
    await assert.rejects(host.call(`test.${mode}`, "command.run", { id: "x", arguments: {} }), (error) => error.data.code === "protocol_error", mode);
  }
  assert.deepEqual(events.filter((event) => event.event === "plugin.protocol_error").map((event) => event.reason), ["malformed_json", "message_too_large", "unknown_response"]);

  host.add({ id: "test.close-output", version: "0.1.0", dir: MISBEHAVING_DIR, runtime: { type: "python", entry: "close_output.py" } });
  await assert.rejects(host.call("test.close-output", "command.run", { id: "x", arguments: {} }), (error) => error.data.code === "output_closed");
  assert.equal(host.supervisor("test.close-output").pid, null);
  assert.equal(host.state("test.close-output"), "crashed");
  for (const mode of ["garbage", "oversized", "unknown-response"]) assert.equal(host.state(`test.${mode}`), "crashed", mode);
});

test("messages written in small pieces are read whole", async (t) => {
  const { host } = makeHost(t);
  host.add(misbehaving("split"));
  assert.deepEqual(await host.call("test.split", "command.run", { id: "x", arguments: { y: "z" } }), { echo: { id: "x", arguments: { y: "z" } } });
});

test("stray console and stdout writes go to the plugin log, not the protocol", async (t) => {
  const { host, events } = makeHost(t);
  host.add(fake());
  assert.deepEqual(await host.call("test.fake-source", "command.run", { id: "fake.stdout", arguments: {} }), { wrote: true });
  await sleep(100);
  const lines = events.filter((event) => event.event === "plugin.stderr").map((event) => event.line);
  assert.ok(lines.includes("console.log from fake-source"), lines.join(" | "));
  assert.ok(lines.includes("stdout.write from fake-source"), lines.join(" | "));
});

test("a plugin sees a minimal environment, its scoped paths and its configuration", async (t) => {
  const saved = { MAPILLARY_ACCESS_TOKEN: process.env.MAPILLARY_ACCESS_TOKEN, PANOON_TEST_TOKEN: process.env.PANOON_TEST_TOKEN, NODE_OPTIONS: process.env.NODE_OPTIONS };
  process.env.MAPILLARY_ACCESS_TOKEN = "secret-token";
  process.env.PANOON_TEST_TOKEN = "kernel-token";
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const { host } = makeHost(t);
  const descriptor = host.add(fake());
  const { env, cwd, plugin } = await host.call("test.fake-source", "command.run", { id: "fake.env", arguments: {} });
  for (const name of ["MAPILLARY_ACCESS_TOKEN", "PANOON_TEST_TOKEN", "NODE_OPTIONS", "HTTP_PROXY", "HTTPS_PROXY"]) {
    assert.equal(env[name], undefined, `${name} leaked into the plugin`);
  }
  assert.equal(env.PANOONE_PLUGIN_ID, "test.fake-source");
  assert.equal(env.TEMP, descriptor.paths.scratch);
  assert.equal(realpathSync.native(cwd).toLowerCase(), realpathSync.native(descriptor.paths.scratch).toLowerCase());
  assert.deepEqual(plugin.paths, descriptor.paths);
  assert.deepEqual(plugin.config, { answer: 42 });
  assert.equal(plugin.kernelVersion, "0.7.0-test");
});

test("kernel methods: scoped storage paths and logs work; unavailable methods answer unsupported", async (t) => {
  const { host, events } = makeHost(t);
  const descriptor = host.add(fake());
  const kernel = (method, params) => host.call("test.fake-source", "command.run", { id: "fake.kernel", arguments: { method, params } });
  assert.deepEqual(await kernel("kernel.storage.path", { scope: "cache" }), { result: { path: descriptor.paths.cache } });
  const task = await kernel("kernel.storage.path", { scope: "scratch", taskId: "t/1" });
  assert.equal(task.result.path, join(descriptor.paths.scratch, "tasks", "t_1"));
  assert.ok(statSync(task.result.path).isDirectory());
  assert.deepEqual((await kernel("kernel.checkpoint.get", { taskId: "t1", key: "k" })).result.error.category, "unsupported");
  await host.call("test.fake-source", "command.run", { id: "fake.log", arguments: {} });
  await sleep(50);
  assert.ok(events.some((event) => event.event === "plugin.log" && event.pluginId === "test.fake-source" && event.pluginEvent === "fake.event" && event.message === "hello from fake-source"));
});

test("an idle plugin stops, and the next call starts it again", async (t) => {
  const { host } = makeHost(t, { timing: { idleMs: 150 } });
  host.add(fake());
  await host.call("test.fake-source", "source.parseIds", { namespace: "fake", text: "" });
  const pid = host.supervisor("test.fake-source").pid;
  await sleep(1000);
  assert.equal(host.state("test.fake-source"), "stopped");
  assert.equal(alive(pid), false);
  await host.call("test.fake-source", "source.parseIds", { namespace: "fake", text: "" });
  assert.equal(host.state("test.fake-source"), "ready");
});

test("starting a plugin over the soft cap stops the least recently used idle one", async (t) => {
  const { host } = makeHost(t, { softCap: 2 });
  for (const id of ["test.a", "test.b", "test.c"]) host.add(fake(id));
  await host.call("test.a", "source.parseIds", { namespace: "fake", text: "" });
  await sleep(10);
  await host.call("test.b", "source.parseIds", { namespace: "fake", text: "" });
  await host.call("test.a", "source.parseIds", { namespace: "fake", text: "" });
  await host.call("test.c", "source.parseIds", { namespace: "fake", text: "" });
  assert.deepEqual(host.list().map(({ id, state }) => [id, state]), [["test.a", "ready"], ["test.b", "stopped"], ["test.c", "ready"]]);
});

test("stopping the host leaves no plugin process running", async (t) => {
  const { host } = makeHost(t);
  for (const id of ["test.a", "test.b"]) host.add(fake(id));
  await Promise.all(["test.a", "test.b"].map((id) => host.call(id, "source.parseIds", { namespace: "fake", text: "" })));
  const pids = host.list().map((plugin) => plugin.pid);
  await host.stopAll();
  assert.deepEqual(host.list().map((plugin) => plugin.state), ["stopped", "stopped"]);
  assert.deepEqual(pids.map(alive), [false, false]);
});
