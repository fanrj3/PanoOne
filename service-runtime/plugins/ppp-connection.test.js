import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";

import { PluginCallError, PppConnection } from "./ppp-connection.js";

function pair(options = {}) {
  const fromPlugin = new PassThrough();
  const toPlugin = new PassThrough();
  const connection = new PppConnection({ input: fromPlugin, output: toPlugin, ...options });
  const sent = [];
  let pending = "";
  toPlugin.setEncoding("utf8");
  toPlugin.on("data", (text) => {
    pending += text;
    let newline = pending.indexOf("\n");
    while (newline !== -1) {
      sent.push(JSON.parse(pending.slice(0, newline)));
      pending = pending.slice(newline + 1);
      newline = pending.indexOf("\n");
    }
  });
  const reply = (message) => fromPlugin.write(`${JSON.stringify(message)}\n`);
  const next = async () => {
    while (!sent.length) await new Promise((resolve) => setImmediate(resolve));
    return sent.shift();
  };
  return { connection, fromPlugin, reply, next, sent };
}

test("a request resolves with the plugin's result", async () => {
  const { connection, reply, next } = pair();
  const call = connection.request("source.parseIds", { namespace: "fake", text: "x" });
  const message = await next();
  assert.deepEqual(message, { jsonrpc: "2.0", id: 1, method: "source.parseIds", params: { namespace: "fake", text: "x" } });
  reply({ jsonrpc: "2.0", id: 1, result: { ids: ["x"], invalid: [] } });
  assert.deepEqual(await call, { ids: ["x"], invalid: [] });
});

test("an error response keeps a known category and replaces an unknown one", async () => {
  const { connection, reply, next } = pair();
  const first = connection.request("a", null);
  const second = connection.request("b", null);
  await next();
  await next();
  reply({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "slow down", data: { category: "rate_limited", retryAfterMs: 5 } } });
  reply({ jsonrpc: "2.0", id: 2, error: { code: -32000, message: "odd", data: { category: "made_up" } } });
  await assert.rejects(first, (error) => error instanceof PluginCallError && error.category === "rate_limited" && error.data.retryAfterMs === 5);
  await assert.rejects(second, (error) => error.category === "plugin_error");
});

test("progress reaches the call whose ID is the token", async () => {
  const { connection, reply, next } = pair();
  const seen = [];
  const call = connection.request("source.discover", {}, { onProgress: (value) => seen.push(value) });
  await next();
  reply({ jsonrpc: "2.0", method: "$/progress", params: { token: 1, value: { stage: "discover", done: 3, unit: "records" } } });
  reply({ jsonrpc: "2.0", id: 1, result: null });
  await call;
  assert.deepEqual(seen, [{ stage: "discover", done: 3, unit: "records" }]);
});

test("cancelling sends $/cancelRequest and fails with category cancelled", async () => {
  const { connection, reply, next } = pair();
  const controller = new AbortController();
  const call = connection.request("slow", null, { signal: controller.signal });
  await next();
  controller.abort();
  assert.deepEqual(await next(), { jsonrpc: "2.0", method: "$/cancelRequest", params: { id: 1 } });
  reply({ jsonrpc: "2.0", id: 1, error: { code: -32800, message: "cancelled", data: { category: "cancelled" } } });
  await assert.rejects(call, (error) => error.category === "cancelled");
});

test("a cancelled call the plugin never answers fails after cancelWithinMs, and a late answer is ignored", async () => {
  const { connection, reply, next } = pair({ cancelWithinMs: 40 });
  const timeouts = [];
  const violations = [];
  connection.on("cancelTimeout", (detail) => timeouts.push(detail));
  connection.on("protocolError", (detail) => violations.push(detail));
  const controller = new AbortController();
  const started = Date.now();
  const call = connection.request("stubborn", null, { signal: controller.signal });
  await next();
  controller.abort();
  await assert.rejects(call, (error) => error.category === "cancelled");
  assert.ok(Date.now() - started >= 35);
  assert.deepEqual(timeouts, [{ id: 1, method: "stubborn" }]);
  reply({ jsonrpc: "2.0", id: 1, result: "late" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(violations, []);
  assert.equal(connection.closed, false);
});

test("timeoutMs fails the call with a retryable timeout", async () => {
  const { connection } = pair({ cancelWithinMs: 20 });
  await assert.rejects(connection.request("slow", null, { timeoutMs: 20 }), (error) => error.category === "timeout" && error.data.retryable === true);
});

test("a line that is not JSON closes the connection and fails pending calls", async () => {
  const { connection, fromPlugin, next } = pair();
  const violations = [];
  connection.on("protocolError", (detail) => violations.push(detail.reason));
  const call = connection.request("a", null);
  await next();
  fromPlugin.write("hello\n");
  await assert.rejects(call, (error) => error.data.code === "protocol_error");
  assert.deepEqual(violations, ["malformed_json"]);
  assert.equal(connection.closed, true);
  await assert.rejects(connection.request("b", null), (error) => error.data.code === "connection_closed");
});

test("a line over the size limit is a protocol violation, with or without its line end", async () => {
  for (const ending of ["\n", ""]) {
    const { connection, fromPlugin } = pair({ maxLineBytes: 100 });
    const violations = [];
    connection.on("protocolError", (detail) => violations.push(detail.reason));
    fromPlugin.write(`${"x".repeat(150)}${ending}`);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(violations, ["message_too_large"]);
  }
});

test("messages split across chunks and CRLF line ends are read", async () => {
  const { connection, fromPlugin, next } = pair();
  const call = connection.request("a", null);
  await next();
  const text = `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: "é" } })}\r\n`;
  const bytes = Buffer.from(text);
  for (let index = 0; index < bytes.length; index += 3) fromPlugin.write(bytes.subarray(index, index + 3));
  assert.deepEqual(await call, { ok: "é" });
});

test("a response to a request the kernel never sent is a protocol violation", async () => {
  const { connection, reply } = pair();
  const violations = [];
  connection.on("protocolError", (detail) => violations.push(detail.reason));
  reply({ jsonrpc: "2.0", id: 42, result: null });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(violations, ["unknown_response"]);
});

test("plugin requests reach their handler; unknown methods are unsupported; cancellation aborts the handler", async () => {
  const { connection, reply, next } = pair();
  let aborted = false;
  connection.onRequest("kernel.storage.path", (params) => ({ path: `/x/${params.scope}` }));
  connection.onRequest("kernel.fail", () => {
    throw new PluginCallError("nope", { category: "forbidden", code: "denied" });
  });
  connection.onRequest("kernel.wait", (params, { signal }) => new Promise((resolve) => signal.addEventListener("abort", () => {
    aborted = true;
    resolve(null);
  })));
  reply({ jsonrpc: "2.0", id: "p1", method: "kernel.storage.path", params: { scope: "cache" } });
  assert.deepEqual(await next(), { jsonrpc: "2.0", id: "p1", result: { path: "/x/cache" } });
  reply({ jsonrpc: "2.0", id: "p2", method: "kernel.nothing", params: null });
  const unknown = await next();
  assert.equal(unknown.error.code, -32601);
  assert.equal(unknown.error.data.category, "unsupported");
  reply({ jsonrpc: "2.0", id: "p3", method: "kernel.fail", params: null });
  assert.deepEqual((await next()).error.data, { category: "forbidden", code: "denied" });
  reply({ jsonrpc: "2.0", id: "p4", method: "kernel.wait", params: null });
  reply({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id: "p4" } });
  assert.deepEqual(await next(), { jsonrpc: "2.0", id: "p4", result: null });
  assert.equal(aborted, true);
});

test("the end of input closes the connection, or is reported when closeOnEnd is off", async () => {
  const closing = pair();
  const call = closing.connection.request("a", null);
  await closing.next();
  closing.fromPlugin.end();
  await assert.rejects(call, (error) => error.data.code === "output_closed");

  const reporting = pair({ closeOnEnd: false });
  const ended = new Promise((resolve) => reporting.connection.once("inputEnd", resolve));
  reporting.fromPlugin.end();
  await ended;
  assert.equal(reporting.connection.closed, false);
});
