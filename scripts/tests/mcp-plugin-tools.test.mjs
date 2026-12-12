// The MCP server lists and calls plugin tools through the Kernel API (design
// §11.1): a real service with a plugin directory, the real panoon-mcp process
// over stdio reading the service's MCP token file, and fake-source installed,
// started, disabled and enabled while the client is connected. It runs the
// shipped entry (mcp/panoon-mcp.mjs and its bundle), so rebuild the bundle with
// `npm run build:mcp` after changing mcp/src.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { tokenFilePaths } from "../../service-runtime/kernel-api/kernel-api.js";
import { listenOnFetchablePort } from "../../service-runtime/listen-support.mjs";
import { createMetadataManager } from "../../service-runtime/metadata/manager.js";
import { createServer } from "../../service-runtime/server.js";
import { buildPackage } from "../fixtures/plugins/install-fixtures.mjs";
import { GRAPH_HOST, THUMB_HOST, TILES_HOST, graphBody, image, mapillaryRoutes } from "../fixtures/cassettes/mapillary.mjs";
import { startFixtureServer } from "../fixtures/fixture-server.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const requireFromMcp = createRequire(path.join(root, "mcp/package.json"));
const { Client } = await import(pathToFileURL(requireFromMcp.resolve("@modelcontextprotocol/client")).href);
const { StdioClientTransport } = await import(pathToFileURL(requireFromMcp.resolve("@modelcontextprotocol/client/stdio")).href);

const FAKE = "test.fake-source";
const ENTRY = path.join(root, "mcp/panoon-mcp.mjs");
const runCli = promisify(execFile);

/** Cleanups run last-registered first: the client, then the service, then its folder. */
function cleanups(t) {
  const steps = [];
  t.after(async () => {
    for (const step of steps.reverse()) await step();
  });
  return (step) => steps.push(step);
}

async function until(check, message, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${message}`);
    await sleep(50);
  }
}

test("panoon-mcp lists, calls and follows the tools of installed plugins", async (t) => {
  const later = cleanups(t);
  const work = mkdtempSync(path.join(tmpdir(), "panoone-mcp-plugins-"));
  later(() => rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const kernelDir = path.join(work, "kernel");
  const service = createServer({
    areaJobStateFile: path.join(work, "area.json"),
    distributedStateFile: path.join(work, "jobs.json"),
    kernelDir,
    configDir: path.join(work, "config"),
    pluginsDir: path.join(work, "plugins"),
  });
  const port = await listenOnFetchablePort(service);
  later(async () => {
    await service.shutdownPlugins();
    await service.shutdownAreaJobs();
    service.closeAllConnections();
    await new Promise((resolve) => service.close(resolve));
  });
  const base = `http://127.0.0.1:${port}`;
  const cliToken = readFileSync(tokenFilePaths(kernelDir, port).cli, "utf8").trim();
  const kernel = async (method, route, body) => {
    const response = await fetch(`${base}${route}`, {
      method,
      headers: { authorization: `Bearer ${cliToken}`, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json() };
  };

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY],
    env: { ...process.env, PANOON_SERVICE_URL: base, PANOONE_KERNEL_DIR: kernelDir, PANOON_DIAGNOSTICS_DIR: path.join(work, "diagnostics") },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", (chunk) => { stderr += chunk; });
  const client = new Client({ name: "plugin-tools-test", version: "1.0.0" });
  let changes = 0;
  client.setNotificationHandler("notifications/tools/list_changed", () => { changes += 1; });
  await client.connect(transport);
  later(() => client.close());
  const pluginTools = async () => (await client.listTools()).tools.filter((tool) => tool._meta?.["panoone/pluginId"]);

  // Nothing installed: only PanoOne's own tools.
  assert.deepEqual(await pluginTools(), []);
  const kernelTools = (await client.listTools()).tools.length;
  const sources = () => client.callTool({ name: "panoone_sources", arguments: {} });
  const describe = (source) => client.callTool({ name: "panoone_source_describe", arguments: { source } });
  assert.ok((await sources()).structuredContent.sources.some(({ namespace }) => namespace === "mapillary"));

  // Installing resolves the plugin; its declared tools appear without starting it.
  const settingsSchema = { type: "object", properties: { count: { type: "integer", minimum: 1 } } };
  const settingsBytes = JSON.stringify(settingsSchema);
  const { file } = await buildPackage(work, {
    vendorSdk: true,
    manifest(manifest) {
      manifest.contributes.sources[0].settings = "discovery.json";
      manifest.files["discovery.json"] = createHash("sha256").update(settingsBytes).digest("hex");
    },
    afterSign(dir) { writeFileSync(path.join(dir, "discovery.json"), settingsBytes); },
  });
  const asked = await kernel("POST", "/v2/plugins/installs", { source: file });
  assert.equal(asked.status, 201, JSON.stringify(asked.body));
  assert.equal((await kernel("POST", `/v2/plugins/installs/${asked.body.id}/accept`, {})).status, 200);
  const declared = await until(async () => {
    const tools = await pluginTools();
    return tools.length === 2 ? tools : null;
  }, "the declared plugin tools");
  assert.deepEqual(declared.map((tool) => tool.name).sort(), ["fake__echo", "fake__search"]);
  const search = declared.find((tool) => tool.name === "fake__search");
  assert.deepEqual(search.inputSchema.required, ["region"]);
  assert.match(search.description, /Lists fake records in a region\. \(PanoOne plugin test\.fake-source\)/);
  assert.deepEqual(search._meta, { "panoone/pluginId": FAKE, "panoone/tool": "fake.search" });
  assert.ok(changes >= 1, "the client is told the tool list changed");
  assert.equal((await client.listTools()).tools.length, kernelTools + 2);
  const fakeSource = (await sources()).structuredContent.sources.find(({ namespace }) => namespace === "fake");
  assert.equal(fakeSource.pluginId, FAKE);
  const details = (await describe("fake")).structuredContent;
  assert.deepEqual(details.capabilities, fakeSource.capabilities);
  assert.deepEqual(details.settingsSchema, settingsSchema);
  assert.equal(details.acquireSettingsSchema, null);
  assert.deepEqual(details.fields.map(({ name }) => name), ["sequence_id"]);
  assert.equal((await kernel("GET", "/v2/plugins")).body.plugins.find(({ id }) => id === FAKE).state, "resolved");

  // A call starts the plugin; the tool it adds at start follows.
  const echoed = await client.callTool({ name: "fake__echo", arguments: { hello: "world" } });
  assert.equal(echoed.isError, undefined, JSON.stringify(echoed));
  assert.deepEqual(echoed.structuredContent, { hello: "world" });
  await until(async () => (await pluginTools()).some((tool) => tool.name === "fake__runtime"), "the runtime tool");
  assert.deepEqual((await client.callTool({ name: "fake__runtime", arguments: { n: 2 } })).structuredContent, { n: 2 });

  // The input schema is checked before the call reaches the plugin.
  const invalid = await client.callTool({ name: "fake__search", arguments: {} });
  assert.equal(invalid.isError, true);

  // Disabling removes the tools; a call by the old name is refused.
  assert.equal((await kernel("POST", `/v2/plugins/${FAKE}/disable`, { mode: "pause" })).status, 200);
  await until(async () => (await pluginTools()).length === 0, "the tools to go");
  await assert.rejects(client.callTool({ name: "fake__echo", arguments: {} }), /Tool fake__echo not found/);
  assert.ok(!(await sources()).structuredContent.sources.some(({ namespace }) => namespace === "fake"));
  assert.equal((await describe("fake"))._meta.panoonError.data.pluginError.code, "source_not_found");

  // Enabling brings the declared ones back.
  assert.equal((await kernel("POST", `/v2/plugins/${FAKE}/enable`, {})).status, 200);
  await until(async () => (await pluginTools()).length === 2, "the tools to return");
  assert.deepEqual((await client.callTool({ name: "fake__echo", arguments: { again: true } })).structuredContent, { again: true });
  assert.doesNotMatch(stderr, /left out/);
});

test("panoon-mcp exits when the client closes stdin, even while it follows the service's events", async (t) => {
  const later = cleanups(t);
  const work = mkdtempSync(path.join(tmpdir(), "panoone-mcp-exit-"));
  later(() => rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const kernelDir = path.join(work, "kernel");
  const service = createServer({
    areaJobStateFile: path.join(work, "area.json"),
    distributedStateFile: path.join(work, "jobs.json"),
    kernelDir,
    configDir: path.join(work, "config"),
    pluginsDir: path.join(work, "plugins"),
  });
  const port = await listenOnFetchablePort(service);
  later(async () => {
    await service.shutdownPlugins();
    await service.shutdownAreaJobs();
    service.closeAllConnections();
    await new Promise((resolve) => service.close(resolve));
  });
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, [ENTRY], {
    env: { ...process.env, PANOON_SERVICE_URL: `http://127.0.0.1:${port}`, PANOONE_KERNEL_DIR: kernelDir, PANOON_DIAGNOSTICS_DIR: path.join(work, "diagnostics") },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "exit-test", version: "1" } } })}\n`);
  await new Promise((resolve) => child.stdout.once("data", resolve));
  // Let it open the event stream before the client goes.
  await sleep(500);
  child.stdin.end();
  const code = await Promise.race([exited, sleep(10_000).then(() => "still running")]);
  if (code === "still running") child.kill();
  assert.notEqual(code, "still running");
});

test("MCP imports Mapillary records by region and ID and downloads the saved revision", {
  skip: !process.env.PANOONE_PYTHON && "Use the bundled Python to run the Mapillary plugin",
  // The optional TUI pass launches a process for each import and acquisition.
  timeout: process.env.PANOONE_TUI_TEST_BIN ? 120_000 : 60_000,
}, async (t) => {
  const later = cleanups(t);
  const work = mkdtempSync(path.join(tmpdir(), "panoone-mcp-discover-"));
  later(() => rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  const accessToken = "mapillary-offline-discovery";
  let storedCredential = accessToken;
  let checkStatus = 200;
  const brokerToken = `pko_credential_${"d".repeat(43)}`;
  const auth = { graph: [], tiles: [], images: [], lookup: [] };
  let standaloneRecovered = false;
  let expireMixedThumbnail = false;
  let graphFailuresRemaining = 0;
  let failSecondScanPage = false;
  const scanPageCursors = [];
  const cdn = "scontent-offline.fbcdn.net";
  const images = [
    image("1000000000000001", { sequence: "seqA", lon: 2.2945, lat: 48.8584, width: 256, height: 128, thumbs: ["256"] }),
    image("1000000000000002", { sequence: "seqA", lon: 2.2950, lat: 48.8590, width: 256, height: 128, thumbs: ["256"] }),
  ];
  const autoImage = image("1000000000000003", { lon: 112, lat: 33,
    thumbs: ["1024", "2048"], sizes: { "1024": { width: 640, height: 320 } } });
  const autoSizes = [];
  const routes = mapillaryRoutes([...images, autoImage], { pageSize: { seqA: 1 } });
  routes.push({
    host: GRAPH_HOST,
    path: "/me",
    respond({ headers, query }) {
      const authorized = headers.authorization === `OAuth ${accessToken}` && query.fields === "id" && !query.access_token;
      return { status: authorized ? checkStatus : 403, body: JSON.stringify({ fixture: accessToken }) };
    },
  });
  routes.push({
    host: GRAPH_HOST,
    path: "/",
    respond({ query, headers }) {
      const ids = query.ids.split(",");
      const authorized = headers.authorization === `OAuth ${accessToken}` && !query.access_token;
      auth.lookup.push({ count: ids.length, authorized, fields: query.fields });
      if (!authorized || ids.includes("99999")) return { status: 403, body: "{}" };
      if (graphFailuresRemaining > 0) {
        graphFailuresRemaining -= 1;
        return { status: 503, body: "{}" };
      }
      const result = [...images, autoImage].filter(({ id }) => ids.includes(id)).map((item) => [item.id, graphBody(item)]);
      if (standaloneRecovered && ids.includes("777")) {
        result.push(["777", { ...graphBody(images[1]), id: "777" }]);
      }
      return { status: 200, body: JSON.stringify(Object.fromEntries(result)) };
    },
  });
  const fixture = await startFixtureServer({ routes: routes.map((route) => ({
    ...route,
    host: route.host === THUMB_HOST ? cdn : route.host,
    respond(request, attempt) {
      if (route.host === TILES_HOST) auth.tiles.push(request.query.access_token === accessToken && !request.headers.authorization);
      if (route.host === THUMB_HOST) auth.images.push(!request.headers.authorization && !request.query.access_token);
      if (route.host === THUMB_HOST && request.path.includes(autoImage.id)) {
        autoSizes.push(request.query.stp);
        if (expireMixedThumbnail && request.query.stp === "s1024") {
          expireMixedThumbnail = false;
          return { status: 403, body: "expired thumbnail URL" };
        }
      }
      if (route.host === GRAPH_HOST && request.path === "/images") {
        scanPageCursors.push(request.query.after ?? null);
        if (failSecondScanPage && request.query.after) return { status: 500, body: "{}" };
      }
      const reply = route.respond(request, attempt);
      if (route.host !== GRAPH_HOST) return reply;
      auth.graph.push(request.headers.authorization === `OAuth ${accessToken}` && !request.query.access_token);
      return { ...reply, body: reply.body.replaceAll(THUMB_HOST, cdn) };
    },
  })) });
  later(() => fixture.close());
  const broker = createHttpServer((request, response) => {
    if (request.headers.authorization !== `Bearer ${brokerToken}`) {
      response.writeHead(401).end();
    } else if (request.url === "/mapillary/accessToken") {
      response.writeHead(storedCredential ? 200 : 204).end(storedCredential ?? "");
    } else if (request.url === "/mapillary/accessToken/status") {
      response.writeHead(200).end(storedCredential ? "present" : "absent");
    } else {
      response.writeHead(404).end();
    }
  });
  const brokerPort = await listenOnFetchablePort(broker);
  later(() => new Promise((resolve) => {
    broker.close(resolve);
    broker.closeAllConnections();
  }));
  const kernelDir = path.join(work, "kernel");
  const worker = process.env.PANOONE_P4_TRANSFER_FIXTURE === "1" ? process.env.PANOONE_P4_WORKER : undefined;
  const settings = {
    PANOONE_TEST_FIXTURE_ORIGIN: fixture.origin,
    PANOONE_DESKTOP_CREDENTIAL_BROKER: JSON.stringify({ port: brokerPort, token: brokerToken }),
  };
  const previous = Object.fromEntries(Object.keys(settings).map((key) => [key, process.env[key]]));
  later(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, settings);
  const distributedPairingCode = "fixture-mapillary-scan";
  const service = createServer({
    kernelDir, configDir: path.join(work, "config"), pluginsDir: path.join(work, "plugins"),
    distributedPairingCode,
    areaJobStateFile: path.join(work, "area.json"), distributedStateFile: path.join(work, "jobs.json"),
    ...(worker ? { workerBinaryPath: worker } : {}),
  });
  const port = await listenOnFetchablePort(service);
  later(async () => {
    await service.shutdownAcquisitionJobs();
    await service.shutdownPlugins();
    await service.shutdownAreaJobs();
    service.closeAllConnections();
    await new Promise((resolve) => service.close(resolve));
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY],
    env: { ...process.env, PANOON_SERVICE_URL: `http://127.0.0.1:${port}`, PANOONE_KERNEL_DIR: kernelDir,
      PANOON_SERVICE_PAIRING_CODE: distributedPairingCode, MAPILLARY_ACCESS_TOKEN: "",
      PANOON_ALLOWED_OUTPUT_ROOTS: JSON.stringify([work]), PANOON_DIAGNOSTICS_DIR: path.join(work, "diagnostics") },
  });
  const client = new Client({ name: "discover-test", version: "1" });
  await client.connect(transport);
  later(() => client.close());
  const argumentsFor = (options) => ({
    source: "mapillary", project: { parentDir: work, name: "Mapillary offline" },
    region: { type: "Polygon", coordinates: [[[2.294, 48.858], [2.296, 48.858], [2.296, 48.86], [2.294, 48.86], [2.294, 48.858]]] },
    options,
  });
  const invalid = await client.callTool({ name: "panoone_discover", arguments: argumentsFor({ workers: 0 }) });
  assert.equal(invalid._meta.panoonError.data.pluginError.code, "invalid_discovery_settings");
  assert.equal(fixture.requests.length, 0);
  const cliToken = readFileSync(tokenFilePaths(kernelDir, port).cli, "utf8").trim();
  const check = () => fetch(`http://127.0.0.1:${port}/v2/credentials/mapillary/accessToken/check`, {
    method: "POST", headers: { authorization: `Bearer ${cliToken}` },
  });
  storedCredential = null;
  assert.deepEqual(await (await check()).json(), { status: "absent" });
  assert.equal(fixture.requests.length, 0);
  storedCredential = accessToken;
  for (const [status, expected] of [[200, "valid"], [401, "invalid"], [502, "unknown"]]) {
    checkStatus = status;
    const reply = await check();
    assert.equal(reply.status, 200);
    assert.equal(reply.headers.get("cache-control"), "no-store");
    assert.deepEqual(await reply.json(), { status: expected });
  }
  checkStatus = 200;
  const result = await client.callTool({ name: "panoone_discover", arguments: argumentsFor({ workers: 2 }) });
  assert.equal(result.isError, undefined, JSON.stringify(result));
  const { records, workspace: discovered } = result.structuredContent;
  assert.equal(records, 2);
  assert.equal(discovered.summary.count, 2);
  assert.ok(auth.tiles.length > 0 && auth.tiles.every(Boolean));
  assert.ok(auth.graph.length > 1 && auth.graph.every(Boolean));
  assert.ok(!JSON.stringify(result).includes(accessToken));
  const describe = await client.callTool({ name: "panoone_source_describe", arguments: { source: "mapillary" } });
  assert.equal(describe.structuredContent.capabilities.ids.lookup, true);
  const importer = (ids) => client.callTool({
    name: "panoone_import", arguments: { source: "mapillary", ids, project: { workspaceDir: discovered.workspaceDir, batchName: "ID lookup" } },
  });
  const imageIds = images.map(({ id }) => id);
  const session = path.join(discovered.workspaceDir, "session.json");
  const earlierDigest = "80bf364d8e3407042ab46f1f5f9cd9a788849a2949cf7dc857c75e591d4c801e";
  const existingManifest = JSON.parse(readFileSync(session, "utf8"));
  const currentDigest = existingManifest.plugins["panoone.mapillary"].sha256;
  const oldBatch = existingManifest.batches.find(({ id }) => id === discovered.batchId);
  delete oldBatch.source.sha256;
  existingManifest.plugins["panoone.mapillary"].sha256 = earlierDigest;
  writeFileSync(session, JSON.stringify(existingManifest));
  const originalManifest = readFileSync(session, "utf8");
  const missing = await importer(["absent-id", "555"]);
  assert.equal(missing.isError, undefined, JSON.stringify(missing));
  assert.deepEqual(missing.structuredContent, { records: 0, result: { missing: [
    { id: "absent-id", reason: "invalid_id" }, { id: "555", reason: "not_found" },
  ] }, workspace: null });
  const deniedLookup = await importer([imageIds[0], "99999"]);
  assert.equal(deniedLookup.isError, true);
  assert.equal(readFileSync(session, "utf8"), originalManifest);
  const metadata = createMetadataManager();
  later(() => metadata.shutdown());
  const prepare = () => {
    const job = metadata.submit("session_prepare_download", {
      workspaceDir: discovered.workspaceDir, revision: discovered.revision, mode: "local",
      engine: "acquisition", acquisitionExecution: "local", name: "Previous bundle fixture",
    });
    return metadata.result(job.jobId);
  };
  existingManifest.plugins["panoone.mapillary"].sha256 = "0".repeat(64);
  writeFileSync(session, JSON.stringify(existingManifest));
  await assert.rejects(prepare(), /SHA-256/);
  writeFileSync(session, originalManifest);
  const prepared = await prepare();
  assert.equal(prepared.download.engine, "acquisition");
  assert.equal(prepared.download.imageSubdir, "images/mapillary");
  auth.lookup.length = 0;
  const absentIds = Array.from({ length: 50 }, (_, index) => String(1000 + index));
  const imported = await importer([imageIds[0], ...absentIds, imageIds[1], imageIds[0], "bad-id"]);
  assert.equal(imported.isError, undefined, JSON.stringify(imported));
  const { workspace } = imported.structuredContent;
  assert.equal(imported.structuredContent.records, 2);
  assert.equal(workspace.summary.count, 2);
  assert.notEqual(workspace.revision, discovered.revision);
  const manifest = JSON.parse(readFileSync(session, "utf8"));
  assert.equal(manifest.version, 4);
  assert.equal(manifest.plugins["panoone.mapillary"].sha256, earlierDigest);
  assert.equal(manifest.batches.find(({ id }) => id === workspace.batchId).source.sha256, currentDigest);
  assert.deepEqual(imported.structuredContent.result.missing, [
    ...absentIds.map((id) => ({ id, reason: "not_found" })), { id: "bad-id", reason: "invalid_id" },
  ]);
  assert.deepEqual(auth.lookup.map(({ count }) => count), [50, 2]);
  assert.ok(auth.lookup.every(({ authorized, fields }) => authorized && fields.includes("computed_geometry") && fields.includes("thumb_256_url")));
  assert.ok(!JSON.stringify(imported).includes(accessToken));
  if (worker) {
    const acquire = (args) => client.callTool({ name: "panoone_acquire", arguments: args });
    const tasks = (taskId) => client.callTool({ name: "panoone_tasks", arguments: taskId ? { taskId } : {} });
    const args = {
      workspaceDir: workspace.workspaceDir, revision: workspace.revision,
      assets: [{ kind: "image" }], options: { sourceSizeMode: "auto" },
      outputDir: path.join(work, "images"), taskId: "0123456789abcdef0123456789abcdef",
    };
    const denied = await acquire({ ...args, outputDir: path.dirname(work) });
    assert.equal(denied._meta.panoonError.code, "OUTPUT_PATH_DENIED");
    assert.deepEqual((await tasks()).structuredContent.tasks, []);
    const accepted = await acquire(args);
    assert.equal(accepted.isError, undefined, JSON.stringify(accepted));
    const { id } = accepted.structuredContent;
    assert.equal(id, args.taskId);
    assert.equal((await acquire(args)).structuredContent.id, id);
    const task = await until(async () => {
      const reply = await tasks(id);
      assert.equal(reply.isError, undefined, JSON.stringify(reply));
      return ["completed", "completed_with_errors", "failed", "cancelled"].includes(reply.structuredContent.state)
        ? reply.structuredContent : null;
    }, "the Mapillary download");
    assert.equal(task.state, "completed", JSON.stringify(task));
    assert.deepEqual([task.progress.success, task.progress.failed], [2, 0]);
    assert.deepEqual((await tasks()).structuredContent.tasks.map(({ id }) => id), [id]);
    const manifest = readFileSync(task.result.manifestPath, "utf8");
    for (const id of ["1000000000000001", "1000000000000002"]) assert.ok(manifest.includes(`mapillary:${id}`));
    assert.equal((manifest.match(/256-0x0-q80/g) ?? []).length, 2);
    assert.equal(auth.images.length, 2);
    assert.ok(auth.images.every(Boolean));
  }
  if (process.env.PANOONE_TUI_TEST_BIN) {
    const cli = async (args) => {
      const { stdout } = await runCli(process.env.PANOONE_TUI_TEST_BIN, ["--server", `http://127.0.0.1:${port}`, ...args], {
        env: { ...process.env, PANOONE_KERNEL_DIR: kernelDir, PANOON_DIAGNOSTICS_DIR: path.join(work, "cli-diagnostics") },
        timeout: 20_000, windowsHide: true,
      });
      return stdout.trim();
    };
    assert.equal(await cli(["credentials", "status"]), "Mapillary credential is present.");
    assert.equal(await cli(["credentials", "check"]), "Mapillary credential is valid.");
    const tui = async (args) => JSON.parse(await cli(["acquisition", ...args]));
    const importFile = (file, name) => tui(["import-ids", workspace.workspaceDir, "--source", "mapillary", "--file", file, "--batch-name", name]);
    const settingsFile = path.join(work, "cli-acquire.json");
    writeFileSync(settingsFile, JSON.stringify({ imageSize: "256" }));
    const largeId = "18446744073709551615";
    for (const [extension, text, missingId] of [
      ["txt", `\ufeff${imageIds[0]}, ${imageIds[1]}\r\n${imageIds[0]}; 555\r\n`, "555"],
      ["CSV", `\ufeffsource_id,id,provider,notes\r\n"${imageIds[0]}",ignored,mapillary,"with, comma"\r\n${imageIds[1]},ignored,mapillary,\r\n555,ignored,mapillary,\r\n`, "555"],
      ["json", `\ufeff{"data":[{"source_id":"${imageIds[0]}","provider":"mapillary"},{"images":[${imageIds[1]},${largeId}]}]}`, largeId],
    ]) {
      const listFile = path.join(work, `Mapillary fixture IDs.${extension}`);
      writeFileSync(listFile, text);
      const terminal = await importFile(listFile, `CLI ${extension} import`);
      assert.equal(terminal.records, 2);
      assert.deepEqual(terminal.result.missing, [{ id: missingId, reason: "not_found" }]);
      if (worker) {
        const downloaded = await tui(["start", workspace.workspaceDir, "--revision", terminal.workspace.revision,
          "--output-dir", path.join(work, `cli-images-${extension}`), "--settings", settingsFile, "--wait"]);
        assert.equal(downloaded.state, "completed");
        assert.equal(downloaded.progress.success, 2);
        assert.ok(auth.images.every(Boolean));
      }
    }
    const invalidFile = path.join(work, "other-source.csv");
    writeFileSync(invalidFile, `panoid,provider\n${imageIds[0]},google\n`);
    const previousLookups = auth.lookup.length;
    const previousManifest = readFileSync(session, "utf8");
    await assert.rejects(importFile(invalidFile, "Invalid source"), (error) => error.stderr.includes("CSV 中包含其他来源的记录"));
    assert.equal(auth.lookup.length, previousLookups);
    assert.equal(readFileSync(session, "utf8"), previousManifest);
  }
  if (worker) {
    const call = (route, body) => fetch(`http://127.0.0.1:${port}${route}`, {
      headers: { authorization: `Bearer ${cliToken}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    });
    const outputDir = path.join(work, "Standalone ID images");
    mkdirSync(outputDir);
    const notesPath = path.join(outputDir, "notes.txt");
    writeFileSync(notesPath, "Existing field notes\n");
    const input = {
      namespace: "mapillary", ids: [imageIds[0], "777", imageIds[0]],
      assets: [{ kind: "image" }], acquireSettings: {
        imageSize: "256", namingTemplate: "影像/{provider}/{year}/{source_id}.jpeg", metadataRetries: 2,
      },
      output: { directory: outputDir },
      execution: { network: { mode: "manual", url: "http://127.0.0.1:1" } },
    };
    const find = async (body) => {
      const response = await call("/v2/acquisitions/find", body);
      assert.equal(response.status, 200);
      return (await response.json()).task;
    };
    assert.equal(await find(input), null);
    graphFailuresRemaining = 1;
    auth.lookup.length = 0;
    const accepted = await call("/v2/acquisitions", input);
    assert.equal(accepted.status, 202);
    const { id, projectId } = await accepted.json();
    assert.equal(projectId, null);
    const status = () => until(async () => {
      const task = await (await call(`/v2/tasks/${id}`)).json();
      return ["completed", "completed_with_errors", "failed"].includes(task.state) ? task : null;
    }, "the standalone ID acquisition");
    const partial = await status();
    assert.equal(partial.state, "completed_with_errors", JSON.stringify(partial));
    assert.deepEqual(auth.lookup.map(({ count }) => count), [2, 2]);
    assert.deepEqual([partial.progress.total, partial.progress.success, partial.progress.noMetadata], [2, 1, 1]);
    assert.match(readFileSync(partial.result.manifestPath, "utf8"), /mapillary,777,[^\n]*no_metadata/);
    assert.match(readFileSync(partial.result.manifestPath, "utf8"), /影像[\\/]mapillary[\\/]2021[\\/]1000000000000001\.jpeg/);
    assert.equal(readFileSync(partial.result.failedListPath, "utf8").trim(), "777");
    assert.deepEqual(JSON.parse(readFileSync(partial.result.failedRetryPath, "utf8")).map(({ panoid, category }) => [panoid, category]), [["777", "no_metadata"]]);
    assert.equal((await find({ ...input, ids: [imageIds[0], "777"] })).id, id);
    assert.equal(await find({ ...input, acquireSettings: { imageSize: "1024" } }), null);
    const imagesBeforeRetry = auth.images.length;
    standaloneRecovered = true;
    auth.lookup.length = 0;
    assert.equal((await call(`/v2/tasks/${id}/retry`, { categories: ["tile_error"] })).status, 200);
    assert.equal((await status()).state, "completed_with_errors");
    assert.deepEqual(auth.lookup, []);
    assert.equal((await call(`/v2/tasks/${id}/retry`, { categories: ["no_metadata"] })).status, 200);
    const recovered = await status();
    assert.equal(recovered.state, "completed", JSON.stringify(recovered));
    assert.deepEqual([recovered.progress.total, recovered.progress.success, recovered.progress.noMetadata], [2, 2, 0]);
    assert.deepEqual(auth.lookup.map(({ count }) => count), [1]);
    assert.equal(auth.images.length - imagesBeforeRetry, 1);
    assert.equal(readFileSync(partial.result.failedListPath, "utf8"), "");
    assert.deepEqual(JSON.parse(readFileSync(partial.result.failedRetryPath, "utf8")), []);
    assert.equal(readFileSync(notesPath, "utf8"), "Existing field notes\n");
    assert.ok(auth.images.every(Boolean));

    const auto = await call("/v2/acquisitions", {
      ...input, ids: [autoImage.id], acquireSettings: { sourceSizeMode: "auto", resizeWidth: 700, resizeHeight: 350 },
      output: { directory: path.join(work, "Automatic ID images") },
    });
    assert.equal(auto.status, 202);
    const autoId = (await auto.json()).id;
    const selected = await until(async () => {
      const task = await (await call(`/v2/tasks/${autoId}`)).json();
      return ["completed", "completed_with_errors", "failed"].includes(task.state) ? task : null;
    }, "automatic Mapillary image sizing");
    assert.equal(selected.state, "completed", JSON.stringify(selected));
    assert.deepEqual(autoSizes, ["s1024", "s2048"]);
    assert.match(readFileSync(selected.result.manifestPath, "utf8"), /,700,350,,mapillary[\\/]2048-700x350-q80[\\/]/);

    const partialBounds = await call("/v2/acquisitions", {
      ...input, ids: [autoImage.id], acquireSettings: { sourceSizeMode: "auto", resizeWidth: 700, resizeHeight: 0 },
      output: { directory: path.join(work, "Incomplete resize bounds") },
    });
    assert.equal(partialBounds.status, 202);
    const partialBoundsId = (await partialBounds.json()).id;
    const nativeSize = await until(async () => {
      const task = await (await call(`/v2/tasks/${partialBoundsId}`)).json();
      return ["completed", "completed_with_errors", "failed"].includes(task.state) ? task : null;
    }, "a Mapillary download with incomplete resize bounds");
    assert.equal(nativeSize.state, "completed", JSON.stringify(nativeSize));
    assert.equal(autoSizes.at(-1), "s2048");
    assert.match(readFileSync(nativeSize.result.manifestPath, "utf8"), /,1600,800,,mapillary[\\/]2048-700x0-q80[\\/]/);

    const mixed = await client.callTool({ name: "panoone_import", arguments: {
      source: "mapillary", ids: [imageIds[0], autoImage.id], project: { parentDir: work, name: "Mixed sizes project" },
    } });
    assert.equal(mixed.isError, undefined, JSON.stringify(mixed));
    const { workspaceDir, revision } = mixed.structuredContent.workspace;
    const inspection = metadata.submit("session_inspect", { workspaceDir, revision, mapillaryAcquisitionBounds: [240, 120] });
    const inspected = await metadata.result(inspection.jobId);
    assert.equal(inspected.mapillaryAcquisitionReady, true);
    expireMixedThumbnail = true;
    graphFailuresRemaining = 1;
    auth.lookup.length = 0;
    const mixedDownload = await call(`/v2/projects/${inspected.manifest.id}/acquisitions`, {
      workspaceDir, revision, assets: [{ kind: "image" }],
      output: { directory: path.join(work, "Mixed sizes images") },
      acquireSettings: { sourceSizeMode: "auto", resizeWidth: 240, resizeHeight: 120, metadataRetries: 2 },
      execution: { network: { mode: "direct" } },
    });
    assert.equal(mixedDownload.status, 202);
    const mixedId = (await mixedDownload.json()).id;
    const completedMixed = await until(async () => {
      const task = await (await call(`/v2/tasks/${mixedId}`)).json();
      return ["completed", "completed_with_errors", "failed"].includes(task.state) ? task : null;
    }, "Mapillary project with mixed image sizes");
    assert.equal(completedMixed.state, "completed", JSON.stringify(completedMixed));
    assert.deepEqual(auth.lookup.map(({ count, authorized }) => [count, authorized]), [[1, true], [1, true]]);
    const mixedRows = readFileSync(completedMixed.result.manifestPath, "utf8");
    assert.match(mixedRows, /,240,120,,mapillary[\\/]256-240x120-q80[\\/]/);
    assert.match(mixedRows, /,240,120,,mapillary[\\/]1024-240x120-q80[\\/]/);
  }
  const scan = (args) => client.callTool({ name: "panoon_mapillary_scan", arguments: args });
  const metadataJobsUrl = `http://127.0.0.1:${port}/v1/metadata/jobs`;
  assert.equal((await fetch(metadataJobsUrl)).status, 401);
  assert.equal((await fetch(metadataJobsUrl, { headers: { "x-panoon-pairing-code": "incorrect" } })).status, 403);
  const scanArgs = {
    outputDir: path.join(work, "Scan output"), waitSeconds: 0,
    boundsCoordinates: argumentsFor({}).region.coordinates[0].slice(0, -1).map(([lng, lat]) => ({ lng, lat })),
  };
  const submitted = await scan(scanArgs);
  assert.equal(submitted.isError, undefined, JSON.stringify(submitted));
  const scanId = submitted.structuredContent.jobId;
  assert.equal(submitted.structuredContent.state, "running");
  const scanned = await until(async () => {
    const reply = await client.callTool({ name: "panoon_scan_status", arguments: { jobId: scanId } });
    assert.equal(reply.isError, undefined, JSON.stringify(reply));
    return ["completed", "failed", "cancelled"].includes(reply.structuredContent.state) ? reply.structuredContent : null;
  }, "the saved-credential Mapillary scan");
  assert.equal(scanned.state, "completed", JSON.stringify(scanned));
  assert.equal(scanned.jobId, scanId);
  assert.equal(scanned.progress.stage, "metadata");
  assert.deepEqual(scanned.result.previewIds, imageIds);
  assert.equal(scanned.result.count, 2);
  assert.equal(scanned.result.previewTruncated, false);
  assert.match(path.relative(scanArgs.outputDir, scanned.result.path), /^mapillary[\\/]\.discovery[\\/][a-f0-9]{24}[\\/]images\.json$/);
  assert.deepEqual(JSON.parse(readFileSync(scanned.result.path, "utf8")).map(({ id }) => id), imageIds);
  assert.ok(!JSON.stringify(scanned).includes(accessToken));

  const requestsBeforeResume = fixture.requests.length;
  const resumed = await scan({ outputDir: scanArgs.outputDir, waitSeconds: 15, region: argumentsFor({}).region });
  assert.equal(resumed.isError, undefined, JSON.stringify(resumed));
  assert.equal(resumed.structuredContent.state, "completed");
  assert.notEqual(resumed.structuredContent.jobId, scanId);
  assert.equal(resumed.structuredContent.path, scanned.result.path);
  assert.equal(resumed.structuredContent.count, 2);
  assert.equal(fixture.requests.length, requestsBeforeResume);

  const partialArgs = { ...scanArgs, outputDir: path.join(work, "Interrupted scan"), waitSeconds: 15, retries: 1 };
  scanPageCursors.length = 0;
  failSecondScanPage = true;
  const failedScan = await scan(partialArgs);
  assert.equal(failedScan.isError, true);
  assert.deepEqual(scanPageCursors, [null, "cursor-1"]);
  scanPageCursors.length = 0;
  failSecondScanPage = false;
  const recoveredScan = await scan(partialArgs);
  assert.equal(recoveredScan.isError, undefined, JSON.stringify(recoveredScan));
  assert.equal(recoveredScan.structuredContent.count, 2);
  assert.deepEqual(scanPageCursors, ["cursor-1"]);
  assert.ok(auth.graph.every(Boolean) && auth.tiles.every(Boolean));

  storedCredential = null;
  const explicitArgs = { ...scanArgs, outputDir: path.join(work, "Explicit token scan"), waitSeconds: 15 };
  const missingCredential = await scan(explicitArgs);
  assert.equal(missingCredential._meta.panoonError.code, "CONFIG_INVALID");
  const explicit = await scan({ ...explicitArgs, accessToken, proxyUrl: null });
  assert.equal(explicit.isError, undefined, JSON.stringify(explicit));
  assert.equal(explicit.structuredContent.state, "completed");
  assert.deepEqual(explicit.structuredContent.previewIds, imageIds);
  assert.deepEqual(JSON.parse(readFileSync(explicit.structuredContent.path, "utf8")).map(({ id }) => id), imageIds);
  storedCredential = accessToken;
  const background = await client.callTool({ name: "panoone_discover", arguments: {
    ...argumentsFor({}), background: true, project: { parentDir: work, name: "Background discovery" },
  } });
  assert.equal(background.isError, undefined, JSON.stringify(background));
  assert.equal(background.structuredContent.state, "running");
  const backgroundId = background.structuredContent.jobId;
  const discoveryTasks = (taskId) => client.callTool({ name: "panoone_tasks", arguments: { type: "discovery", taskId } });
  const backgroundResult = await until(async () => {
    const reply = await discoveryTasks(backgroundId);
    assert.equal(reply.isError, undefined, JSON.stringify(reply));
    return ["completed", "failed"].includes(reply.structuredContent.state) ? reply.structuredContent : null;
  }, "background source discovery and import");
  assert.equal(backgroundResult.state, "completed", JSON.stringify(backgroundResult));
  assert.equal(backgroundResult.result.records, 2);
  assert.equal(backgroundResult.result.workspace.workspaceDir, path.join(work, "Background discovery"));
  assert.deepEqual((await discoveryTasks()).structuredContent.jobs.map(({ jobId }) => jobId), [backgroundId]);
  assert.deepEqual(fixture.misses, []);
});
