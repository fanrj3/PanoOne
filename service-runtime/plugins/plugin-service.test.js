// The plugin host inside the service (design §7.3–§7.5, §11.1, §16.2): an
// installed plugin resolves, runs its tools through the Kernel API, stays
// disabled across restarts, follows the user's profile overlay, and drains
// before it is uninstalled.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { areaPanorama, atTile, gsvAreaRoutes } from "../../scripts/fixtures/cassettes/gsv-area.mjs";
import { startFixtureServer } from "../../scripts/fixtures/fixture-server.mjs";
import { buildPackage } from "../../scripts/fixtures/plugins/install-fixtures.mjs";
import { createKernelService } from "../kernel-api/kernel-api.js";
import { listenOnFetchablePort } from "../listen-support.mjs";
import { createServer } from "../server.js";
import { PluginInstaller } from "./plugin-installer.js";
import { installedEntryId, PluginService, userProfilePath } from "./plugin-service.js";

const FAKE = "test.fake-source";
const ENTRY = installedEntryId(FAKE);

async function until(check, { timeoutMs = 10_000, message = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${message}`);
    await sleep(25);
  }
}

/** A service on `root` with its plugin directory and config directory; several runs may share one root. */
async function service(t, root, { pluginsDir = true, env, bundledDir, fixtureOrigin } = {}) {
  const kernel = createKernelService({ configDir: join(root, "config") });
  const dir = join(root, "plugins");
  const installer = pluginsDir ? new PluginInstaller({ dir }) : null;
  const plugins = pluginsDir ? new PluginService({
    installer,
    stateDir: dir,
    configDir: kernel.configDir,
    env, bundledDir, fixtureOrigin,
    runtimes: { node: process.execPath },
    timing: { idleMs: 0, initializeTimeoutMs: 15_000, shutdownTimeoutMs: 2_000 },
  }) : null;
  const server = createServer({
    areaJobStateFile: join(root, "area.json"),
    distributedStateFile: join(root, "jobs.json"),
    kernel,
    ...(pluginsDir ? { pluginsDir: dir, pluginInstaller: installer, pluginService: plugins } : {}),
  });
  const port = await listenOnFetchablePort(server);
  let closed = null;
  const close = () => closed ??= (async () => {
    await plugins?.shutdown();
    await server.shutdownAreaJobs();
    await server.shutdownMetadataJobs();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  })();
  t.after(close);
  const call = async (path, { token = kernel.tokens.cli, method = "GET", body } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
  };
  const listed = async () => (await call("/v2/plugins")).body.plugins;
  return { kernel, installer, plugins, call, listed, close, dir };
}

async function install(svc, file) {
  const asked = await svc.call("/v2/plugins/installs", { method: "POST", body: { source: file } });
  assert.equal(asked.status, 201, JSON.stringify(asked.body));
  const accepted = await svc.call(`/v2/plugins/installs/${asked.body.id}/accept`, { method: "POST" });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
}

function tempRoot(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  return root;
}

test("declared plugin settings validate, take effect, and survive restart", { timeout: 30_000 }, async (t) => {
  const root = tempRoot(t, "panoone-plugin-settings-");
  const svc = await service(t, root);
  const { file } = await buildPackage(root, { vendorSdk: true });
  await install(svc, file);

  const path = `/v2/plugins/${FAKE}/settings`;
  const save = (revision, config) => svc.call(path, { method: "POST", body: { revision, config } });
  assert.equal((await svc.listed())[0].hasSettings, true);
  assert.equal((await svc.call(path, { token: svc.kernel.tokens.mcp })).status, 403);
  const { body: initial } = await svc.call(path);
  assert.equal(initial.properties.pageSize.maximum, 1000);
  assert.deepEqual(initial.config, {});
  const env = () => svc.plugins.manager.call(FAKE, "command.run", { id: "fake.env" });
  assert.deepEqual((await env()).plugin.config, {});

  const filePath = join(svc.kernel.configDir, "plugin-settings.json");
  const invalid = await save(initial.revision, { pageSize: 1001 });
  assert.deepEqual([invalid.status, invalid.body.error.code], [400, "config_invalid"]);
  assert.throws(() => readFileSync(filePath), { code: "ENOENT" });
  assert.deepEqual((await env()).plugin.config, {});
  const saved = await save(initial.revision, { pageSize: 50 });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(JSON.parse(readFileSync(filePath, "utf8")), { [FAKE]: { pageSize: 50 } });
  assert.deepEqual((await env()).plugin.config, { pageSize: 50 });
  assert.equal((await save(initial.revision, { pageSize: 20 })).status, 409);

  await svc.close();
  const restarted = await service(t, root);
  assert.deepEqual((await restarted.call(path)).body.config, { pageSize: 50 });
  const status = await restarted.call(`/v2/plugins/${FAKE}/disable`, { method: "POST", body: {} });
  assert.equal(status.body.plugins[0].hasSettings, undefined);
  assert.equal((await restarted.call(path)).status, 404);
  await restarted.call(`/v2/plugins/${FAKE}/enable`, { method: "POST", body: {} });
  assert.deepEqual((await restarted.call(path)).body.config, { pageSize: 50 });

  writeFileSync(filePath, JSON.stringify({ [FAKE]: { removedField: 1 } }));
  await restarted.plugins.reload();
  assert.equal((await restarted.listed())[0].state, "incompatible");
  const broken = (await restarted.call(path)).body;
  assert.equal(broken.needsRepair, true);
  assert.deepEqual(broken.config, {});
  const repaired = await restarted.call(path, { method: "POST", body: { revision: broken.revision, config: { pageSize: 50 } } });
  assert.equal(repaired.status, 200, JSON.stringify(repaired.body));
  assert.equal((await restarted.listed())[0].state, "resolved");

  const profile = userProfilePath(restarted.kernel.configDir);
  mkdirSync(join(restarted.kernel.configDir, "profiles"), { recursive: true });
  writeFileSync(profile, `- id: ${ENTRY}\n  config: { pageSize: 25 }\n`);
  await restarted.plugins.reload();
  const managed = (await restarted.call(path)).body;
  assert.equal(managed.readOnly, true);
  assert.deepEqual(managed.config, { pageSize: 25 });
  const rejected = await restarted.call(path, { method: "POST", body: { revision: managed.revision, config: {} } });
  assert.equal(rejected.body.error.code, "settings_profile_managed");
  assert.deepEqual(JSON.parse(readFileSync(filePath, "utf8")), { [FAKE]: { pageSize: 50 } });
});

test("GSV parses panorama IDs and map links through the Kernel API", { timeout: 20_000 }, async (t) => {
  const root = tempRoot(t, "panoone-gsv-parse-");
  const bundledDir = fileURLToPath(new URL("../../plugins/", import.meta.url));
  const fixture = await startFixtureServer({ routes: [] });
  t.after(() => fixture.close());
  const svc = await service(t, root, { bundledDir, fixtureOrigin: fixture.origin });
  const classic = "PvLFlhzF74MxJiSBxPUXKA";
  const classic2 = "-v3mDeKcLgBS5JjHm50SIw";
  const legacy = "CIHM0ogKEICAgID9wJ3K1AE";
  const reference = "AF1QipPA1234567890abcdefghijklmnop";
  const userAdded = "CAoSLEFGMVFpcE9vLXh0ZXN0IQ";
  const earth = "CAoSLEFGMVFpcE9vLXh0ZXN0MTIzNDU2";
  const payload = Buffer.from("\x00\x16" + earth + "\x10").toString("base64url");
  const invalid = ["https://maps.app.goo.gl/abc123", "not a panoid", "https://example.com/no-id-here"];
  const lines = [
    classic + "  " + classic2, legacy, reference,
    `https://www.google.com/maps/@0,0,3a/data=!3m6!1s${userAdded}!2e0`,
    `https://earth.google.com/web/@0,0,0a/data=${payload}`,
    `https://maps.google.com/?panoid=%50${classic.slice(1)}&hl=en`,
    `https://example.com/view?imagekey=${legacy}`, `https://istreetview.com/panoid:${earth}`,
    "", ...invalid,
  ];
  const parse = (text) => svc.call("/v2/sources/gsv/parse-ids", { method: "POST", body: { text } });
  try {
    const result = await parse(lines.join("\r\n"));
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(result.body, {
      ids: [classic, classic2, legacy, reference, userAdded, earth],
      invalid: invalid.map((source, index) => ({ line: 10 + index, source,
        reason: ["SHORTENED_URL_NOT_SUPPORTED", "INVALID_PANO_ID_TYPE", "INVALID_URL"][index] })),
      duplicates: 3,
    });
    assert.deepEqual((await parse(JSON.stringify({ unrelated: classic, uniquePanoIds: [legacy] }))).body,
      { ids: [legacy], invalid: [], duplicates: 0 });
    // CSV rows, repeats, and JSON fields that only look like IDs (as the 0.6.6 importer).
    assert.deepEqual((await parse(`name,panoid,note\nTokyo,${classic},ok\nBad,123,skip\n${classic}\n`)).body,
      { ids: [classic], invalid: [], duplicates: 1 });
    assert.deepEqual((await parse(JSON.stringify({ jobId: "area_msbv6m1b_1", successResults: [{ panoId: classic2 }],
      coverage: { strategy: "fast-geophoto", serverFeatureFlags: ["coverage-gap-classification-v1"] },
      input: { options: { searchType: "SVV_TILE_RPC_PHOTO" } } }))).body, { ids: [classic2], invalid: [], duplicates: 0 });
    assert.equal((await parse(null)).status, 400);
    assert.deepEqual(fixture.requests, []);
  } finally {
    await svc.close();
  }
});

test("GSV estimate returns the same tile and sample plans as the existing preview", { timeout: 45_000 }, async (t) => {
  const root = tempRoot(t, "panoone-gsv-estimate-");
  const bundledDir = fileURLToPath(new URL("../../plugins/", import.meta.url));
  const fixture = await startFixtureServer({ routes: [] });
  t.after(() => fixture.close());
  const svc = await service(t, root, { bundledDir, fixtureOrigin: fixture.origin });
  const region = { type: "Polygon", coordinates: [[[121.47, 31.23], [121.474, 31.23], [121.474, 31.233], [121.47, 31.233], [121.47, 31.23]]] };
  const path = "/v2/sources/gsv/estimate";
  try {
    assert.equal((await svc.call("/v2/sources/gsv")).body.capabilities.estimate, true);
    assert.equal((await svc.call(path, { method: "POST", body: { settings: [] } })).status, 400);
    for (const collectionMode of ["tile", "sample"]) {
      const settings = { collectionMode, collectionPlannerVersion: "gsv-collection-units-v2", samplingIntervalMeters: 100,
        ...(collectionMode === "sample" ? { radiusMultiplier: 2, searchRadiusMeters: 200, includeAdjacent: false } : {}) };
      const legacy = await svc.call("/v1/area/collection/plan", { method: "POST", body: { regionGeometry: region, ...settings } });
      assert.equal(legacy.status, 200, JSON.stringify(legacy.body));
      assert.ok(legacy.body.totalUnits > 0);
      const result = await svc.call(path, { method: "POST", body: { region, settings } });
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.deepEqual(result.body, { estimate: { requests: legacy.body.totalUnits, preview: legacy.body } });
    }
    const invalid = await svc.call(path, { method: "POST", body: { region, settings: { collectionMode: "unknown" } } });
    assert.deepEqual([invalid.status, invalid.body.error.code], [400, "invalid_collection_settings"]);
    assert.deepEqual(fixture.requests, []);
  } finally {
    await svc.close();
  }
});

test("GSV discovery imports available records and reports incomplete coverage", { timeout: 45_000 }, async (t) => {
  const root = tempRoot(t, "panoone-gsv-discovery-");
  const x = 109762;
  const y = 53556;
  const tiles = {};
  const fixture = await startFixtureServer({ routes: gsvAreaRoutes([
    areaPanorama("GsvWest000000000000000", { at: atTile(x + 0.5, y + 0.5) }),
    areaPanorama("GsvEast000000000000000", { at: atTile(x + 1.5, y + 0.5) }),
  ], { tiles }) });
  t.after(() => fixture.close());
  const bundledDir = fileURLToPath(new URL("../../plugins/", import.meta.url));
  const svc = await service(t, root, { bundledDir, fixtureOrigin: fixture.origin });
  const ring = [[0.2, 0.2], [1.8, 0.2], [1.8, 0.8], [0.2, 0.8], [0.2, 0.2]]
    .map(([dx, dy]) => atTile(x + dx, y + dy)).map(({ lng, lat }) => [lng, lat]);
  const region = { type: "Polygon", coordinates: [ring] };
  const discover = async (name, settings = {}) => {
    const { status, body } = await svc.call("/v2/sources/gsv/discover", {
      method: "POST", body: { region, settings, project: { parentDir: root, name } },
    });
    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.records, body.workspace.summary.count);
    assert.equal(body.records, body.result.summary.records);
    return body.result.summary;
  };
  try {
    assert.deepEqual(await discover("Complete"), { records: 2, completeness: "complete", failedLocations: 0 });
    assert.deepEqual(await discover("Truncated", { filters: { sampleSize: 1 } }),
      { records: 1, completeness: "truncated", failedLocations: 0 });
    tiles[`${x + 1},${y}`] = 500;
    assert.deepEqual(await discover("Partial"), { records: 1, completeness: "partial", failedLocations: 1 });
    assert.deepEqual(fixture.misses, []);
  } finally {
    await svc.close();
  }
});

test("Kernel reads manifest-declared environment credential status without activating the source", async (t) => {
  const root = tempRoot(t, "panoone-source-credentials-");
  const { file } = await buildPackage(root, { manifest(manifest) {
    manifest.credentials = [
      { id: "configured", kind: "token", label: { en: "Fixture token" }, env: "FAKE_SOURCE_TOKEN" },
      { id: "missing", kind: "apiKey", label: { en: "Other fixture key" }, env: "FAKE_MISSING_KEY" },
    ];
  } });
  const svc = await service(t, root, { env: { FAKE_SOURCE_TOKEN: "synthetic-credential-fixture" } });
  try {
    await install(svc, file);
    const base = "/v2/credentials/fake/";
    const read = { token: svc.kernel.tokens.mcp };
    const source = await svc.call("/v2/sources/fake", read);
    assert.deepEqual(source.body.credentials, [
      { id: "configured", kind: "token", label: { en: "Fixture token" }, env: "FAKE_SOURCE_TOKEN", check: false },
      { id: "missing", kind: "apiKey", label: { en: "Other fixture key" }, env: "FAKE_MISSING_KEY", check: false },
    ]);
    assert.equal((await svc.call(base + "configured", { token: "wrong-token" })).status, 401);
    assert.deepEqual(await svc.call(base + "configured", read), { status: 200, body: { status: "present" } });
    assert.deepEqual(await svc.call(base + "missing", read), { status: 200, body: { status: "absent" } });
    assert.equal((await svc.call(base + "unknown", read)).status, 404);
    const write = await svc.call(base + "configured", { method: "PUT", body: { value: "unused-fixture-value" } });
    assert.deepEqual([write.status, write.body.error.code], [501, "credential_store_read_only"]);
    assert.equal((await svc.call(base + "configured/check", { ...read, method: "POST" })).status, 501);
    assert.equal((await svc.listed())[0].state, "resolved");
    assert.equal((await svc.call(`/v2/plugins/${FAKE}/disable`, { method: "POST" })).status, 200);
    assert.equal((await svc.call(base + "configured", read)).status, 404);
  } finally {
    await svc.close();
  }
});

test("resolved acquisition carries the source package pin and declared hosts", async (t) => {
  const root = tempRoot(t, "panoone-source-acquisition-");
  const { file } = await buildPackage(root, { vendorSdk: true });
  const svc = await service(t, root);
  try {
    await install(svc, file);
    const result = await svc.plugins.resolveAcquisition("fake", {
      assets: [{ kind: "image" }],
      acquireSettings: {},
    });
    assert.equal(result.templates[0].fetch.strategy, "single");
    assert.equal(result.source.plugin, FAKE);
    assert.equal(result.source.namespace, "fake");
    assert.match(result.source.sha256, /^[a-f0-9]{64}$/);
    assert.ok(result.source.allowedHosts.includes("*.cdn.fake.test"));
    assert.equal(result.source.expiringUrls, false);
    await assert.rejects(svc.plugins.refreshAcquisition(result.source, ["fake:one"]),
      (error) => error.data.code === "refresh_unsupported");
    await assert.rejects(svc.plugins.refreshAcquisition({ ...result.source, sha256: "changed" }, ["fake:one"]),
      (error) => error.data.code === "source_package_changed");
    assert.deepEqual(await svc.plugins.runPostprocessor(`${FAKE}:fake-post`, ["input.jpg"], {}), { files: ["input.jpg"] });
  } finally {
    await svc.close();
  }
});

test("bundled plugins are listed, can be managed, and stay uninstalled after restart", async (t) => {
  const root = tempRoot(t, "panoone-bundled-lifecycle-");
  const bundledDir = fileURLToPath(new URL("../../plugins/", import.meta.url));
  const id = "panoone.gsv";
  const svc = await service(t, root, { bundledDir });
  const action = (name) => svc.call(`/v2/plugins/${id}/${name}`, { method: "POST" });
  try {
    const builtIn = (await svc.listed()).find((plugin) => plugin.id === id);
    assert.equal(builtIn.bundled, true);
    assert.equal(builtIn.displayName.en, "Google Street View");
    assert.equal(builtIn.state, "resolved");
    assert.ok(builtIn.contributions.some(({ point, name }) => point === "sources" && name === "gsv"));
    assert.equal((await svc.call(`/v2/plugins/${id}`, { token: svc.kernel.tokens.mcp, method: "DELETE" })).status, 403);
    const disabled = await action("disable");
    assert.equal(disabled.status, 200, JSON.stringify(disabled.body));
    assert.equal(disabled.body.plugins[0].state, "disabled");
    assert.equal((await svc.call("/v2/sources/gsv")).status, 404);

    const enabled = await action("enable");
    assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
    assert.equal(enabled.body.plugins[0].state, "resolved");
    assert.equal((await svc.call("/v2/sources/gsv")).status, 200);
    const before = readFileSync(join(bundledDir, id, "plugin.json"));
    const removed = await svc.call(`/v2/plugins/${id}?version=${builtIn.version}`, { method: "DELETE" });
    assert.deepEqual(removed, { status: 200, body: { id, removed: [builtIn.version] } });
    assert.equal((await svc.listed()).some((plugin) => plugin.id === id), false);
    assert.equal((await svc.call("/v2/sources/gsv")).status, 404);
    assert.deepEqual(readFileSync(join(bundledDir, id, "plugin.json")), before);
  } finally {
    await svc.close();
  }
  const restarted = await service(t, root, { bundledDir });
  try {
    assert.equal((await restarted.listed()).some((plugin) => plugin.id === id), false);
    assert.equal((await restarted.call("/v2/sources/gsv")).status, 404);
    assert.ok((await restarted.listed()).some((plugin) => plugin.id === "panoone.gsv-depth"));
  } finally {
    await restarted.close();
  }
});

test("an installed plugin resolves, runs its tools, stays disabled across restarts and drains before it is uninstalled", async (t) => {
  const root = tempRoot(t, "panoone-plugin-service-");
  const { file } = await buildPackage(root, { vendorSdk: true });
  let svc = await service(t, root);
  await install(svc, file);

  // Resolved, with the declarative contributions registered before the process starts.
  const [resolved] = await svc.listed();
  assert.deepEqual([resolved.id, resolved.state, resolved.entryId, resolved.disabled], [FAKE, "resolved", ENTRY, false]);
  assert.ok(resolved.contributions.some((item) => item.point === "tools" && item.name === "fake.echo" && item.origin === "declared"));
  const declared = (await svc.call("/v2/tools", { token: svc.kernel.tokens.mcp })).body.tools;
  assert.deepEqual(declared.map((tool) => tool.name).sort(), ["fake.echo", "fake.search"]);
  assert.deepEqual(declared.find((tool) => tool.name === "fake.echo").pluginId, FAKE);

  // An MCP client calls a tool (scope plugins.tools); the plugin starts and adds its runtime tool.
  const echoed = await svc.call("/v2/tools/fake.echo/call", { token: svc.kernel.tokens.mcp, method: "POST", body: { arguments: { hello: "world" } } });
  assert.equal(echoed.status, 200, JSON.stringify(echoed.body));
  assert.deepEqual(echoed.body.structuredContent, { hello: "world" });
  assert.equal((await svc.listed())[0].state, "active");
  await until(async () => (await svc.call("/v2/tools")).body.tools.some((tool) => tool.name === "fake.runtime" && tool.origin === "runtime"), { message: "the runtime tool" });
  assert.deepEqual((await svc.call("/v2/tools/fake.runtime/call", { method: "POST", body: { arguments: { n: 1 } } })).body.structuredContent, { n: 1 });

  const unknown = await svc.call("/v2/tools/fake.nothing/call", { method: "POST", body: {} });
  assert.deepEqual([unknown.status, unknown.body.error.code], [404, "tool_not_found"]);
  assert.equal((await svc.call("/v2/tools/fake.echo/call", { method: "POST", body: { arguments: [1] } })).status, 400);
  assert.equal((await svc.call("/v2/tools/%E0%A4%A/call", { method: "POST", body: {} })).status, 400);

  // Only people disable; the mode is checked; disabling drains and releases every contribution.
  assert.equal((await svc.call(`/v2/plugins/${FAKE}/disable`, { token: svc.kernel.tokens.mcp, method: "POST" })).status, 403);
  assert.equal((await svc.call(`/v2/plugins/${FAKE}/disable`, { method: "POST", body: { mode: "later" } })).status, 400);
  const disabled = await svc.call(`/v2/plugins/${FAKE}/disable`, { method: "POST", body: { mode: "pause" } });
  assert.deepEqual(disabled.body.plugins.map((plugin) => [plugin.state, plugin.disabled, plugin.contributions.length]), [["disabled", true, 0]]);
  assert.deepEqual((await svc.call("/v2/tools")).body.tools, []);
  assert.equal((await svc.call("/v2/tools/fake.echo/call", { method: "POST", body: {} })).status, 404);
  assert.equal(JSON.parse(readFileSync(join(svc.dir, "installed.json"), "utf8")).disabled[FAKE], true);

  // The choice survives a restart; enabling brings the tools back.
  await svc.close();
  svc = await service(t, root);
  assert.equal((await svc.listed())[0].state, "disabled");
  const enabled = await svc.call(`/v2/plugins/${FAKE}/enable`, { method: "POST" });
  assert.deepEqual(enabled.body.plugins.map((plugin) => [plugin.state, plugin.disabled]), [["resolved", false]]);
  assert.equal((await svc.call("/v2/tools/fake.echo/call", { method: "POST", body: { arguments: { again: true } } })).body.structuredContent.again, true);

  // Uninstalling drains the running plugin before its files are removed.
  const order = [];
  svc.plugins.on("status", (status) => order.push(`status:${status.state}`));
  svc.installer.on("install", (event) => order.push(event.type));
  const removed = await svc.call(`/v2/plugins/${FAKE}`, { method: "DELETE" });
  assert.deepEqual(removed.body, { id: FAKE, removed: ["0.1.0"] });
  assert.ok(order.indexOf("status:draining") !== -1 && order.indexOf("status:draining") < order.indexOf("plugin.uninstalled"), order.join(", "));
  assert.deepEqual(await svc.listed(), []);
  assert.deepEqual((await svc.call("/v2/tools")).body.tools, []);
});

test("the user's profile overlay disables or configures an installed plugin; a broken overlay or package is reported", async (t) => {
  const root = tempRoot(t, "panoone-plugin-profile-");
  const { file } = await buildPackage(root);
  let svc = await service(t, root);
  await install(svc, file);
  const profile = userProfilePath(svc.kernel.configDir);
  mkdirSync(join(svc.kernel.configDir, "profiles"), { recursive: true });

  writeFileSync(profile, `- id: ${ENTRY}\n  disabled: true\n`);
  await svc.plugins.reload();
  const overlaid = (await svc.call("/v2/plugins")).body;
  assert.deepEqual([overlaid.plugins[0].state, overlaid.plugins[0].disabled, overlaid.warnings], ["disabled", false, []]);

  writeFileSync(profile, `- id: ${ENTRY}\n  config: { answer: "seven" }\n`);
  await svc.plugins.reload();
  const [misconfigured] = await svc.listed();
  assert.equal(misconfigured.state, "incompatible");
  assert.ok(misconfigured.problems.some((problem) => problem.code === "config_invalid"), JSON.stringify(misconfigured.problems));

  writeFileSync(profile, `- id: ${ENTRY}\n  config: { answer: 7 }\n`);
  await svc.plugins.reload();
  assert.equal((await svc.listed())[0].state, "resolved");

  writeFileSync(profile, "- insert: not-a-list\n");
  await svc.plugins.reload();
  const { body } = await svc.call("/v2/plugins");
  assert.equal(body.plugins[0].state, "resolved");
  assert.equal(body.warnings.length, 1);
  assert.match(body.warnings[0], /left out/);

  // A package changed on disk after install is refused at the next start.
  rmSync(profile);
  await svc.close();
  appendFileSync(join(svc.dir, "packages", FAKE, "0.1.0", "records.mjs"), "\n// changed\n");
  svc = await service(t, root);
  const [modified] = await svc.listed();
  assert.equal(modified.state, "incompatible");
  assert.equal(modified.problems[0].code, "plugin_modified");
  assert.deepEqual((await svc.call("/v2/tools")).body.tools, []);
});

test("a service without a plugin directory answers the plugin routes with plugins_unavailable", async (t) => {
  const root = tempRoot(t, "panoone-plugin-none-");
  const svc = await service(t, root, { pluginsDir: false });
  assert.deepEqual([(await svc.call("/v2/tools")).body.error.code, (await svc.call(`/v2/plugins/${FAKE}/enable`, { method: "POST" })).body.error.code], ["plugins_unavailable", "plugins_unavailable"]);
});
