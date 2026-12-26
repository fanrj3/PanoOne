// Area jobs (/v1/area/jobs) collecting through the bundled GSV source plugin (M5):
// the same outputs as the in-process collector, resume from the job journal after a
// failed attempt, cancellation, and the request's own proxy route through the gateway.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { gsvAreaRoutes, neighbourhood } from "../scripts/fixtures/cassettes/gsv-area.mjs";
import { startFixtureServer } from "../scripts/fixtures/fixture-server.mjs";
import { createKernelService } from "./kernel-api/kernel-api.js";
import { listenOnFetchablePort } from "./listen-support.mjs";
import { getLogger } from "./observability/logger.js";
import { PluginInstaller } from "./plugins/plugin-installer.js";
import { PluginService } from "./plugins/plugin-service.js";
import { processExists } from "./area/queue.js";
import { createServer } from "./server.js";

const X0 = 109762;
const Y0 = 53556;
// One creation time for every request, so two runs of the same request match.
const requestCreatedAt = Date.now();
const bundledDir = fileURLToPath(new URL("../plugins/", import.meta.url));
const terminal = (snapshot) => ["completed", "cancelled", "failed", "interrupted"].includes(snapshot.state);
const originalFixtureOrigin = process.env.PANOONE_TEST_FIXTURE_ORIGIN;
// Every service of a test closes in its own after-hook; the folders go once all have.
const base = mkdtempSync(join(tmpdir(), "panoone-area-plugin-"));
// The services and their execution children log here rather than into the user's diagnostics.
const originalDiagnosticsDir = process.env.PANOON_DIAGNOSTICS_DIR;
process.env.PANOON_DIAGNOSTICS_DIR = join(base, "diagnostics");
test.after(async () => {
  await getLogger().close();
  if (originalFixtureOrigin === undefined) delete process.env.PANOONE_TEST_FIXTURE_ORIGIN;
  else process.env.PANOONE_TEST_FIXTURE_ORIGIN = originalFixtureOrigin;
  if (originalDiagnosticsDir === undefined) delete process.env.PANOON_DIAGNOSTICS_DIR;
  else process.env.PANOON_DIAGNOSTICS_DIR = originalDiagnosticsDir;
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const tempRoot = (prefix) => mkdtempSync(join(base, prefix));

/** A fixture server for the area world; the in-process collector of the execution child finds it through the environment. */
async function fixtureFor(t, routes) {
  const fixture = await startFixtureServer({ routes });
  process.env.PANOONE_TEST_FIXTURE_ORIGIN = fixture.origin;
  t.after(() => fixture.close());
  return fixture;
}

/** A service on `root`, with the bundled plugins when `plugins` is set; `discovered` lists its GSV calls. */
async function start(t, root, { plugins: withPlugins, fixture = null, network = {}, bundled = bundledDir, ...options }) {
  const kernel = createKernelService({ configDir: join(root, "config") });
  const dir = join(root, "plugins");
  const installer = withPlugins ? new PluginInstaller({ dir }) : null;
  const plugins = withPlugins ? new PluginService({
    installer, stateDir: dir, configDir: kernel.configDir, bundledDir: bundled, fixtureOrigin: fixture?.origin ?? null, network,
    runtimes: { node: process.execPath },
    timing: { idleMs: 0, initializeTimeoutMs: 15_000, shutdownTimeoutMs: 2_000 },
  }) : null;
  const discovered = [];
  if (plugins) {
    const discover = plugins.discover.bind(plugins);
    plugins.discover = (namespace, params, callOptions) => {
      discovered.push({ namespace, request: params.request, network: callOptions.network ?? null });
      return discover(namespace, params, callOptions);
    };
  }
  const server = createServer({
    kernel,
    googleMapsKey: "",
    areaJobStateFile: join(root, "area.json"),
    distributedStateFile: join(root, "jobs.json"),
    areaMetadataConcurrency: 4,
    areaMetadataInitialConcurrency: 4,
    areaMetadataFetchTimeoutMs: 5_000,
    areaCollectionRetryBaseMillis: 30,
    areaCollectionStallMillis: 30_000,
    areaPlanningStallMillis: 30_000,
    ...(plugins ? { pluginsDir: dir, pluginInstaller: installer, pluginService: plugins } : { pluginsDir: "" }),
    ...options,
  });
  const port = await listenOnFetchablePort(server);
  let closed = null;
  const close = () => closed ??= (async () => {
    await server.shutdownAreaJobs();
    await plugins?.shutdown();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  })();
  t.after(close);
  const api = async (path, body, expected = 200) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${kernel.tokens.cli}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    const value = await response.json();
    if (response.status !== expected && value?.error === "area_state_unavailable") {
      // The reason the controller stopped taking area jobs (a state write that failed) is only on /health.
      value.health = await (await fetch(`http://127.0.0.1:${port}/health`)).json().catch(() => null);
    }
    assert.equal(response.status, expected, JSON.stringify(value));
    return value;
  };
  const until = async (jobId, predicate, timeoutMs = 60_000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const snapshot = await api(`/v1/area/jobs/${jobId}`);
      if (predicate(snapshot)) return snapshot;
      if (Date.now() > deadline) assert.fail(`area job ${jobId} stayed ${snapshot.state}/${snapshot.stage}`);
      await wait(25);
    }
  };
  /** Runs `body` to its end and returns the final snapshot and the job's output file. */
  const run = async (body) => {
    const job = await api("/v1/area/jobs", body, 202);
    const done = await until(job.jobId, terminal);
    const result = await api(`/v1/area/jobs/${job.jobId}/result?executionId=${done.executionId}&revision=${done.terminalRevision}`);
    return { snapshot: done, output: result.outputPath ? JSON.parse(readFileSync(result.outputPath, "utf8")) : null };
  };
  return { api, until, run, close, discovered, plugins };
}

/** The request the desktop app sends for a tile-mode (planner v2) collection (mapillary-runtime/area_policy.py). */
function areaRequest(region, outputDir, { proxyUrl = null, mode = "tile", requestId = randomUUID() } = {}) {
  const sample = mode === "sample";
  return {
    collectionMode: mode,
    samplingIntervalMeters: 100,
    radiusMultiplier: 1,
    searchRadiusMeters: sample ? 100 : null,
    historySpatialPolicy: "root-linked",
    collectionPlannerVersion: "gsv-collection-units-v2",
    resultBoundaryPolicy: "query-unit",
    includeHistory: sample,
    includeAdjacent: sample,
    boundsCoordinates: region,
    crawlingDistanceMeters: 100,
    options: { outdoorOnly: true, includeHistory: sample, proxyUrl },
    filters: { date: { from: "", to: "" }, copyright: "", sampleSize: 0, includeOutOfBounds: true },
    outputDir,
    collectionRequestId: requestId,
    collectionRequestCreatedAtMillis: requestCreatedAt,
  };
}

/** The job output without the fields that name the run (IDs, paths, clock) and with probe-ordered lists sorted. */
function comparable(output) {
  const { downloadTime, durationMillis, jobId, executionId, outputPath, partialPath, files, ...rest } = output;
  const { outputDir, ...input } = rest.input ?? {};
  const sorted = (list, key) => Array.isArray(list) ? [...list].sort((a, b) => String(key(a)).localeCompare(String(key(b)))) : list;
  return {
    ...rest,
    input,
    successResults: sorted(rest.successResults, (item) => item.panoId),
    uniquePanoIds: sorted(rest.uniquePanoIds, (id) => id),
    sampleResults: sorted(rest.sampleResults, (item) => item.sampleId),
    errorResults: sorted(rest.errorResults, (item) => JSON.stringify(item)),
  };
}

/** Coverage tile requests per tile ("x,y"), from the fixture's request log. */
function tileRequests(fixture) {
  const counts = {};
  for (const request of fixture.requests) {
    const match = /!1i(\d+)!2i(\d+)/.exec(decodeURIComponent(request.search));
    if (request.path === "/maps/photometa/ac/v1" && match) counts[`${match[1]},${match[2]}`] = (counts[`${match[1]},${match[2]}`] ?? 0) + 1;
  }
  return counts;
}

/** An HTTP proxy that records each target it is asked for, as [name, target], and refuses it (407). */
async function capturingProxy(t, seen, name) {
  const refuse = "HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
  const proxy = createHttpServer((request, response) => {
    seen.push([name, request.url]);
    response.writeHead(407, { connection: "close" }).end();
  });
  proxy.on("connect", (request, socket) => {
    seen.push([name, request.url]);
    socket.end(refuse);
  });
  await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { proxy.closeAllConnections(); proxy.close(resolve); }));
  return `http://127.0.0.1:${proxy.address().port}`;
}

for (const mode of ["tile", "sample"]) {
  const resume = mode === "tile" ? ", resuming from its journal after a failed tile," : "";
  test(`a ${mode}-mode area job collects through the GSV plugin${resume} and writes the in-process collector's output`, { timeout: 120_000 }, async (t) => {
    const world = neighbourhood("plugArea", X0, Y0);
    // The south-east tile (tile mode) or the first SingleImageSearch (sample mode) fails once; the job retries the rest.
    const failing = mode === "tile" ? { tiles: { [world.tiles.southEast]: [500, 200] } } : { rpc: [500, 200] };
    const outputs = {};
    const requestId = randomUUID();
    for (const engine of ["legacy", "plugin"]) {
      const root = tempRoot(`panoone-area-${engine}-`);
      const fixture = await fixtureFor(t, gsvAreaRoutes(world.panoramas, failing));
      const service = await start(t, root, { plugins: engine === "plugin", fixture });
      const { snapshot, output } = await service.run(areaRequest(world.region, join(root, "out"), { mode, requestId }));
      assert.equal(snapshot.state, "completed", JSON.stringify(snapshot.recentErrors));
      assert.ok(output.successResults.length >= 5, `${engine}: ${output.uniquePanoIds}`);
      if (engine === "plugin") {
        // Sample mode retries the failed search within the attempt; a failed tile fails the attempt.
        assert.equal(service.discovered.length, mode === "tile" ? 2 : 1, "every attempt ran in the plugin");
        assert.ok(service.discovered.every(({ namespace, network }) => namespace === "gsv" && network?.mode === "direct"));
      }
      if (mode === "tile") {
        // The retry asked only for the tile that failed: the completed ones came from the journal.
        const counts = tileRequests(fixture);
        assert.equal(counts[world.tiles.southEast], 2, `${engine}: ${JSON.stringify(counts)}`);
        assert.ok(Object.entries(counts).every(([tile, count]) => tile === world.tiles.southEast || count === 1), `${engine}: ${JSON.stringify(counts)}`);
      }
      outputs[engine] = comparable(output);
      await service.close();
    }
    assert.deepEqual(outputs.plugin, outputs.legacy);
  });
}

test("cancelling an area job stops its plugin collection and its execution child", { timeout: 60_000 }, async (t) => {
  const world = neighbourhood("plugCancel", X0, Y0);
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let reached;
  const holding = new Promise((resolve) => { reached = resolve; });
  t.after(() => release());
  const routes = gsvAreaRoutes(world.panoramas).map((route) => route.path !== "/maps/photometa/ac/v1" ? route : {
    ...route,
    async respond(request, context) {
      if (/!1i(\d+)!2i(\d+)/.exec(request.query.pb ?? "")?.slice(1, 3).join(",") === world.tiles.southEast) {
        reached();
        await held;
      }
      return route.respond(request, context);
    },
  });
  const root = tempRoot("panoone-area-cancel-");
  const fixture = await fixtureFor(t, routes);
  const service = await start(t, root, { plugins: true, fixture, areaMetadataConcurrency: 1, areaMetadataInitialConcurrency: 1 });
  const job = await service.api("/v1/area/jobs", areaRequest(world.region, join(root, "out")), 202);
  await holding;
  const running = await service.until(job.jobId, (snapshot) => snapshot.state === "running");
  await service.api(`/v1/area/jobs/${job.jobId}/cancel`, { executionId: running.executionId }, 202);
  const done = await service.until(job.jobId, terminal);
  release();
  assert.equal(done.state, "cancelled");
  assert.equal(processExists(running.execution.pid), false, "the execution child exited");
  assert.equal(service.discovered.length, 1);
});

test("the plugin's requests take the area request's own proxy, or the service's without one", { timeout: 90_000 }, async (t) => {
  // No fixture server: the gateway routes the real hosts, and both proxies refuse every tunnel.
  delete process.env.PANOONE_TEST_FIXTURE_ORIGIN;
  const world = neighbourhood("plugProxy", X0, Y0);
  const seen = [];
  const serviceProxy = await capturingProxy(t, seen, "service");
  const requestProxy = await capturingProxy(t, seen, "request");
  const root = tempRoot("panoone-area-proxy-");
  const service = await start(t, root, { plugins: true, network: { proxyUrl: serviceProxy } });
  // Runs the job until a proxy is asked for a tunnel, then cancels it; returns the proxies asked and their targets.
  const tunnels = async (request) => {
    seen.length = 0;
    service.discovered.length = 0;
    const job = await service.api("/v1/area/jobs", request, 202);
    await service.until(job.jobId, (snapshot) => seen.length > 0 || terminal(snapshot));
    await service.api(`/v1/area/jobs/${job.jobId}/cancel`, { executionId: job.executionId }, 202);
    await service.until(job.jobId, terminal);
    return [...new Set(seen.map(([proxy, target]) => `${proxy} ${target}`))];
  };

  assert.deepEqual(await tunnels(areaRequest(world.region, join(root, "own"), { proxyUrl: requestProxy })), ["request www.google.com:443"]);
  assert.ok(service.discovered.length >= 1);
  assert.ok(service.discovered.every(({ network }) => network?.mode === "manual" && network.url === requestProxy));

  const request = areaRequest(world.region, join(root, "default"));
  delete request.options.proxyUrl;
  assert.deepEqual(await tunnels(request), ["service www.google.com:443"]);
  assert.ok(service.discovered.length >= 1 && service.discovered.every(({ network }) => network === null));
});

test("Mapillary-only desktop can install, preview, collect and disable standalone GSV", { timeout: 60_000 }, async (t) => {
  const root = tempRoot("panoone-area-standalone-");
  const bundled = join(root, "bundled");
  cpSync(join(bundledDir, "panoone.mapillary"), join(bundled, "panoone.mapillary"), { recursive: true });
  const world = neighbourhood("standalone", X0, Y0);
  const fixture = await fixtureFor(t, gsvAreaRoutes(world.panoramas));
  const { api, plugins, run, discovered } = await start(t, root, { plugins: true, fixture, bundled });
  const request = areaRequest(world.region, join(root, "out"));
  assert.deepEqual((await plugins.listSources()).map(item => item.namespace), ["mapillary"]);
  assert.equal((await plugins.describeSource("mapillary")).pluginId, "panoone.mapillary");
  assert.match((await api("/v1/area/collection/plan", request, 409)).message, /panoone\.gsv/);
  assert.match((await api("/v1/area/jobs", request, 409)).message, /panoone\.gsv/);
  const repo = join(root, "standalone");
  cpSync(join(bundledDir, "panoone.gsv"), join(repo, "plugin"), { recursive: true });
  const pack = fileURLToPath(new URL("../scripts/plugins/pack-release.mjs", import.meta.url));
  let source = process.env.PANOONE_GSV_TEST_PACKAGE;
  if (!source) {
    if (!existsSync(pack)) return t.skip("Set PANOONE_GSV_TEST_PACKAGE to the standalone GSV release");
    execFileSync(process.execPath, [pack, repo]);
    source = join(repo, "dist", "panoone.gsv-0.1.0-any.panoplugin");
  }
  const install = await api("/v2/plugins/installs", { source }, 201);
  await api(`/v2/plugins/installs/${install.id}/accept`, {});
  assert.equal(await plugins.engineProvider("gsv"), "google");
  assert.equal((await plugins.describeSource("gsv")).legacyProvider, "google");
  assert.ok((await api("/v1/area/collection/plan", request)).totalUnits > 0);
  const { snapshot, output } = await run(request);
  assert.equal(snapshot.state, "completed", JSON.stringify(snapshot.recentErrors));
  assert.ok(output.successResults.length > 0);
  assert.ok(discovered.length > 0);
  await api("/v2/plugins/panoone.gsv/disable", {});
  assert.match((await api("/v1/area/collection/plan", request, 409)).message, /panoone\.gsv/);
});

test("a Google Maps API key keeps area jobs on the in-process collector", { timeout: 60_000 }, async (t) => {
  const world = neighbourhood("plugKey", X0, Y0);
  const root = tempRoot("panoone-area-key-");
  const fixture = await fixtureFor(t, gsvAreaRoutes(world.panoramas));
  const service = await start(t, root, { plugins: true, fixture, googleMapsKey: "fixture-maps-key" });
  const { snapshot } = await service.run(areaRequest(world.region, join(root, "out")));
  assert.ok(terminal(snapshot));
  assert.ok(fixture.requests.length > 0, "the execution child made the requests");
  assert.deepEqual(service.discovered, []);
});

test("proxy exceptions keep an area job on the in-process collector", { timeout: 60_000 }, async (t) => {
  const world = neighbourhood("plugBypass", X0, Y0);
  const root = tempRoot("panoone-area-bypass-");
  const fixture = await fixtureFor(t, gsvAreaRoutes(world.panoramas));
  const service = await start(t, root, { plugins: true, fixture });
  const request = areaRequest(world.region, join(root, "out"));
  request.options.noProxy = "example.test";
  const { snapshot, output } = await service.run(request);
  assert.equal(snapshot.state, "completed", JSON.stringify(snapshot.recentErrors));
  assert.ok(output.successResults.length >= 5);
  assert.deepEqual(service.discovered, []);
});
