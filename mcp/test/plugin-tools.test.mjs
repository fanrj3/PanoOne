// Plugin tools without a service: MCP names, what is left out, and the token
// read again after a 401. scripts/tests/mcp-plugin-tools.test.mjs covers the
// real service and process.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginToolCatalog, kernelDir, mcpToolName, mcpTokenPath } from "../src/plugin-tools.mjs";

test("plugin tool names become <namespace>__<tool>; names no client accepts are refused", () => {
  assert.equal(mcpToolName("fake.echo"), "fake__echo");
  assert.equal(mcpToolName("mapillary.sequence_lookup"), "mapillary__sequence_lookup");
  assert.equal(mcpToolName("plain-name"), "plain-name");
  assert.equal(mcpToolName("has space"), null);
  assert.equal(mcpToolName("x".repeat(65)), null);
  assert.equal(mcpToolName(7), null);
});

test("the token file is the service's, per port, in the kernel directory", () => {
  assert.equal(kernelDir({ PANOONE_KERNEL_DIR: "/k" }, "linux"), "/k");
  assert.equal(mcpTokenPath("http://127.0.0.1:18787", { PANOONE_KERNEL_DIR: "/k" }, "linux"), join("/k", "tokens", "18787", "mcp.token"));
  assert.equal(mcpTokenPath("http://localhost", { PANOONE_KERNEL_DIR: "/k" }, "linux"), join("/k", "tokens", "80", "mcp.token"));
});

function fixture(t, routes) {
  const dir = mkdtempSync(join(tmpdir(), "panoon-mcp-plugin-tools-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tokenFile = mcpTokenPath("http://127.0.0.1:9999", { PANOONE_KERNEL_DIR: dir });
  mkdirSync(join(dir, "tokens", "9999"), { recursive: true });
  const seen = [];
  const logs = [];
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    seen.push({ path, token: init.headers.authorization });
    const [status, body] = await routes(path, init);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  const catalog = new PluginToolCatalog({
    base: "http://127.0.0.1:9999",
    env: { PANOONE_KERNEL_DIR: dir },
    fetchImpl,
    reserved: ["panoon_status"],
    log: (level, message) => logs.push([level, message]),
  });
  return { catalog, seen, logs, setToken: (token) => writeFileSync(tokenFile, `${token}\n`) };
}

test("reserved, colliding and non-object tools are left out with one warning each", async (t) => {
  const tools = [
    { name: "fake.echo", pluginId: "a", inputSchema: { type: "object" } },
    { name: "panoon_status", pluginId: "a", inputSchema: { type: "object" } },
    { name: "panoone_discover", pluginId: "a", inputSchema: { type: "object" } },
    { name: "fake__echo", pluginId: "b", inputSchema: { type: "object" } },
    { name: "fake.array", pluginId: "a", inputSchema: { type: "array" } },
    { name: "bad name", pluginId: "a" },
  ];
  const { catalog, logs, setToken } = fixture(t, async () => [200, { tools }]);
  setToken("t1");
  assert.equal(await catalog.refresh(), true);
  assert.deepEqual([...catalog.tools.keys()], ["fake__echo"]);
  assert.equal(catalog.tools.get("fake__echo").pluginId, "a");
  await catalog.refresh();
  assert.equal(logs.filter(([level]) => level === "warn").length, 5);
});

test("a refresh without a token or service lists nothing; a 401 reads the token again", async (t) => {
  let accepted = "t2";
  const { catalog, seen, setToken } = fixture(t, async (path, init) => {
    if (init.headers.authorization !== `Bearer ${accepted}`) return [401, { error: { code: "unauthorized", message: "no" } }];
    if (path === "/v2/tools") return [200, { tools: [{ name: "fake.echo", pluginId: "a", description: "Echo", inputSchema: { type: "object" } }] }];
    return [200, { content: [{ type: "text", text: "{}" }], structuredContent: { ok: true } }];
  });
  let changes = 0;
  catalog.on("change", () => { changes += 1; });
  assert.equal(await catalog.refresh(), false);
  assert.equal(catalog.tools.size, 0);

  setToken("t1");
  assert.equal(await catalog.refresh(), false);
  setToken("t2");
  assert.equal(await catalog.refresh(), true);
  assert.equal(changes, 1);
  assert.deepEqual((await catalog.call("fake__echo", { a: 1 })).structuredContent, { ok: true });

  // The service restarted with a new token: the next request reads it again.
  accepted = "t3";
  setToken("t3");
  assert.deepEqual((await catalog.call("fake__echo", {})).structuredContent, { ok: true });
  assert.deepEqual(seen.slice(-2).map((request) => request.token), ["Bearer t2", "Bearer t3"]);
  await assert.rejects(catalog.call("fake__nothing", {}), { code: "NOT_FOUND" });
});

test("plugin call failures keep the service's code and category", async (t) => {
  const { catalog, setToken } = fixture(t, async (path) => path === "/v2/tools"
    ? [200, { tools: [{ name: "fake.echo", pluginId: "a", inputSchema: { type: "object" } }] }]
    : [429, { error: { code: "rate_limited", category: "rate_limited", message: "slow down", retryAfterMs: 1500 } }]);
  setToken("t1");
  await catalog.refresh();
  await assert.rejects(catalog.call("fake__echo", {}), (error) => {
    assert.equal(error.code, "RATE_LIMITED");
    assert.equal(error.retryable, true);
    assert.equal(error.retryAfterMs, 1500);
    assert.deepEqual(error.data, { pluginError: { code: "rate_limited", category: "rate_limited" } });
    return true;
  });
});
