import assert from "node:assert/strict";
import test, { after } from "node:test";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname, basename } from "node:path";
import { randomBytes } from "node:crypto";
import { listenOnFetchablePort } from "./listen-support.mjs";
import { initializeLogging } from "./observability/logger.js";

// Every server uses an empty private checkpoint and one isolated test logger.
// No native owner, installed service, Agent, or download is invoked.
const root = await mkdtemp(join(tmpdir(), "panoone-runtime-shutdown-test-"));
const logger = initializeLogging({ root: join(root, "diagnostics") });
await logger.ready;
const { createServer } = await import("./server.js");
let sequence = 0;
after(async () => {
  await logger.close();
  const absolute = resolve(root);
  assert.equal(dirname(absolute), resolve(tmpdir()));
  assert(basename(absolute).startsWith("panoone-runtime-shutdown-test-"));
  await rm(absolute, { recursive: true, force: true });
});

async function fixture(t, options = {}) {
  const directory = join(root, `server-${++sequence}`);
  await mkdir(directory);
  const token = randomBytes(32).toString("hex");
  let callbacks = 0, finished = false, callbackBeforeFinish = false;
  const server = createServer({
    areaJobStateFile: join(directory, "queue.json"),
    distributedStateFile: join(directory, "distributed.json"),
    distributedInputDir: join(directory, "inputs"),
    distributedPairingCode: "ISOLATED-SHUTDOWN-TEST",
    shutdownToken: token,
    onRuntimeShutdown: () => { callbacks++; if (!finished) callbackBeforeFinish = true; },
    ...options,
  });
  server.prependListener("request", (request, response) => {
    if (request.url === "/v1/runtime/shutdown") response.once("finish", () => { finished = true; });
  });
  const port = await listenOnFetchablePort(server);
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await server.shutdownAreaJobs();
    server.closeAllConnections();
    await new Promise((done, reject) => server.close(error => error ? reject(error) : done()));
  });
  const health = await fetch(`${base}/health`, { signal: AbortSignal.timeout(5000) });
  assert.equal(health.status, 200);
  const identity = (await health.json()).runtime;
  assert.equal(typeof identity.instanceId, "string");
  const headers = { "x-panoon-shutdown-token": token, "x-panoon-runtime-instance": identity.instanceId };
  const send = (extra = {}) => fetch(`${base}/v1/runtime/shutdown`, { method: "POST", headers, signal: AbortSignal.timeout(5000), ...extra });
  return { server, base, token, headers, identity, send, calls: () => callbacks, beforeFinish: () => callbackBeforeFinish };
}

test("runtime shutdown requires both the private token and an enabled owner callback", async t => {
  for (const options of [{ shutdownToken: "" }, { onRuntimeShutdown: undefined }, { shutdownToken: "", onRuntimeShutdown: undefined }]) {
    const f = await fixture(t, options);
    const response = await f.send();
    assert.equal(response.status, 404);
    await response.arrayBuffer();
    assert.equal(f.calls(), 0);
  }
});

test("enabled runtime shutdown accepts POST only and advertises the allowed method", async t => {
  const f = await fixture(t);
  for (const method of ["GET", "PUT", "DELETE"]) {
    const response = await f.send({ method });
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get("allow"), "POST");
    await response.arrayBuffer();
  }
  assert.equal(f.calls(), 0);
});

test("missing, wrong-length and same-length incorrect tokens cannot request shutdown", async t => {
  const f = await fixture(t);
  const incorrect = (f.token[0] === "a" ? "b" : "a") + f.token.slice(1);
  for (const value of [undefined, "", "short", f.token + "x", incorrect]) {
    const headers = { ...f.headers };
    if (value === undefined) delete headers["x-panoon-shutdown-token"];
    else headers["x-panoon-shutdown-token"] = value;
    const response = await f.send({ headers });
    assert.equal(response.status, 403);
    await response.arrayBuffer();
  }
  assert.equal(f.calls(), 0);
  assert.equal((await fetch(`${f.base}/health`)).status, 200);
});

test("a token for a different runtime instance or an absent instance is rejected", async t => {
  const f = await fixture(t);
  for (const instance of [undefined, "", "another-runtime-instance"]) {
    const headers = { ...f.headers };
    if (instance === undefined) delete headers["x-panoon-runtime-instance"];
    else headers["x-panoon-runtime-instance"] = instance;
    const response = await f.send({ headers });
    assert.equal(response.status, 403);
    await response.arrayBuffer();
  }
  assert.equal(f.calls(), 0);
});

test("nonloopback requests stay forbidden even with valid owner credentials and a spoofed forwarded address", async t => {
  let local = true;
  const f = await fixture(t, { isLoopbackRequest: () => local });
  local = false;
  const response = await f.send({ headers: { ...f.headers, "x-forwarded-for": "127.0.0.1" } });
  assert.equal(response.status, 403);
  await response.arrayBuffer();
  assert.equal(f.calls(), 0);
});

test("a verified owner receives an accepted response before the shutdown callback runs", async t => {
  const f = await fixture(t);
  const response = await f.send();
  assert.equal(response.status, 202);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { accepted: true });
  await new Promise(done => setImmediate(done));
  assert.equal(f.calls(), 1);
  assert.equal(f.beforeFinish(), false);
});

test("repeated and concurrent valid requests remain idempotent for one server", async t => {
  const f = await fixture(t);
  const responses = await Promise.all(Array.from({ length: 5 }, () => f.send()));
  for (const response of responses) {
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { accepted: true });
  }
  const again = await f.send();
  assert.equal(again.status, 202);
  await again.arrayBuffer();
  await new Promise(done => setImmediate(done));
  assert.equal(f.calls(), 1);
  assert.equal(f.beforeFinish(), false);
});

test("public health and version metadata never disclose the shutdown token", async t => {
  const f = await fixture(t);
  for (const route of ["/health", "/version"]) {
    const response = await fetch(f.base + route, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.equal(text.includes(f.token), false);
    assert.equal(text.includes("shutdownToken"), false);
    assert.equal(text.includes("PANOON_SHUTDOWN_TOKEN"), false);
  }
  assert.equal(f.calls(), 0);
});
