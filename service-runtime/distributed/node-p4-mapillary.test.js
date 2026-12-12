import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { GRAPH_HOST, THUMB_HOST, graphBody, image, mapillaryRoutes, savedRecord } from "../../scripts/fixtures/cassettes/mapillary.mjs";
import { startFixtureServer } from "../../scripts/fixtures/fixture-server.mjs";
import { PluginInstaller } from "../plugins/plugin-installer.js";
import { PluginService } from "../plugins/plugin-service.js";
import { executeAcquisitionLease } from "./acquisition-execution.js";
import { startNodeP4Pairing } from "./node-p4-pairing.js";
import { listenOnFetchablePort } from "../listen-support.mjs";

const worker = process.env.PANOONE_P4_WORKER;
const python = process.env.PANOONE_PYTHON;
const fixtureBuild = process.env.PANOONE_P4_TRANSFER_FIXTURE === "1";

test("p4 retries an expired Mapillary image after a controller-only credential refresh", {
  skip: !(worker && python && fixtureBuild) && "Use the local test-fixtures worker and bundled Python",
  timeout: 60_000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "panoone-mapillary-p4-"));
  const syntheticToken = "mapillary-offline-test-token";
  const brokerToken = "offline-broker-test-token";
  let brokerReads = 0;
  const broker = createServer((request, response) => {
    if (request.method !== "GET" || request.url !== "/mapillary/accessToken"
        || request.headers.authorization !== `Bearer ${brokerToken}`) {
      response.writeHead(401).end();
      return;
    }
    brokerReads += 1;
    response.writeHead(200).end(syntheticToken);
  });
  const brokerPort = await listenOnFetchablePort(broker);
  t.after(() => new Promise((resolve) => {
    broker.close(resolve);
    broker.closeAllConnections();
  }));
  const item = image("390000000000001", { thumbs: ["256"], expired: ["256"], width: 256, height: 128 });
  const cdn = "scontent-p4.fbcdn.net";
  const replaceLinks = (record) => Object.fromEntries(Object.entries(record).map(([key, value]) => [
    key, key.startsWith("thumb_") ? value.replace(THUMB_HOST, cdn) : value,
  ]));
  let graphAuth = false;
  let cdnAuth = false;
  const thumbnail = mapillaryRoutes([item]).find(({ host }) => host === THUMB_HOST);
  const fixture = await startFixtureServer({ routes: [
    { host: cdn, path: thumbnail.path, respond(request, attempt) {
      cdnAuth ||= Boolean(request.headers.authorization || request.query.access_token);
      return thumbnail.respond(request, attempt);
    } },
    { host: GRAPH_HOST, path: "/", respond(request) {
      graphAuth = request.headers.authorization === `OAuth ${syntheticToken}`
        && request.query.ids === item.id;
      return { status: graphAuth ? 200 : 401, body: { [item.id]: replaceLinks(graphBody(item)) } };
    } },
  ] });
  const pluginDir = join(root, "plugins");
  const plugins = new PluginService({
    installer: new PluginInstaller({ dir: pluginDir }),
    bundledDir: fileURLToPath(new URL("../../plugins", import.meta.url)),
    stateDir: pluginDir, runtimes: { node: process.execPath, python },
    env: {}, fixtureOrigin: fixture.origin,
    desktopCredentialBroker: { port: brokerPort, token: brokerToken },
  });
  const controller = await startNodeP4Pairing({ workerBinary: worker, stateDir: join(root, "controller") });
  const url = `https://127.0.0.1:${controller.address.port}`;
  t.after(async () => {
    await controller.close();
    await plugins.shutdown();
    await fixture.close();
    await rm(root, { recursive: true, force: true });
  });
  await plugins.start();
  const { source, templates: [template] } = await plugins.resolveAcquisition("mapillary", {
    assets: [{ kind: "image" }], acquireSettings: {},
  });
  const { code } = await controller.open();
  const nodeId = "mapillary-fixture";
  const { MAPILLARY_ACCESS_TOKEN: _controllerOnly, ...workerEnvironment } = process.env;
  const child = spawn(worker, ["run-p4", url, nodeId], {
    env: { ...workerEnvironment, PANOONE_TEST_FIXTURE_ORIGIN: fixture.origin }, windowsHide: true,
  });
  const stopped = once(child, "close");
  let error = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { error += chunk; });
  child.stdout.resume();
  child.stdin.end(JSON.stringify({ code, nodeName: nodeId, concurrency: 1, network: { mode: "direct" } }));
  t.after(() => child.kill());
  for (let count = 0; count < 100 && !controller.registeredExecutors().length; count += 1) await delay(50);
  assert.equal(controller.registeredExecutors()[0]?.nodeId, nodeId, error);
  await controller.closeWindow();
  const outputDir = join(root, "output");
  const [result] = await executeAcquisitionLease({
    plugins, workerBinary: worker, nodeController: async () => controller,
    source, template, records: [{ key: `mapillary:${item.id}`, record: replaceLinks(savedRecord(item)) }],
    settings: { imageSize: "256" }, outputDir, requestTimeoutSecs: 10, maxResponseBytes: 1024 * 1024,
    signal: AbortSignal.timeout(30_000),
  });
  assert.equal(result.result.outcome, "success", JSON.stringify(result.result.manifestRow));
  assert.deepEqual(fixture.requests.map(({ host, status }) => [host, status]), [[cdn, 403], [GRAPH_HOST, 200], [cdn, 200]]);
  assert.equal(graphAuth, true);
  assert.equal(brokerReads, 1);
  assert.equal(cdnAuth, false);
  assert.deepEqual(fixture.misses, []);
  const jpeg = await readFile(join(outputDir, result.result.artifacts[0].relativePath));
  assert.deepEqual([...jpeg.subarray(0, 2)], [0xff, 0xd8]);
  assert.ok(controller.setDirective(nodeId, "drain"));
  assert.equal((await stopped)[0], 0, error);
});
