import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { test } from "node:test";
import { gsvRoutes, panorama } from "../../scripts/fixtures/cassettes/gsv.mjs";
import { depthPayload } from "../../scripts/fixtures/depth.mjs";
import { startFixtureServer } from "../../scripts/fixtures/fixture-server.mjs";
import { listenOnFetchablePort } from "../listen-support.mjs";
import { createMetadataManager } from "../metadata/manager.js";
import { tokenFilePaths } from "../kernel-api/kernel-api.js";
import { createServer } from "../server.js";
import { parseCsvManifest } from "./artifacts.js";

const worker = process.env.PANOONE_P4_WORKER;
const tui = process.env.PANOONE_P4_TUI;
const fixtureBuild = process.env.PANOONE_P4_TRANSFER_FIXTURE === "1";

async function eventually(check) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(75);
  }
  throw new Error("timed out waiting for GSV acquisition");
}

async function files(root, directory = root) {
  const entries = await readdir(directory, { withFileTypes: true });
  const names = await Promise.all(entries.map((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? files(root, path) : [relative(root, path)];
  }));
  return names.flat().sort();
}

test("the GSV plugin produces matching images and depth through local and two p4 executors", {
  skip: !(worker && tui && fixtureBuild) && "Use the local test-fixtures worker and TUI builds",
  timeout: 90_000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "panoone-gsv-p4-"));
  const levels = [[256, 512], [512, 1024], [768, 1536]];
  const panoramas = ["P4Alpha", "P4Beta"].map((id) => panorama(id.padEnd(22, "0"), { levels, depth: depthPayload() }));
  let holdRemoteMetadata = false;
  let checkLocalConcurrency = true;
  let activeLocalMetadata = 0;
  let localMetadataOverlapped = false;
  const { promise: bothLocalMetadata, resolve: releaseLocalMetadata } = Promise.withResolvers();
  const { promise: bothNodesLeased, resolve: releaseMetadata } = Promise.withResolvers();
  const invalidMetadataId = "P4Invalid".padEnd(22, "0");
  const missingId = "P4Missing".padEnd(22, "0");
  const routes = gsvRoutes([...panoramas, panorama(invalidMetadataId, { metadata: "garbage" })]).map((route) => route.respond ? {
    ...route,
    async respond(...args) {
      if (checkLocalConcurrency && route.path === "/maps/photometa/v1" && !localMetadataOverlapped) {
        activeLocalMetadata += 1;
        if (activeLocalMetadata > 1) {
          localMetadataOverlapped = true;
          releaseLocalMetadata();
        }
        try {
          await Promise.race([bothLocalMetadata, delay(5000, undefined, { ref: false })]);
        } finally {
          activeLocalMetadata -= 1;
        }
      }
      if (holdRemoteMetadata && route.path === "/maps/photometa/v1") await bothNodesLeased;
      return route.respond(...args);
    },
  } : route);
  const fixture = await startFixtureServer({ routes });
  const previous = process.env.PANOONE_TEST_FIXTURE_ORIGIN;
  process.env.PANOONE_TEST_FIXTURE_ORIGIN = fixture.origin;
  const kernelDir = join(root, "kernel");
  const service = createServer({
    kernelDir, configDir: join(root, "config"), pluginsDir: join(root, "plugins"),
    workerBinaryPath: worker, areaJobStateFile: join(root, "state", "area.json"),
    distributedStateFile: join(root, "state", "distributed.json"),
  });
  t.after(async () => {
    releaseLocalMetadata();
    releaseMetadata();
    await service.shutdownAcquisitionJobs();
    await service.shutdownPlugins();
    service.closeAllConnections();
    await new Promise((resolve) => service.close(resolve));
    await fixture.close();
    if (previous === undefined) delete process.env.PANOONE_TEST_FIXTURE_ORIGIN;
    else process.env.PANOONE_TEST_FIXTURE_ORIGIN = previous;
    await rm(root, { recursive: true, force: true });
  });
  const port = await listenOnFetchablePort(service);
  const url = `http://127.0.0.1:${port}`;
  const command = async (...args) => {
    const { stdout } = await promisify(execFile)(tui, ["--server", url, ...args], {
      env: { ...process.env, PANOONE_KERNEL_DIR: kernelDir }, windowsHide: true,
    }).catch((error) => {
      if (error.stdout?.trim().startsWith("{")) throw new Error(error.stdout.trim(), { cause: error });
      throw error;
    });
    return JSON.parse(stdout);
  };
  const input = join(root, "input.json");
  await writeFile(input, JSON.stringify(panoramas.map((record) => ({
    id: record.id, panoid: record.id, lat: record.lat, lon: record.lon, heading: record.rawHeading,
  }))));
  const metadata = createMetadataManager();
  let project;
  let prepared;
  try {
    const imported = metadata.submit("session_import", {
      parentDir: root, name: "GSV p4 fixture", provider: "google", inputPaths: [input],
    });
    project = await metadata.result(imported.jobId);
    const preparation = metadata.submit("session_prepare_download", {
      workspaceDir: project.workspaceDir, revision: project.revision,
      mode: "local", engine: "acquisition", acquisitionExecution: "p4",
    });
    prepared = (await metadata.result(preparation.jobId)).download;
    assert.equal(prepared.acquisitionExecution, "p4");
    const reopened = metadata.submit("session_open", { workspaceDir: project.workspaceDir });
    const history = (await metadata.result(reopened.jobId)).manifest.downloads;
    assert.equal(history.find(({ id }) => id === prepared.id)?.acquisitionExecution, "p4");
  } finally {
    await metadata.shutdown();
  }
  assert.ok(project.workspaceDir, JSON.stringify(project));
  const settings = join(root, "settings.json");
  const baseSettings = { zoom: 1, workers: 2, namingTemplate: "{source_id}.jpg", resizeWidth: 0, resizeHeight: 0 };
  const depthSettings = { ...baseSettings, saveDepthMaps: true, saveDepthMapMetadata: true };
  await writeFile(settings, JSON.stringify({ ...depthSettings, workers: 1, autoWorkers: true }));
  const acquisition = ["acquisition", "start", project.workspaceDir, "--asset", "image", "--asset", "depth/gsv", "--settings", settings];
  const localDir = join(root, "local");
  const remoteDir = prepared.outputDir;
  const local = await command(...acquisition, "--output-dir", localDir, "--wait");
  checkLocalConcurrency = false;
  assert.equal(local.state, "completed", JSON.stringify(local));
  assert.equal(localMetadataOverlapped, true, "Automatic workers should override the single-worker setting");
  await writeFile(settings, JSON.stringify(depthSettings));

  const pairing = await command("workers", "pairing", "open");
  assert.equal(pairing.localOnly, true);
  const nodeIds = ["fixture-a", "fixture-b"];
  const children = nodeIds.map((nodeId) => {
    const child = spawn(worker, ["run-p4", pairing.joinUrl, nodeId], { windowsHide: true });
    const stopped = once(child, "close");
    child.stdin.end(JSON.stringify({ code: pairing.code, nodeName: nodeId, concurrency: 2, network: { mode: "direct" } }));
    child.stdout.resume();
    child.stderr.resume();
    return { child, stopped };
  });
  t.after(() => children.forEach(({ child }) => child.kill()));
  await eventually(async () => (await command("workers", "p4", "list")).executors.length === nodeIds.length);
  await command("workers", "pairing", "close");
  holdRemoteMetadata = true;
  const remote = await command(...acquisition, "--output-dir", remoteDir, "--p4");
  const token = (await readFile(tokenFilePaths(kernelDir, port).cli, "utf8")).trim();
  const get = async (path) => {
    const response = await fetch(`${url}${path}`, { headers: { authorization: `Bearer ${token}` } });
    assert.equal(response.status, 200);
    return response.json();
  };
  const activeNodes = new Set();
  const task = await eventually(async () => {
    const { executors } = await get("/v2/nodes/executors");
    executors.filter(({ activeLeases }) => activeLeases.length).forEach(({ nodeId }) => activeNodes.add(nodeId));
    if (activeNodes.size === nodeIds.length) {
      holdRemoteMetadata = false;
      releaseMetadata();
    }
    const status = await get(`/v2/tasks/${remote.id}`);
    return !["queued", "running"].includes(status.state) && status;
  });
  assert.equal(task.state, "completed", JSON.stringify(task));
  assert.equal(task.progress.completed, panoramas.length * 2);
  assert.deepEqual([...activeNodes].sort(), nodeIds);
  const published = await files(remoteDir);
  assert.deepEqual(published, await files(localDir));
  assert.equal(published.filter((name) => name.endsWith(".jpg")).length, 2);
  assert.equal(published.filter((name) => name.endsWith(".png")).length, 2);
  for (const path of published) {
    const remoteFile = await readFile(join(remoteDir, path));
    const localFile = await readFile(join(localDir, path));
    if (path.endsWith(".depthmap.json")) {
      const { generatedAtMillis: remoteTime, ...remoteDepth } = JSON.parse(remoteFile);
      const { generatedAtMillis: localTime, ...localDepth } = JSON.parse(localFile);
      assert.ok(Number.isSafeInteger(remoteTime) && Number.isSafeInteger(localTime));
      assert.deepEqual(remoteDepth, localDepth, path);
    } else {
      assert.deepEqual(remoteFile, localFile, path);
    }
  }
  const manifest = await readFile(task.result.manifestPath, "utf8");
  for (const record of panoramas) assert.match(manifest, new RegExp(record.id));
  await Promise.all(nodeIds.map((id) => command("workers", "p4", "control", id, "drain")));
  assert.deepEqual(await Promise.all(children.map(async ({ stopped }) => (await stopped)[0])), [0, 0]);

  const { sources } = await get("/v2/sources");
  const { postprocessors } = await get("/v2/postprocessors");
  assert.ok(sources.find(({ namespace }) => namespace === "gsv").capabilities.assets.includes("depth/gsv"));
  assert.ok(postprocessors.some(({ pluginId, name }) => pluginId === "panoone.gsv-depth" && name === "decode"));

  for (const saveDepthMaps of [true, false]) {
    const outputDir = join(root, saveDepthMaps ? "png-only" : "json-only");
    await writeFile(settings, JSON.stringify({ ...baseSettings, saveDepthMaps, saveDepthMapMetadata: !saveDepthMaps }));
    const result = await command(...acquisition, "--output-dir", outputDir, "--wait");
    assert.equal(result.state, "completed", JSON.stringify(result));
    const artifacts = await files(outputDir);
    assert.equal(artifacts.filter((name) => name.endsWith(".jpg")).length, panoramas.length);
    assert.equal(artifacts.filter((name) => name.endsWith(".depthmap.png")).length, saveDepthMaps ? panoramas.length : 0);
    const sidecars = artifacts.filter((name) => name.endsWith(".depthmap.json"));
    assert.equal(sidecars.length, saveDepthMaps ? 0 : panoramas.length);
    for (const name of sidecars) {
      const sidecar = JSON.parse(await readFile(join(outputDir, name), "utf8"));
      assert.equal(sidecar.status, "available");
      assert.ok(sidecar.depthMapWidth > 0);
    }
    const rows = parseCsvManifest(await readFile(result.result.manifestPath, "utf8"));
    assert.equal(rows.length, panoramas.length);
    assert.ok(rows.every((row) => row.depthMapStatus === (saveDepthMaps ? "saved" : "disabled") && Number(row.depthMapWidth) > 0));
  }
  await t.test("standalone acquisition downloads GSV IDs without a project", async () => {
    const ids = panoramas.map(({ id }) => id);
    const outputDir = join(root, "standalone");
    const firstRequest = fixture.requests.length;
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const parsed = await fetch(`${url}/v2/sources/gsv/parse-ids`, {
      method: "POST", headers,
      body: JSON.stringify({ text: [`https://maps.google.com/?panoid=${ids[0]}`, ids[1], missingId, invalidMetadataId].join("\n") }),
    });
    assert.equal(parsed.status, 200);
    const inputs = await parsed.json();
    assert.deepEqual(inputs, { ids: [...ids, missingId, invalidMetadataId], invalid: [], duplicates: 0 });
    const response = await fetch(`${url}/v2/acquisitions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        namespace: "gsv", ids: inputs.ids, assets: [{ kind: "image" }],
        acquireSettings: baseSettings, output: { directory: outputDir },
      }),
    });
    const submitted = await response.json();
    assert.equal(response.status, 202, JSON.stringify(submitted));
    const result = await eventually(async () => {
      const status = await get(`/v2/tasks/${submitted.id}`);
      return !["queued", "running"].includes(status.state) && status;
    });
    assert.equal(result.state, "completed_with_errors", JSON.stringify(result));
    assert.equal(result.progress.noStreetview, 1);
    assert.equal(result.progress.noMetadata, 1);
    const rows = parseCsvManifest(await readFile(result.result.manifestPath, "utf8"));
    assert.deepEqual(rows.map(({ source_id, status }) => [source_id, status]), [
      ...ids.map((id) => [id, "success"]), [missingId, "no_streetview"], [invalidMetadataId, "no_metadata"],
    ]);
    const published = (await files(outputDir)).filter((name) => name.endsWith(".jpg"));
    assert.deepEqual(published, ids.map((id) => `${id}.jpg`).sort());
    const metadataRequests = fixture.requests.slice(firstRequest).filter(({ path }) => path === "/maps/photometa/v1");
    assert.equal(metadataRequests.length, ids.length + 2);
  });

  await t.test("automatic source sizing selects the expected zoom and output dimensions", async () => {
    const cases = [
      { width: 600, height: 300, zoom: 1, size: [600, 300] },
      { width: 1700, height: 850, zoom: 2, size: [1700, 850] },
      { width: 600, height: 0, zoom: 2, size: [1536, 768] },
      { width: 0, height: 300, zoom: 2, size: [1536, 768] },
      { width: 0, height: 0, zoom: 2, size: [1536, 768] },
    ];
    for (const { width, height, zoom, size } of cases) {
      await writeFile(settings, JSON.stringify({
        ...baseSettings, sourceSizeMode: "auto", zoom: 0, resizeWidth: width, resizeHeight: height,
        namingTemplate: "{panoid}_z{zoom}.jpg",
      }));
      const outputDir = join(root, `auto-${width}-${height}`);
      const result = await command("acquisition", "start", project.workspaceDir, "--asset", "image",
        "--settings", settings, "--output-dir", outputDir, "--wait");
      assert.equal(result.state, "completed", JSON.stringify(result));
      const rows = parseCsvManifest(await readFile(result.result.manifestPath, "utf8"));
      assert.deepEqual(rows.map((row) => [row.status, Number(row.zoom), Number(row.width), Number(row.height)]),
        panoramas.map(() => ["success", zoom, ...size]));
      assert.deepEqual((await files(outputDir)).filter((name) => name.endsWith(".jpg")),
        panoramas.map(({ id }) => `${id}_z${zoom}.jpg`).sort());
    }
  });
  assert.deepEqual(fixture.misses, []);
});
