// /v2/plugins: installs wait for a person; MCP clients may ask but not accept (design §11.4, §16.2).
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildPackage } from "../../scripts/fixtures/plugins/install-fixtures.mjs";
import { listenOnFetchablePort } from "../listen-support.mjs";
import { createServer } from "../server.js";
import { createKernelService } from "./kernel-api.js";

async function service(t, { pluginsDir = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "panoone-v2-plugins-"));
  const kernel = createKernelService({ configDir: join(root, "config") });
  const server = createServer({
    areaJobStateFile: join(root, "area.json"),
    distributedStateFile: join(root, "jobs.json"),
    bundledPluginsDir: join(root, "bundled-fixture"),
    kernel,
    ...(pluginsDir ? { pluginsDir: join(root, "plugins") } : {}),
  });
  const port = await listenOnFetchablePort(server);
  t.after(async () => {
    await server.shutdownAreaJobs();
    await server.shutdownPlugins();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  const call = async (path, { token, method = "GET", body } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
  };
  return { root, kernel, call };
}

test("an MCP client asks for an install, which waits until a person accepts it", async (t) => {
  const { root, kernel, call } = await service(t);
  const { file } = await buildPackage(root);
  const asked = await call("/v2/plugins/installs", { token: kernel.tokens.mcp, method: "POST", body: { source: file } });
  assert.equal(asked.status, 201);
  assert.equal(asked.body.status, "confirmation_required");
  assert.deepEqual(asked.body.origin, { kind: "mcp", label: "panoone mcp" });
  assert.equal(asked.body.warning.plugin.id, "test.fake-source");

  assert.equal((await call(`/v2/plugins/installs/${asked.body.id}/accept`, { token: kernel.tokens.mcp, method: "POST" })).status, 403);
  assert.deepEqual((await call("/v2/plugins", { token: kernel.tokens.mcp })).body.plugins, []);
  assert.deepEqual((await call("/v2/plugins/installs?state=pending", { token: kernel.tokens.cli })).body.installs.map((install) => install.id), [asked.body.id]);

  const accepted = await call(`/v2/plugins/installs/${asked.body.id}/accept`, { token: kernel.tokens.cli, method: "POST" });
  assert.deepEqual([accepted.status, accepted.body.state, accepted.body.decidedBy], [200, "installed", "cli"]);
  assert.deepEqual((await call("/v2/plugins", { token: kernel.tokens.mcp })).body.plugins.map((plugin) => plugin.version), ["0.1.0"]);

  assert.equal((await call("/v2/plugins/test.fake-source", { token: kernel.tokens.mcp, method: "DELETE" })).status, 403);
  assert.deepEqual((await call("/v2/plugins/test.fake-source", { token: kernel.tokens.cli, method: "DELETE" })).body, { id: "test.fake-source", removed: ["0.1.0"] });
});

test("only plugin managers can override the plugin request's network route", async t => {
  const { kernel, call } = await service(t);
  const body = { source: "github:owner/repo", proxyUrl: "invalid" };
  const send = token => call("/v2/plugins/installs", { token, method: "POST", body });
  assert.equal((await send(kernel.tokens.mcp)).status, 403);
  const failed = await send(kernel.tokens.cli);
  assert.deepEqual([failed.status, failed.body.error.code], [400, "invalid_proxy"]);
});

test("install errors carry their code and problems; a service without a plugin directory says so", async (t) => {
  const { kernel, call } = await service(t);
  const bad = await call("/v2/plugins/installs", { token: kernel.tokens.cli, method: "POST", body: { source: "relative.panoplugin" } });
  assert.deepEqual([bad.status, bad.body.error.code], [400, "invalid_source"]);
  assert.equal((await call("/v2/plugins/installs", { token: "pko_cli_unknown-token-with-enough-length", method: "POST", body: { source: "x" } })).status, 401);

  const none = await service(t, { pluginsDir: false });
  assert.deepEqual((await none.call("/v2/plugins", { token: none.kernel.tokens.cli })).body.error.code, "plugins_unavailable");
});
