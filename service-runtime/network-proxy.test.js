import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createCollectionNetwork, describeCollectionNetwork, matchesNoProxy, resolveCollectionProxy } from "./network-proxy.js";
import * as requestDiagnostics from "../plugins/panoone.gsv/collector/request-diagnostics.mjs";
import { serviceCollectorHost } from "./area/gsv-collector.js";

// The service's area jobs describe request routes with its own proxy settings.
const describeAreaNetworkRoute = (options) => requestDiagnostics.describeAreaNetworkRoute(options, serviceCollectorHost);
import { listenOnFetchablePort } from "./listen-support.mjs";

const environmentNames = ["PANOON_PROXY", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy", "NO_PROXY", "no_proxy"];
async function withEnvironment(values, operation) {
  const previous = Object.fromEntries(environmentNames.map(key => [key, process.env[key]]));
  for (const key of environmentNames) delete process.env[key];
  Object.assign(process.env, values);
  try { return await operation(); }
  finally { for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
}
async function closeServer(server) {
  server.closeAllConnections?.();
  await new Promise(resolve => server.close(resolve));
}

test("proxy precedence is explicit, inherited, then direct; invalid configuration never downgrades", () => {
  const env = { PANOON_PROXY: "http://127.0.0.1:8001", HTTPS_PROXY: "http://127.0.0.1:8002", HTTP_PROXY: "http://127.0.0.1:8003", ALL_PROXY: "http://127.0.0.1:8004" };
  assert.equal(resolveCollectionProxy(undefined, { env }).source, "PANOON_PROXY");
  assert.equal(resolveCollectionProxy(undefined, { env: { https_proxy: env.HTTPS_PROXY, ALL_PROXY: env.ALL_PROXY } }).source, "https_proxy");
  assert.equal(resolveCollectionProxy(undefined, { env: { ALL_PROXY: env.ALL_PROXY } }).proxyUrl, env.ALL_PROXY);
  assert.equal(resolveCollectionProxy("http://127.0.0.1:9000", { env }).proxyUrl, "http://127.0.0.1:9000");
  for (const explicit of [null, ""]) assert.equal(resolveCollectionProxy(explicit, { env }).route, "direct");
  assert.equal(resolveCollectionProxy(undefined, { env: {} }).route, "direct");
  for (const proxy of ["garbage", "socks5://127.0.0.1:7897", "http://proxy.invalid/path", "http://proxy.invalid?secret=1", "http://proxy.invalid/#secret", false, 7]) {
    assert.throws(() => resolveCollectionProxy(proxy, { env }), error => error.code === "INVALID_PROXY");
  }
  assert.throws(() => resolveCollectionProxy(undefined, { env: { HTTPS_PROXY: "invalid" } }), error => error.code === "INVALID_PROXY");
  assert.throws(() => resolveCollectionProxy(null, { env: {}, noProxy: ["localhost"] }), /noProxy/);
});

test("NO_PROXY matches hosts, suffixes, exact ports and IPv4 CIDR; localhost always bypasses", () => {
  const env = { HTTPS_PROXY: "http://127.0.0.1:7897", NO_PROXY: ".example.test,only.test:8443,10.0.0.0/8,[2001:db8::1]:443" };
  for (const targetUrl of ["https://example.test", "https://sub.example.test", "https://only.test:8443", "http://10.45.2.3", "https://[2001:db8::1]"]) {
    assert.equal(resolveCollectionProxy(undefined, { env, targetUrl }).bypass, "no-proxy", targetUrl);
  }
  for (const targetUrl of ["https://notexample.test", "https://only.test", "http://11.0.0.1"]) {
    assert.equal(resolveCollectionProxy(undefined, { env, targetUrl }).route, "proxy", targetUrl);
  }
  for (const targetUrl of ["http://127.0.0.1:8787", "http://127.25.3.9", "http://localhost", "http://[::1]"]) {
    assert.equal(resolveCollectionProxy(undefined, { env: { HTTPS_PROXY: env.HTTPS_PROXY }, targetUrl }).bypass, "loopback", targetUrl);
  }
  assert.equal(matchesNoProxy("https://elsewhere.test", "*"), true);
});

test("a real CONNECT proxy serves inherited traffic, explicit direct and NO_PROXY bypass it", async () => {
  const upstream = http.createServer((request, response) => { response.end(`target:${request.url}`); });
  const upstreamPort = await listenOnFetchablePort(upstream);
  const tunnels = [], sockets = new Set();
  const proxy = http.createServer();
  proxy.on("connect", (request, client, head) => {
    tunnels.push(request.url); sockets.add(client); client.once("close", () => sockets.delete(client));
    const remote = net.connect(upstreamPort, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) remote.write(head);
      remote.pipe(client); client.pipe(remote);
    });
    sockets.add(remote); remote.once("close", () => sockets.delete(remote));
    client.on("error", () => remote.destroy()); remote.on("error", () => client.destroy());
  });
  const proxyPort = await listenOnFetchablePort(proxy);
  const env = { HTTPS_PROXY: `http://127.0.0.1:${proxyPort}` };
  const inherited = createCollectionNetwork(undefined, { env });
  const direct = createCollectionNetwork(null, { env });
  const bypass = createCollectionNetwork(undefined, { env: { ...env, NO_PROXY: "127.0.0.1" } });
  try {
    assert.equal(await (await inherited.fetch(`http://never-resolves.panoon.invalid:${upstreamPort}/proxy`, { signal: AbortSignal.timeout(3000) })).text(), "target:/proxy");
    assert.equal(inherited.describe("https://google.com").source, "HTTPS_PROXY");
    assert.equal(tunnels.length, 1);
    assert.match(tunnels[0], /^never-resolves\.panoon\.invalid:/);
    for (const network of [direct, inherited, bypass]) {
      assert.equal(await (await network.fetch(`http://127.0.0.1:${upstreamPort}/local`, { signal: AbortSignal.timeout(3000) })).text(), "target:/local");
    }
    assert.equal(tunnels.length, 1, "loopback control connections must never enter the proxy");
    assert.equal(bypass.describe("https://google.com").route, "proxy");
  } finally {
    await Promise.all([inherited, direct, bypass].map(network => network.destroy()));
    for (const socket of sockets) socket.destroy();
    await closeServer(proxy); await closeServer(upstream);
  }
});

test("unavailable proxy errors remain proxy errors instead of falling back direct", async () => {
  const probe = net.createServer(); const port = await listenOnFetchablePort(probe); await closeServer(probe);
  const network = createCollectionNetwork(undefined, { env: { HTTPS_PROXY: `http://127.0.0.1:${port}` } });
  try {
    await assert.rejects(network.fetch("https://example.invalid/", { signal: AbortSignal.timeout(1000) }), error => error.cause?.code === "ECONNREFUSED");
  } finally { await network.destroy(); }
});

test("proxy status and request diagnostics expose the effective route without authentication", async () => {
  await withEnvironment({ HTTPS_PROXY: "http://username:password@127.0.0.1:7897", NO_PROXY: ".google.com" }, async () => {
    const status = describeCollectionNetwork(undefined);
    assert.equal(status.proxyUrl, "http://127.0.0.1:7897");
    assert.equal(status.source, "HTTPS_PROXY");
    assert.equal(status.route, "proxy");
    assert.equal(describeAreaNetworkRoute(), "proxy http://127.0.0.1:7897");
    assert(!JSON.stringify(status).includes("password"));
    const { diagnoseStreetViewRequest } = requestDiagnostics;
    await assert.rejects(diagnoseStreetViewRequest({ lat: 1, lng: 1 }, { host: serviceCollectorHost }, { url: "https://www.google.com/maps/photometa/ac/v1", label: "Probe" }, async () => {
      throw new Error("Failed through http://username:password@127.0.0.1:7897");
    }), error => error.requestDiagnostics.network === "direct (no-proxy)" && error.requestDiagnostics.networkSource === "HTTPS_PROXY" && !error.message.includes("password"));
  });
});

test("HTTP service inherits the proxy even though production supplies global fetch", async () => {
  // A closed proxy fails immediately. With the old runner this would resolve
  // Google directly and hang until the per-request timeout instead.
  const probe = net.createServer(); const port = await listenOnFetchablePort(probe); await closeServer(probe);
  await withEnvironment({ HTTPS_PROXY: `http://127.0.0.1:${port}` }, async () => {
    const { createServer } = await import("./server.js");
    const root = join(fileURLToPath(new URL("../", import.meta.url)), ".integration", "network-proxy", randomUUID());
    mkdirSync(root, { recursive: true });
    const server = createServer({ areaJobStateFile: join(root, "queue.json"), areaMetadataConcurrency: 1,
      areaMetadataInitialConcurrency: 1, areaMetadataFetchTimeoutMs: 300, areaCollectionRetryBaseMillis: 1,
      areaCollectionStallMillis: 1000 });
    const servicePort = await listenOnFetchablePort(server);
    const base = `http://127.0.0.1:${servicePort}`;
    const control = createCollectionNetwork(null);
    try {
      const status = await (await control.fetch(`${base}/v1/network/proxy`)).json();
      assert.equal(status.source, "HTTPS_PROXY");
      assert.equal(status.proxyUrl, `http://127.0.0.1:${port}`);
      const response = await control.fetch(`${base}/v1/area/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        collectionMode: "tile", collectionPlannerVersion: "gsv-collection-units-v2", boundsCoordinates: [{ lat: 40.708, lng: -74.012 }, { lat: 40.708, lng: -74.0119 },
          { lat: 40.7081, lng: -74.0119 }, { lat: 40.7081, lng: -74.012 }], outputDir: join(root, "output"),
      }) });
      assert.equal(response.status, 202);
      const created = await response.json();
      let snapshot;
      for (let attempt = 0; attempt < 200; attempt++) {
        snapshot = await (await control.fetch(`${base}/v1/area/jobs/${created.jobId}`)).json();
        if (snapshot.recentErrors?.length) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert(snapshot.recentErrors?.some(error => /ECONNREFUSED/.test(error)), JSON.stringify(snapshot.recentErrors));
      assert(snapshot.recentErrors.some(error => /network=proxy http:/.test(error)), JSON.stringify(snapshot.recentErrors));
      assert(snapshot.recentErrors.some(error => /networkSource=HTTPS_PROXY/.test(error)), JSON.stringify(snapshot.recentErrors));
      const invalid = await control.fetch(`${base}/v1/area/jobs`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({
        boundsCoordinates: [{ lat: 1, lng: 1 }, { lat: 1, lng: 1.1 }, { lat: 1.1, lng: 1.1 }], options: { proxyUrl: "socks5://invalid:123" },
      }) });
      assert.equal(invalid.status, 400);
      const check = await control.fetch(`${base}/v1/network/check`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "google" }) });
      assert.equal(check.status, 200);
      assert.equal((await check.json()).results[0].failureKind, "proxy-route-unavailable");
    } finally {
      await server.shutdownAreaJobs(); await control.destroy(); await closeServer(server);
    }
  });
});
