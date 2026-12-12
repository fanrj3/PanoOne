// Benchmark workloads for the 0.6.6 reference numbers (design §18). Each one maps to a
// budget there and runs the same entry point the product uses, with 0.6.6 defaults
// unless a workload says otherwise. Setup (services, saved metadata) is not timed;
// measure() is.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { areaPanorama, atTile, gsvAreaRoutes } from "../fixtures/cassettes/gsv-area.mjs";
import { gsvRoutes, panorama, TILE_SIZE } from "../fixtures/cassettes/gsv.mjs";
import { GRAPH_HOST, THUMB_HOST, graphBody, image, mapillaryRoutes, savedRecord } from "../fixtures/cassettes/mapillary.mjs";
import { depthPayload } from "../fixtures/depth.mjs";
import { tileOf } from "../fixtures/mvt.mjs";
import { gradientPng, seedColour } from "../fixtures/png.mjs";
import { quickFetchRequest, startAreaService } from "../goldens/area-service.mjs";
import { MAPILLARY_BENCH_CDN } from "./latency.mjs";

export const FIXTURE_TOKEN = "MLY|0000000000000000|fixture";
const PAIRING_CODE = "246810";

// A few prebuilt images per size: encoding one per request would make the fixture
// server, not the code under test, the bottleneck.
const pools = new Map();
function pooledImage(width, height, key) {
  const name = `${width}x${height}`;
  if (!pools.has(name)) pools.set(name, Array.from({ length: 4 }, (_, index) => gradientPng(width, height, seedColour(`${name}/${index}`))));
  const pool = pools.get(name);
  let hash = 0;
  for (const char of key) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return pool[hash % pool.length];
}
const tileBody = (panoid, zoom, x, y) => pooledImage(TILE_SIZE, TILE_SIZE, `${panoid}/${zoom}/${x}/${y}`);
const thumbBody = (item, size, width, height) => pooledImage(width, height, `${item.id}/${size}`);

function files(directory, pattern) {
  try {
    return readdirSync(directory, { recursive: true }).map(String).filter((name) => pattern.test(name));
  } catch {
    return [];
  }
}

const lastLine = (stdout, prefix) => stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith(prefix)).at(-1) ?? "";

// --- GSV by pano ID --------------------------------------------------------------

const gsvPanoramas = (prefix, count, extra = {}) => Array.from({ length: count }, (_, index) =>
  panorama(`${prefix}${String(index).padStart(4, "0")}`.padEnd(22, "0"),
    { lat: 31.2 + index / 1000, lon: 121.47, rawHeading: (index * 37) % 360, ...extra }));

function gsvStandalone({ name, budget, count, depth, kernel = false, nodes = 0 }) {
  const panoramas = gsvPanoramas(depth ? "gsvBenchDepth" : "gsvBench", count, depth ? { depth: depthPayload() } : {});
  return {
    name,
    budget,
    workload: `panoon-tui ${kernel ? "acquisition start" : "download --provider google"}: ${count} panoramas at zoom 3 (32 tiles each), resized to 2048x1024, ${nodes ? `${nodes} P4 executors (8 tasks each)` : "16 workers"}${depth ? ", depth maps" : ""}`,
    env: depth || kernel ? { PANOON_MAPILLARY_PYTHON: process.env.PANOONE_GOLDEN_PYTHON || "python" } : {},
    optIn: kernel,
    routes: () => gsvRoutes(panoramas, { tileBody }),
    tileHost: "streetviewpixels-pa.googleapis.com",
    async start(context) {
      if (!kernel) return;
      const { workspace, python, exec, bin, start, tui, waitFor } = context;
      const workerBinary = process.env.PANOONE_BENCH_WORKER || bin("panoon-worker");
      const input = join(workspace, "input.json");
      writeFileSync(input, JSON.stringify(panoramas.map(({ id, lat, lon, rawHeading }) => ({
        id, panoid: id, lat, lon, heading: rawHeading,
      }))));
      const prepared = await exec(python, ["-u", "mapillary-runtime/fetch.py"], {
        input: JSON.stringify({ action: "session_import", provider: "google", parentDir: workspace, name: "GSV benchmark", inputPaths: [input] }),
      });
      if (prepared.code !== 0) throw new Error(`GSV project preparation failed: ${prepared.stderr}`);
      const project = prepared.stdout.split(/\r?\n/).filter(Boolean)
        .map((line) => JSON.parse(line)).find((event) => event.workspace?.workspaceDir)?.workspace;
      if (!project) throw new Error("GSV project preparation did not return a workspace");
      const settings = join(workspace, "acquisition-settings.json");
      writeFileSync(settings, JSON.stringify({
        sourceSizeMode: "manual", zoom: 3, resizeWidth: 2048, resizeHeight: 1024, jpegQuality: 95,
        workers: 16, metadataRetries: 6, tileRetries: 4,
        namingTemplate: "{source_id}.jpg", saveDepthMaps: Boolean(depth), saveDepthMapMetadata: Boolean(depth),
      }));
      const { server } = await startAreaService({
        ...context,
        start: (service, command, args, env) => start(service, command, args, {
          ...env, PANOONE_PYTHON: python, PANOON_WORKER_BINARY: workerBinary,
        }),
      });
      if (nodes) {
        const command = async (...args) => {
          const result = await tui(["--server", server, ...args]);
          if (result.code !== 0) throw new Error(`P4 setup failed for ${args.join(" ")}: ${result.stderr}`);
          return JSON.parse(result.stdout);
        };
        const pairing = await command("workers", "pairing", "open");
        const ids = new Set();
        for (let index = 0; index < nodes; index += 1) {
          const id = `benchmark-${index + 1}`;
          ids.add(id);
          start(id, workerBinary, ["run-p4", pairing.joinUrl, id], {
            PANOON_DIAGNOSTICS_DIR: join(workspace, id, "diagnostics"),
          }, { input: JSON.stringify({ code: pairing.code, nodeName: id, concurrency: 8, network: { mode: "direct" } }) });
        }
        await waitFor(`${nodes} P4 executors`, async () => (await command("workers", "p4", "list"))
          .executors.filter(({ nodeId }) => ids.has(nodeId)).length === nodes);
        await command("workers", "pairing", "close");
      }
      return { server, project, settings };
    },
    measure({ tui, output, fixture, server, project, settings }) {
      if (kernel) return tui([
        "--server", server, "acquisition", "start", project.workspaceDir, "--revision", project.revision,
        "--settings", settings, "--output-dir", output, "--asset", "image",
        ...(depth ? ["--asset", "depth/gsv"] : []), ...(nodes ? ["--p4"] : []), "--wait",
      ]);
      return tui(["download", "--provider", "google",
        "--inline", panoramas.map((pano) => pano.id).join("\n"), "--output", output,
        "--proxy-port", String(fixture.port), ...(depth ? ["--depth-maps"] : [])]);
    },
    check({ output }, result) {
      const images = files(output, /\.jpg$/).length;
      const depthMaps = files(output, /\.depthmap\.png$/).length;
      const depthSidecars = files(output, /\.depthmap\.json$/).length;
      const ok = result.code === 0 && images === count && (!depth || (depthMaps === count && depthSidecars === count));
      return { ok, detail: `exit ${result.code}, ${images} images${depth ? `, ${depthMaps} depth maps, ${depthSidecars} depth sidecars` : ""}` };
    },
  };
}

function gsvNodeMode({ name, budget, count, workers, depth }) {
  const panoramas = gsvPanoramas(depth ? "gsvNodeDepth" : "gsvNode", count, depth ? { depth: depthPayload() } : {});
  const names = Array.from({ length: workers }, (_, index) => `worker-${index + 1}`);
  return {
    name,
    budget,
    workload: `Node mode: panoon-worker controller and ${workers} panoon-worker run processes (8 tasks each, the default); panoon-tui workers job create and poll: ${count} panoramas at zoom 3, 2048x1024${depth ? ", depth maps" : ""}`,
    env: { PANOON_MAPILLARY_PYTHON: process.env.PANOONE_GOLDEN_PYTHON || "python" },
    routes: () => gsvRoutes(panoramas, { tileBody }),
    tileHost: "streetviewpixels-pa.googleapis.com",
    async start({ start, bin, freePort, waitFor, workspace }) {
      const port = await freePort();
      const server = `http://127.0.0.1:${port}`;
      start("controller", bin("panoon-worker"), [
        "controller", "--port", String(port), "--pairing-code", PAIRING_CODE,
        "--node", process.execPath, "--service-script", "service-runtime/server.js",
      ], { PANOON_AREA_JOB_STATE_FILE: join(workspace, "service", "area-jobs.json"), PANOON_LAN_DISCOVERY: "0" });
      await waitFor("the controller", async () => (await fetch(`${server}/v1/capabilities`)).ok);
      // Each worker gets its own diagnostics folder, as a worker on its own machine has:
      // worker processes sharing one folder collide on its files (findings F-030).
      for (const worker of names) {
        start(worker, bin("panoon-worker"), [
          "run", "--server", server, "--pairing-code", PAIRING_CODE, "--name", worker,
          "--real", "--proxy-mode", "direct", "--temp-dir", join(workspace, worker),
        ], { PANOON_DIAGNOSTICS_DIR: join(workspace, worker, "diagnostics") });
      }
      await waitFor(`${workers} workers`, async () => {
        const body = await (await fetch(`${server}/v1/distributed/workers`)).json();
        const list = Array.isArray(body) ? body : body.workers ?? body.nodes ?? [];
        return list.filter((item) => names.includes(item.name) && !["offline", "disconnected", "left"].includes(item.state ?? item.status)).length === workers;
      });
      return { server };
    },
    async measure({ tui, server, output }) {
      const created = await tui(["--server", server, "workers", "job", "create",
        "--inline", panoramas.map((pano) => pano.id).join("\n"), "--output", output, "--name", "benchmark",
        ...(depth ? ["--depth-maps"] : [])]);
      const jobId = created.stdout.match(/created distributed job (\S+)/)?.[1];
      if (!jobId) return created;
      const polled = await tui(["--server", server, "workers", "job", "poll", jobId, "--interval-ms", "250"]);
      return { code: polled.code, stdout: `${created.stdout}\n${polled.stdout}`, stderr: `${created.stderr}${polled.stderr}` };
    },
    check({ output }, result) {
      const state = lastLine(result.stdout, "distributed job state=");
      const images = files(output, /\.jpg$/).length;
      const ok = result.code === 0 && /state=completed\b/.test(state) && images === count;
      return { ok, detail: `${state.split(" ").slice(0, 5).join(" ")}; ${images} images` };
    },
  };
}

// --- GSV area collection (desktop path) -------------------------------------------

function areaWorld(prefix, x0, y0, size) {
  const panoramas = [];
  for (let tx = 0; tx < size; tx += 1) {
    for (let ty = 0; ty < size; ty += 1) {
      [[0.25, 0.3], [0.6, 0.5], [0.4, 0.8]].forEach(([fx, fy], index) => {
        panoramas.push(areaPanorama(`${prefix}${tx}x${ty}n${index}`.padEnd(22, "0"), { at: atTile(x0 + tx + fx, y0 + ty + fy) }));
      });
    }
  }
  const edge = 0.1;
  const region = [
    atTile(x0 + edge, y0 + edge), atTile(x0 + size - edge, y0 + edge),
    atTile(x0 + size - edge, y0 + size - edge), atTile(x0 + edge, y0 + size - edge),
  ];
  return { panoramas, region };
}

function gsvArea({ name, budget, mode, size, kernel = false }) {
  const world = areaWorld(mode === "tile" ? "gsvBenchTile" : "gsvBenchSample", 109762, 53556, size);
  return {
    name,
    budget,
    workload: `${kernel ? "Kernel source discovery and saved project import" : "Desktop area collection (Python quick_fetch and the local service)"}, ${mode} mode, planner v2, 100 m spacing, a region over ${size}x${size} coverage tiles with ${world.panoramas.length} panoramas`,
    env: {},
    optIn: kernel,
    routes: () => gsvAreaRoutes(world.panoramas),
    async start(context) {
      const { server } = await startAreaService({
        ...context,
        start: (service, command, args, env) => context.start(service, command, args, {
          ...env, PANOON_MAPILLARY_PYTHON: context.python,
        }),
      });
      const token = kernel ? readFileSync(join(context.workspace, "kernel", "tokens", new URL(server).port, "cli.token"), "utf8").trim() : undefined;
      return { server, token };
    },
    async measure({ python, exec, output, server, token }) {
      const request = quickFetchRequest({
        server, region: world.region, outputPath: join(output, "area.json"), mode, version: "gsv-collection-units-v2", spacing: 100,
      });
      if (!kernel) return exec(python, ["mapillary-runtime/fetch.py"], { input: JSON.stringify(request) });
      const { regionGeometry, collectionMode, collectionPlannerVersion, samplingIntervalMeters, radiusMultiplier,
        searchRadiusMeters, includeHistory, includeAdjacent, outdoorOnly } = request;
      const response = await fetch(`${server}/v2/sources/gsv/discover`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({
          region: regionGeometry,
          settings: { collectionMode, collectionPlannerVersion, samplingIntervalMeters, radiusMultiplier,
            searchRadiusMeters, includeHistory, includeAdjacent, outdoorOnly },
          project: { parentDir: output, name: "GSV discovery benchmark" },
        }),
        signal: AbortSignal.timeout(120_000),
      });
      const body = await response.text();
      return response.ok ? { code: 0, stdout: body, stderr: "" } : { code: response.status, stdout: "", stderr: body };
    },
    check(_context, result) {
      if (kernel) {
        if (result.code !== 0) return { ok: false, detail: `HTTP ${result.code}` };
        const { records, result: scan, workspace } = JSON.parse(result.stdout);
        const ok = records > 0 && scan?.summary?.records === records && scan?.summary?.completeness === "complete"
          && workspace?.summary?.count === records && (mode !== "tile" || records === world.panoramas.length);
        return { ok, detail: `HTTP 200, ${records} records, ${scan?.summary?.completeness} coverage` };
      }
      const done = result.stdout.split(/\r?\n/).map((line) => { try { return JSON.parse(line); } catch { return null; } })
        .find((event) => event?.workspace);
      const count = done?.workspace?.count ?? 0;
      return { ok: result.code === 0 && count > 0, detail: `exit ${result.code}, ${count} records` };
    },
  };
}

// --- Mapillary ----------------------------------------------------------------------

// Sequences of images along west-east lines across a box of zoom-14 tiles.
function mapillaryWorld(sequences, perSequence) {
  const bbox = [2.29, 48.845, 2.35, 48.875];
  const images = [];
  for (let s = 0; s < sequences; s += 1) {
    const lat = bbox[1] + ((s + 0.5) / sequences) * (bbox[3] - bbox[1]);
    for (let i = 0; i < perSequence; i += 1) {
      const lon = bbox[0] + ((i + 0.5) / perSequence) * (bbox[2] - bbox[0]);
      images.push(image(`4${String(s).padStart(5, "0")}${String(i).padStart(10, "0")}`, {
        sequence: `seqBench${String(s).padStart(4, "0")}`, lon: Math.round(lon * 1e7) / 1e7, lat: Math.round(lat * 1e7) / 1e7,
        width: 4096, height: 2048,
      }));
    }
  }
  const [west, south, east, north] = bbox;
  const corners = [tileOf(west, north, 14), tileOf(east, south, 14)];
  return { bbox, images, tiles: (corners[1].x - corners[0].x + 1) * (corners[1].y - corners[0].y + 1) };
}

function mapillaryDiscovery({ name, budget, sequences, perSequence }) {
  const world = mapillaryWorld(sequences, perSequence);
  return {
    name,
    budget,
    workload: `Mapillary discovery as the download job runs it (mapillary-runtime/fetch.py with the request core/mapillary.rs sends, 16 workers): ${world.tiles} zoom-14 tiles, ${sequences} sequences of ${perSequence} images`,
    env: {},
    routes: () => mapillaryRoutes(world.images, { thumbBody }),
    measure: ({ python, exec, output }) => exec(python, ["mapillary-runtime/fetch.py"], {
      input: JSON.stringify({ accessToken: FIXTURE_TOKEN, bbox: world.bbox, outputDir: output, workers: 16, timeoutSecs: 20, retries: 3, proxyUrl: null }),
    }),
    check({ output }, result) {
      const found = files(output, /images\.json$/);
      return { ok: result.code === 0 && found.length > 0, detail: `exit ${result.code}, ${found.length ? "images.json written" : "no images.json"}` };
    },
  };
}

function mapillaryAcquisition({ name, budget, count, kernel = false }) {
  const world = mapillaryWorld(Math.ceil(count / 50), 50);
  const images = world.images.slice(0, count).map((item, index) => (index === 0 ? { ...item, expired: ["2048"] } : item));
  const cdnHost = kernel ? MAPILLARY_BENCH_CDN : THUMB_HOST;
  const withCdnHost = (record) => Object.fromEntries(Object.entries(record).map(([key, value]) =>
    [key, key.startsWith("thumb_") ? value.replace(THUMB_HOST, cdnHost) : value]));
  const expiredId = images[0].id;
  return {
    name,
    budget,
    workload: `panoon-tui ${kernel ? "acquisition start from a saved Mapillary revision" : "download --provider mapillary from saved metadata"}: ${count} images at size 2048 (2048x1024 thumbnails), 16 workers, one saved link expired and refreshed through the Graph API`,
    env: { MAPILLARY_ACCESS_TOKEN: FIXTURE_TOKEN },
    optIn: kernel,
    routes() {
      const routes = mapillaryRoutes(images, { thumbBody });
      if (!kernel) return routes;
      return [
        ...routes.map((route) => route.host === THUMB_HOST ? { ...route, host: cdnHost } : route),
        {
          host: GRAPH_HOST, path: "/",
          respond({ query }) {
            if (query.ids !== expiredId) return { status: 400 };
            return { body: { [expiredId]: withCdnHost(graphBody(images[0])) } };
          },
        },
      ];
    },
    prepare: ({ workspace }) => writeFileSync(join(workspace, "saved-metadata.json"),
      JSON.stringify(images.map((item) => withCdnHost(savedRecord(item))))),
    async start(context) {
      if (!kernel) return;
      const { workspace, python, exec, bin, start } = context;
      const prepared = await exec(python, ["-u", "mapillary-runtime/fetch.py"], {
        input: JSON.stringify({ action: "session_import", provider: "mapillary", parentDir: workspace,
          name: "Mapillary benchmark", inputPaths: [join(workspace, "saved-metadata.json")] }),
      });
      if (prepared.code !== 0) throw new Error(`Mapillary project preparation failed: ${prepared.stderr}`);
      const project = prepared.stdout.split(/\r?\n/).filter(Boolean)
        .map((line) => JSON.parse(line)).find((event) => event.workspace?.workspaceDir)?.workspace;
      if (!project) throw new Error("Mapillary project preparation did not return a workspace");
      const settings = join(workspace, "acquisition-settings.json");
      writeFileSync(settings, JSON.stringify({
        imageSize: "2048", resizeWidth: 0, resizeHeight: 0, jpegQuality: 95,
        workers: 16, metadataRetries: 6, tileRetries: 4, imageSubdir: "mapillary",
        namingTemplate: "{lat},{lon}_{year}-{month}_{panoid}_d{heading}_z{zoom}.jpg",
      }));
      const { server } = await startAreaService({
        ...context,
        start: (service, command, args, env) => start(service, command, args, {
          ...env, PANOONE_PYTHON: python, PANOON_MAPILLARY_PYTHON: python,
          PANOON_WORKER_BINARY: process.env.PANOONE_BENCH_WORKER || bin("panoon-worker"),
          PANOON_DISTRIBUTED_STATE_FILE: join(workspace, "service", "distributed.json"),
        }),
      });
      return { server, project, settings };
    },
    measure({ tui, workspace, output, server, project, settings }) {
      if (kernel) return tui(["--server", server, "acquisition", "start", project.workspaceDir,
        "--revision", project.revision, "--settings", settings, "--output-dir", output, "--wait"]);
      return tui(["download", "--provider", "mapillary", "--mapillary-metadata-file",
        join(workspace, "saved-metadata.json"), "--output", output, "--mapillary-size", "2048"]);
    },
    check({ output, fixture }, result) {
      const saved = files(output, /\.jpg$/).length;
      const expired = fixture.requests.filter(({ host, status }) => host === cdnHost && status === 403).length;
      const refreshed = fixture.requests.filter(({ host, status }) => host === GRAPH_HOST && status === 200).length;
      const ok = result.code === 0 && saved === count && expired === 1 && refreshed === 1 && !fixture.misses.length;
      return { ok, detail: `exit ${result.code}, ${saved} images, ${expired} expired, ${refreshed} Graph responses, ${fixture.misses.length} unmatched requests` };
    },
  };
}

export const WORKLOADS = [
  gsvStandalone({ name: "gsv-ids-standalone", budget: "GSV ID-list acquisition wall time, standalone; GSV tile throughput", count: 100 }),
  gsvStandalone({ name: "gsv-ids-kernel-standalone", budget: "GSV ID-list acquisition wall time, standalone; GSV tile throughput", count: 100, kernel: true }),
  gsvNodeMode({ name: "gsv-ids-node-2", budget: "GSV ID-list acquisition wall time, Node mode with 2 workers", count: 100, workers: 2 }),
  gsvStandalone({ name: "gsv-depth-standalone", budget: "GSV acquisition with depth maps, standalone", count: 50, depth: true }),
  gsvStandalone({ name: "gsv-depth-kernel-standalone", budget: "GSV acquisition with depth maps, standalone", count: 50, depth: true, kernel: true }),
  gsvNodeMode({ name: "gsv-depth-node-4", budget: "GSV acquisition with depth maps, Node mode with 4 workers", count: 50, workers: 4, depth: true }),
  gsvStandalone({ name: "gsv-depth-kernel-node-4", budget: "GSV acquisition with depth maps, Node mode with 4 workers", count: 50, depth: true, kernel: true, nodes: 4 }),
  gsvArea({ name: "gsv-area-tile", budget: "GSV area collection wall time (tile mode)", mode: "tile", size: 8 }),
  gsvArea({ name: "gsv-area-sample", budget: "GSV area collection wall time (sample mode)", mode: "sample", size: 4 }),
  gsvArea({ name: "gsv-area-kernel-tile", budget: "GSV area collection wall time (tile mode)", mode: "tile", size: 8, kernel: true }),
  gsvArea({ name: "gsv-area-kernel-sample", budget: "GSV area collection wall time (sample mode)", mode: "sample", size: 4, kernel: true }),
  mapillaryDiscovery({ name: "mapillary-discovery", budget: "Mapillary discovery wall time", sequences: 60, perSequence: 25 }),
  mapillaryAcquisition({ name: "mapillary-acquisition", budget: "Mapillary acquisition wall time, including one forced URL expiry", count: 200 }),
  mapillaryAcquisition({ name: "mapillary-acquisition-kernel", budget: "Mapillary acquisition wall time, including one forced URL expiry", count: 200, kernel: true }),
];
