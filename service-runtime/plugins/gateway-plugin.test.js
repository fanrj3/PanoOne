// A plugin's HTTP through the egress gateway, end to end: fake-source calls
// egressFetch in @panoone/sdk, the plugin manager registers it with the
// gateway, and the plugin host gives its process the gateway URL and token.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { request } from "undici";

import { EgressGateway } from "./egress-gateway.js";
import { PluginHost } from "./plugin-host.js";
import { PluginManager } from "./plugin-manager.js";
import { readPluginPackage } from "./plugin-package.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const FAKE_DIR = join(ROOT, "scripts", "fixtures", "plugins", "fake-source");
const FAKE = "test.fake-source";

async function setup(t) {
  const upstream = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ url: req.url, authorization: req.headers.authorization ?? null }));
  });
  await new Promise((done) => upstream.listen(0, "127.0.0.1", done));
  const gateway = new EgressGateway({ fixtureOrigin: `http://127.0.0.1:${upstream.address().port}` });
  await gateway.start();
  const stateDir = mkdtempSync(join(tmpdir(), "panoone-gateway-plugin-"));
  let manager;
  const host = new PluginHost({ stateDir, kernelVersion: "0.7.0-test", extraEnv: (descriptor) => manager.environment(descriptor), timing: { idleMs: 0, backoffBaseMs: 20 } });
  manager = new PluginManager({ host, gateway, kernelVersion: "0.7.0-test", secrets: (pluginId, ids) => Object.fromEntries(ids.map((id) => [id, `${id}-value`])) });
  t.after(async () => {
    await manager.shutdown();
    await gateway.stop();
    upstream.closeAllConnections();
    upstream.close();
    rmSync(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await manager.addPackage(await readPluginPackage(FAKE_DIR, { bundled: true }));
  await manager.setProfile([{ id: "fake", plugin: FAKE, version: "*", config: {}, disabled: false }]);
  const fetch = (args) => manager.call(FAKE, "command.run", { id: "fake.fetch", arguments: args });
  return { gateway, manager, fetch };
}

test("a plugin reaches an allowed host through the gateway, with a declared secret injected", async (t) => {
  const { fetch } = await setup(t);
  const result = await fetch({ url: "https://api.fake.test/items?limit=2", inject: { Authorization: "Bearer {{apiKey}}" } });
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse(result.body), { url: "/api.fake.test/items?limit=2", authorization: "Bearer apiKey-value" });
  const wildcard = await fetch({ url: "https://tiles.cdn.fake.test/1/2/3.mvt", direct: true });
  assert.equal(JSON.parse(wildcard.body).url, "/tiles.cdn.fake.test/1/2/3.mvt");
});

test("gateway refusals reach the plugin as errors with their category", async (t) => {
  const { fetch } = await setup(t);
  await assert.rejects(fetch({ url: "https://evil.test/" }), (error) => error.category === "forbidden" && error.data.code === "host_not_allowed");
  await assert.rejects(fetch({ url: "https://api.fake.test/", inject: { Authorization: "{{otherKey}}" } }), (error) => error.category === "forbidden" && error.data.code === "secret_not_declared");
});

test("each process gets its own token, and disabling the plugin revokes it", async (t) => {
  const { gateway, manager } = await setup(t);
  const { env } = await manager.call(FAKE, "command.run", { id: "fake.env", arguments: {} });
  assert.equal(env.PANOONE_EGRESS_URL, gateway.url);
  assert.match(env.PANOONE_EGRESS_TOKEN, /^[0-9a-f]{64}$/);
  const probe = async () => (await request(gateway.url, { headers: { "x-panoone-token": env.PANOONE_EGRESS_TOKEN, "x-panoone-target": "https://api.fake.test/" } })).statusCode;
  assert.equal(await probe(), 200);
  await manager.disable(FAKE);
  assert.equal(await probe(), 401);
});

test("environment() gives direct-mode plugins the proxy settings and others nothing", () => {
  const manager = new PluginManager({ host: { on() {} }, kernelVersion: "0.7.0", network: { proxyUrl: "http://proxy.lan:8080", noProxy: "*.lan" } });
  assert.deepEqual(manager.environment({ id: "p.direct", permissions: { network: { mode: "direct", hosts: [] } } }), { HTTPS_PROXY: "http://proxy.lan:8080", HTTP_PROXY: "http://proxy.lan:8080", NO_PROXY: "*.lan" });
  assert.deepEqual(manager.environment({ id: "p.offline", permissions: {} }), {});
  assert.deepEqual(manager.environment({ id: "p.gateway", permissions: { network: { mode: "gateway", hosts: [] } } }), {});
});
