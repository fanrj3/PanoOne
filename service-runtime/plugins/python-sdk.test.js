// panoone-sdk (Python) through the real plugin host: the same contract as the
// Node.js SDK, with every message validated against schemas/ppp-1.json and the
// records compared with the Node.js fake-source.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import Ajv2020 from "ajv/dist/2020.js";

import { fakeRecord } from "../../scripts/fixtures/plugins/fake-source/records.mjs";
import { EgressGateway } from "./egress-gateway.js";
import { PluginHost } from "./plugin-host.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PY_DIR = join(ROOT, "scripts", "fixtures", "plugins", "fake-source-py");
const PYTHON = process.env.PANOONE_TEST_PYTHON || "python";
const ID = "test.fake-source-py";
const REGION = { type: "Polygon", coordinates: [[[116.3, 39.9], [116.4, 39.9], [116.4, 40.0], [116.3, 40.0], [116.3, 39.9]]] };

const ajv = new Ajv2020({ strict: true, strictTypes: false, strictRequired: false, allErrors: true, allowUnionTypes: true });
const validateMessage = ajv.compile(JSON.parse(readFileSync(join(ROOT, "schemas", "ppp-1.json"), "utf8")));
function validateMessages(direction, message) {
  if (!validateMessage(message)) throw new Error(`${direction} ${JSON.stringify(message).slice(0, 300)}: ${ajv.errorsText(validateMessage.errors)}`);
}

function makeHost(t, { timing, extraEnv } = {}) {
  const stateDir = mkdtempSync(join(tmpdir(), "panoone-python-"));
  const events = [];
  const host = new PluginHost({
    stateDir,
    kernelVersion: "0.7.0-test",
    runtimes: { python: PYTHON },
    validateMessages,
    extraEnv,
    log: (level, event, fields) => events.push({ level, event, ...fields }),
    timing: { initializeTimeoutMs: 10_000, backoffBaseMs: 20, cancelWithinMs: 1000, shutdownTimeoutMs: 2000, idleMs: 0, ...timing },
  });
  t.after(async () => {
    await host.stopAll();
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const descriptor = host.add({ id: ID, version: "0.1.0", dir: PY_DIR, runtime: { type: "python", entry: "main.py" }, permissions: { network: { mode: "gateway", hosts: ["api.fake.test"] } }, config: { answer: 42 } });
  return { host, events, descriptor };
}

function discover(host, settings, { taskId = "task-1", resume, onRecords, ...options } = {}) {
  const batches = [];
  const params = { namespace: "fake", region: REGION, settings, taskId, ...(resume !== undefined ? { resume: { cursor: resume } } : {}) };
  const call = host.call(ID, "source.discover", params, {
    ...options,
    onRecords: async (batch) => {
      batches.push(batch);
      return onRecords?.(batch);
    },
  });
  return { call, batches };
}

test("Python: the handshake and a plain call", async (t) => {
  const { host } = makeHost(t);
  const result = await host.call(ID, "source.parseIds", { namespace: "fake", text: "fake-000001\nnope" });
  assert.deepEqual(result, { ids: ["fake-000001"], invalid: [{ line: 2, source: "nope", reason: "not a fake-source ID" }] });
  assert.deepEqual(host.supervisor(ID).initializeResult, {
    protocolVersion: "1.0", capabilities: { fake: true, runtime: "python", scopedEgress: true },
  });
});

test("Python: records stream in protocol batches, identical to the Node.js fake-source, with cursors on the last batch", async (t) => {
  const { host } = makeHost(t);
  const closed = new Promise((done) => host.once("streamClosed", done));
  const { call, batches } = discover(host, { count: 2600, batchSize: 2500 }, { resume: "100", onRecords: () => sleep(5) });
  assert.deepEqual(await call, { summary: { records: 2500, completeness: "complete" } });
  assert.deepEqual(batches.map((batch) => [batch.batch, batch.records.length, batch.cursor]), [[1, 1000, "100"], [2, 1000, "100"], [3, 500, "2600"]]);
  const records = batches.flatMap((batch) => batch.records);
  assert.deepEqual(records[0], fakeRecord(100, REGION));
  assert.deepEqual(records.at(-1), fakeRecord(2599, REGION));
  assert.ok((await closed).maxUnacked <= 4);
});

test("Python: cancellation cancels the handler and is answered quickly", async (t) => {
  const { host } = makeHost(t);
  await host.call(ID, "source.parseIds", { namespace: "fake", text: "" });
  const controller = new AbortController();
  const call = host.call(ID, "command.run", { id: "fake.sleep", arguments: { ms: 10_000 } }, { signal: controller.signal });
  await sleep(200);
  const started = Date.now();
  controller.abort();
  await assert.rejects(call, (error) => error.category === "cancelled");
  assert.ok(Date.now() - started < 1000, `cancelled after ${Date.now() - started} ms`);
  assert.equal(host.state(ID), "ready");
});

test("Python: a handler that ignores cancellation is cut off by the kernel", async (t) => {
  const { host, events } = makeHost(t, { timing: { cancelWithinMs: 300 } });
  await host.call(ID, "source.parseIds", { namespace: "fake", text: "" });
  const controller = new AbortController();
  const call = host.call(ID, "command.run", { id: "fake.sleep", arguments: { ms: 3000, ignoreCancel: true } }, { signal: controller.signal });
  await sleep(200);
  controller.abort();
  await assert.rejects(call, (error) => error.category === "cancelled");
  assert.ok(events.some((event) => event.event === "plugin.cancel_timeout"));
});

test("Python: PluginError keeps its category and hints; unknown methods are unsupported", async (t) => {
  const { host } = makeHost(t);
  await assert.rejects(discover(host, { count: 100, batchSize: 10, failAt: 30 }).call, (error) =>
    error.category === "network" && error.data.code === "fake_failure" && error.data.retryable === true && error.data.retryAfterMs === 10);
  await assert.rejects(host.call(ID, "source.estimate", { namespace: "fake", region: REGION, settings: {} }), (error) => error.category === "unsupported");
});

test("Python: print, sys.stdout and writes to fd 1 go to the plugin log, not the protocol", async (t) => {
  const { host, events } = makeHost(t);
  assert.deepEqual(await host.call(ID, "command.run", { id: "fake.stdout", arguments: {} }), { wrote: true });
  await sleep(200);
  const lines = events.filter((event) => event.event === "plugin.stderr").map((event) => event.line);
  for (const expected of ["print from fake-source-py", "sys.stdout from fake-source-py", "fd 1 from fake-source-py"]) {
    assert.ok(lines.includes(expected), `${expected} missing from ${lines.join(" | ")}`);
  }
});

test("Python: the environment is minimal and UTF-8, and kernel requests work", async (t) => {
  const saved = process.env.MAPILLARY_ACCESS_TOKEN;
  process.env.MAPILLARY_ACCESS_TOKEN = "secret-token";
  t.after(() => {
    if (saved === undefined) delete process.env.MAPILLARY_ACCESS_TOKEN;
    else process.env.MAPILLARY_ACCESS_TOKEN = saved;
  });
  const { host, descriptor } = makeHost(t);
  const { env, plugin } = await host.call(ID, "command.run", { id: "fake.env", arguments: {} });
  assert.equal(env.MAPILLARY_ACCESS_TOKEN, undefined);
  assert.equal(env.PYTHONUTF8, "1");
  assert.equal(env.PANOONE_PLUGIN_ID, ID);
  assert.deepEqual(plugin.config, { answer: 42 });
  const storage = await host.call(ID, "command.run", { id: "fake.kernel", arguments: { method: "kernel.storage.path", params: { scope: "cache" } } });
  assert.equal(storage.result.path, descriptor.paths.cache);
  const unsupported = await host.call(ID, "command.run", { id: "fake.kernel", arguments: { method: "kernel.checkpoint.get", params: { taskId: "t", key: "k" } } });
  assert.equal(unsupported.result.error.category, "unsupported");
});

test("Python: HTTP through the egress gateway with an injected secret", async (t) => {
  const upstream = createServer((req, res) => res.end(JSON.stringify({ url: req.url, authorization: req.headers.authorization ?? null })));
  await new Promise((done) => upstream.listen(0, "127.0.0.1", done));
  const gateway = new EgressGateway({ fixtureOrigin: `http://127.0.0.1:${upstream.address().port}` });
  await gateway.start();
  t.after(async () => {
    await gateway.stop();
    upstream.closeAllConnections();
    upstream.close();
  });
  await gateway.register(ID, { hosts: ["api.fake.test"], inject: ["apiKey"], maxConcurrency: 8, rates: {} }, { apiKey: "py-secret" });
  const { host } = makeHost(t, { extraEnv: () => gateway.environment(ID) });
  const result = await host.call(ID, "command.run", { id: "fake.fetch", arguments: { url: "https://api.fake.test/x?y=1", inject: { Authorization: "Key {{apiKey}}" } } });
  assert.deepEqual({ status: result.status, body: JSON.parse(result.body) }, { status: 200, body: { url: "/api.fake.test/x?y=1", authorization: "Key py-secret" } });
  await assert.rejects(host.call(ID, "command.run", { id: "fake.fetch", arguments: { url: "https://evil.test/" } }), (error) => error.category === "forbidden");
});

test("Python: a crash fails the call and the next call restarts the plugin", async (t) => {
  const { host } = makeHost(t);
  await host.call(ID, "source.parseIds", { namespace: "fake", text: "" });
  await assert.rejects(host.call(ID, "command.run", { id: "fake.crash", arguments: {} }), (error) => error.data.code === "plugin_crashed");
  await host.call(ID, "source.parseIds", { namespace: "fake", text: "" });
  assert.equal(host.state(ID), "ready");
});
