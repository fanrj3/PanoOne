#!/usr/bin/env node
// Runs a bundled source plugin end to end, as POST /v2/sources/{namespace}/discover
// does: PluginService.discover → records.jsonl → the data engine's session_import.
//
//   node scripts/plugins/run-source.mjs <namespace> <parentDir> <west> <south> <east> <north> [--fixture]
//
// Python plugins run on PANOONE_PYTHON and the import on PANOON_MAPILLARY_PYTHON
// (both: the bundled CPython in development). Mapillary reads MAPILLARY_ACCESS_TOKEN.
// --fixture serves Mapillary from the synthetic cassette (Paris) instead of the network.
// Plugin state (Mapillary's tile and sequence cache) stays in <parentDir>/.plugin-state,
// so running the same region again resumes.
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createMetadataManager } from "../../service-runtime/metadata/manager.js";
import { PluginInstaller } from "../../service-runtime/plugins/plugin-installer.js";
import { PluginService } from "../../service-runtime/plugins/plugin-service.js";

const args = process.argv.slice(2);
const useFixture = args.includes("--fixture");
const [namespace, parentDir, ...box] = args.filter((arg) => arg !== "--fixture");
if (!namespace || !parentDir || box.length !== 4) {
  console.error("usage: run-source.mjs <namespace> <parentDir> <west> <south> <east> <north> [--fixture]");
  process.exit(2);
}
const [west, south, east, north] = box.map(Number);
const region = { type: "Polygon", coordinates: [[[west, south], [east, south], [east, north], [west, north], [west, south]]] };

let fixture = null;
if (useFixture) {
  const { startFixtureServer } = await import("../fixtures/fixture-server.mjs");
  const { image, mapillaryRoutes } = await import("../fixtures/cassettes/mapillary.mjs");
  fixture = await startFixtureServer({ routes: mapillaryRoutes([
    image("1000000000000001", { sequence: "seqA", lon: 2.2945, lat: 48.8584 }),
    image("1000000000000002", { sequence: "seqA", lon: 2.2950, lat: 48.8590 }),
    image("1000000000000003", { sequence: "seqB", lon: 2.2960, lat: 48.8600 }),
  ], { pageSize: { seqA: 1 } }) });
}

const stateDir = join(parentDir, ".plugin-state");
await mkdir(stateDir, { recursive: true });
const service = new PluginService({
  installer: new PluginInstaller({ dir: stateDir }),
  stateDir,
  bundledDir: fileURLToPath(new URL("../../plugins", import.meta.url)),
  runtimes: { node: process.execPath, ...(process.env.PANOONE_PYTHON ? { python: process.env.PANOONE_PYTHON } : {}) },
  ...(fixture ? { fixtureOrigin: fixture.origin, env: { MAPILLARY_ACCESS_TOKEN: "fixture-token" } } : {}),
  log: (level, event, fields) => {
    if (level !== "debug" && event !== "egress.request") console.error(`[${level}] ${event} ${JSON.stringify(fields).slice(0, 300)}`);
  },
});
await service.start();
const work = await mkdtemp(join(tmpdir(), "panoone-discover-"));
const file = join(work, "records.jsonl");
const out = createWriteStream(file);
let count = 0;
let shown = 0;
const started = Date.now();
try {
  let source;
  const result = await service.discover(namespace, { region, settings: {} }, {
    timeoutMs: 60 * 60_000,
    onSource: (value) => { source = value; },
    onProgress: (progress) => {
      if (Date.now() - shown < 2000) return;
      shown = Date.now();
      console.error(`progress ${JSON.stringify(progress)}`);
    },
    onRecords: ({ records }) => {
      for (const record of records) out.write(`${JSON.stringify(record)}\n`);
      count += records.length;
    },
  });
  await new Promise((resolve) => out.end(resolve));
  console.log(`discovered ${count} records in ${((Date.now() - started) / 1000).toFixed(1)} s: ${JSON.stringify(result)}`);
  if (count) {
    await mkdir(parentDir, { recursive: true });
    const metadata = createMetadataManager();
    const job = metadata.submit("session_import", {
      provider: source.provider, inputPaths: [file], pluginRecords: true,
      sourcePlugin: source.identity,
      parentDir, name: `${namespace}-${Date.now()}`,
    });
    const workspace = await metadata.result(job.jobId);
    console.log(`imported into ${workspace.workspaceDir}`);
  }
} catch (error) {
  console.error(`failed: ${error.message} ${JSON.stringify(error.data ?? {})}`);
  process.exitCode = 1;
} finally {
  out.destroy();
  await service.shutdown();
  await fixture?.close();
  await rm(work, { recursive: true, force: true });
}
