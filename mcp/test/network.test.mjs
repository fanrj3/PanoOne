import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeService } from "./fixtures/fake-service.mjs";

const features = ["service-network-proxy-v1", "task-network-v1"];
const fake = await startFakeService({ features });
const files = await mkdtemp(join(tmpdir(), "panoon-mcp-network-"));
process.env.PANOON_SERVICE_URL = fake.url;
process.env.PANOON_DIAGNOSTICS_DIR = join(files, "diagnostics");
process.env.PANOON_ALLOWED_OUTPUT_ROOTS = JSON.stringify([files]);
process.env.PANOON_PROXY = "http://127.0.0.1:7897";
process.env.NO_PROXY = "127.0.0.1,localhost";
process.env.PANOON_CONTROLLER_ALLOWLIST = "http://10.0.0.1:8787";
delete process.env.MAPILLARY_ACCESS_TOKEN;

const { Client } = await import("@modelcontextprotocol/client");
const { InMemoryTransport } = await import("@modelcontextprotocol/server");
const { createMcpServer } = await import("../src/server.mjs");
const { proxyRequestOptions, validateProxyUrl } = await import("../src/config.mjs");
const { readDownloadInput } = await import("../src/download-input.mjs");

async function call(name, args) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "network-test", version: "1.0.0" });
  const server = createMcpServer();
  try {
    await Promise.all([server.connect(a), client.connect(b)]);
    return await client.callTool({ name, arguments: args });
  } finally {
    await client.close();
    await server.close();
  }
}

function latest(path) { return fake.requests.findLast(request => request.path === path); }
function success(result) { assert.equal(result.isError, undefined, JSON.stringify(result)); return result.structuredContent; }

test("proxy inheritance has explicit precedence and remote opt-out", () => {
  const env = { PANOON_PROXY: "http://127.0.0.1:7897", HTTPS_PROXY: "http://127.0.0.1:9000", NO_PROXY: "localhost" };
  assert.deepEqual(proxyRequestOptions({}, { env }), { source: "PANOON_PROXY", route: "proxy", options: { proxyUrl: env.PANOON_PROXY, noProxy: "localhost" } });
  assert.deepEqual(proxyRequestOptions({ proxyUrl: null }, { env }), { source: "request", route: "direct", options: { proxyUrl: null, noProxy: "localhost" } });
  assert.deepEqual(proxyRequestOptions({ proxyUrl: "" }, { env }).options, { proxyUrl: null, noProxy: "localhost" });
  assert.deepEqual(proxyRequestOptions({}, { env, inherit: false }), { source: "service-default", route: "service-default", options: {} });
  assert.equal(proxyRequestOptions({}, { env: { HTTPS_PROXY: env.HTTPS_PROXY } }).source, "HTTPS_PROXY");
  assert.equal(proxyRequestOptions({}, { env: { PANOON_PROXY: env.PANOON_PROXY, PANOON_PROXY_SOURCE: "system" } }).source, "system");
});

test("invalid proxy values fail without echoing credentials", () => {
  for (const value of ["socks5://localhost:1080", "http://user:secret@localhost:7897", "http://localhost:7897/path", "http://localhost:7897/?secret", "http://localhost:7897#secret"]) {
    assert.throws(() => validateProxyUrl(value), error => error.code === "INVALID_INPUT" && !error.message.includes("secret"));
  }
  assert.throws(() => proxyRequestOptions({}, { env: { HTTPS_PROXY: "invalid-secret" } }), error => error.code === "CONFIG_INVALID" && !error.message.includes("invalid-secret"));
});

test("area scan preserves inherited proxy and explicit direct override", async () => {
  const polygon = [{ lat: 1, lng: 2 }, { lat: 2, lng: 3 }, { lat: 3, lng: 2 }];
  success(await call("panoon_area_scan", { polygon, collectionMode: "tile" }));
  assert.deepEqual(latest("/v1/area/jobs").body.options, { proxyUrl: process.env.PANOON_PROXY, noProxy: process.env.NO_PROXY });
  success(await call("panoon_area_scan", { polygon, proxyUrl: null, noProxy: "" }));
  assert.deepEqual(latest("/v1/area/jobs").body.options, { proxyUrl: null, noProxy: "" });
});

test("network checks pass the actual MCP proxy policy to the local service", async () => {
  const result = success(await call("panoon_network_status", { check: true, provider: "google" }));
  assert.equal(result.checked, true);
  assert.equal(result.mcpRequest.source, "PANOON_PROXY");
  assert.equal(result.mcpRequest.route, "proxy");
  assert.equal(result.service.results[0].ok, true);
  assert.deepEqual(latest("/v1/network/check").body, { proxyUrl: process.env.PANOON_PROXY, noProxy: process.env.NO_PROXY, provider: "google" });
});

test("download uses native worker payload and auto-starts with inherited proxy", async () => {
  const result = success(await call("panoon_download", { panoids: ["pano-a", "pano-b"], outputDir: files, imageSize: "2048x1024", zoom: 3, jpegQuality: 95, namingTemplate: "{panoid}" }));
  assert.equal(result.network.workerCapability, "task-network-v1");
  assert.equal(result.workerAutoStart.registered, true);
  assert.deepEqual(latest("/v1/distributed/local-worker/start").body.network, { mode: "manual", url: process.env.PANOON_PROXY, noProxy: process.env.NO_PROXY });
  const body = latest("/v1/distributed/jobs").body;
  assert.equal(body.options.proxyUrl, process.env.PANOON_PROXY);
  assert.equal(body.options.noProxy, process.env.NO_PROXY);
  assert.equal(body.options.overwrite, false);
  assert.equal(body.tasks.length, 2);
  assert.deepEqual(body.tasks[0], { panoid: "pano-a", payload: { provider: "google", panoid: "pano-a", image: { width: 2048, height: 1024, zoom: 3, jpegQuality: 95 }, namingTemplate: "{panoid}" } });
});

test("old controllers are rejected before a proxy-configured download is submitted", async () => {
  const count = fake.requests.filter(request => request.path === "/v1/distributed/jobs").length;
  const index = features.indexOf("task-network-v1");
  features.splice(index, 1);
  try {
    const result = await call("panoon_download", { panoids: ["pano-a"], outputDir: files });
    assert.equal(result.isError, true);
    assert.equal(result._meta.panoonError.code, "CONFIG_INVALID");
    assert.match(result.content[0].text, /task-network-v1/);
    assert.equal(fake.requests.filter(request => request.path === "/v1/distributed/jobs").length, count);
  } finally { features.push("task-network-v1"); }
});

test("remote downloads reject a local loopback proxy before network access", async () => {
  const result = await call("panoon_download", { panoids: ["pano-a"], outputDir: files, serverUrl: "http://10.0.0.1:8787", proxyUrl: "http://127.0.0.1:7897" });
  assert.equal(result.isError, true);
  assert.equal(result._meta.panoonError.code, "INVALID_INPUT");
  assert.match(result.content[0].text, /远端 Worker/);
});

test("native Google text manifests handle Unicode paths, BOM, CRLF and duplicates", async () => {
  const inputPath = join(files, "下载 清单.txt");
  await writeFile(inputPath, "\uFEFFpano-a\r\npano-b\r\npano-a\r\n\r\n");
  success(await call("panoon_download", { inputPath, outputDir: files, proxyUrl: null }));
  assert.deepEqual(latest("/v1/distributed/jobs").body.tasks.map(task => task.panoid), ["pano-a", "pano-b"]);
  assert.equal(latest("/v1/distributed/jobs").body.options.proxyUrl, null);
});

test("native Mapillary manifests retain metadata without requiring an access token", async () => {
  const inputPath = join(files, "mapillary.json");
  const records = [{ id: "123456", provider: "mapillary", thumb_2048_url: "https://scontent.example/image.jpg", captured_at: 1700000000000 }];
  await writeFile(inputPath, JSON.stringify(records));
  success(await call("panoon_download", { provider: "mapillary", inputPath, outputDir: files }));
  const body = latest("/v1/distributed/jobs").body;
  assert.equal(body.tasks[0].payload.provider, "mapillary");
  assert.deepEqual(body.tasks[0].payload.mapillary, { imageSize: "2048", imageSubdir: "images/mapillary", metadata: records[0] });
  assert.equal(body.options.metadata, undefined);
});

test("Mapillary metadata requests use the service network and requested thumbnail size", async () => {
  process.env.MAPILLARY_ACCESS_TOKEN = "test-token";
  try {
    success(await call("panoon_download", { provider: "mapillary", panoids: ["456789"], outputDir: files }));
    assert.deepEqual(latest("/v1/network/mapillary-metadata").body, { panoids: ["456789"], accessToken: "test-token", proxyUrl: process.env.PANOON_PROXY, noProxy: process.env.NO_PROXY });
    assert.equal(latest("/v1/distributed/jobs").body.tasks[0].payload.mapillary.metadata.thumb_2048_url, "https://scontent.example/456789.jpg");
  } finally { delete process.env.MAPILLARY_ACCESS_TOKEN; }
});

test("manifest validation rejects invalid Mapillary records and conflicting sources", async () => {
  const inputPath = join(files, "invalid.json");
  await writeFile(inputPath, JSON.stringify([{ id: "not-numeric" }]));
  await assert.rejects(readDownloadInput(inputPath, "mapillary"), error => error.code === "INVALID_INPUT");
  await writeFile(inputPath, "[");
  await assert.rejects(readDownloadInput(inputPath, "mapillary"), error => error.code === "INVALID_INPUT");
  const result = await call("panoon_download", { panoids: ["x"], sourceJobId: "job-x", outputDir: files });
  assert.equal(result.isError, true);
  assert.equal(result._meta.panoonError.code, "INVALID_INPUT");
  await assert.rejects(readDownloadInput("https://example.com/list.txt", "google"), error => error.code === "INVALID_INPUT");
});

test("an aborted text manifest is rejected rather than returning partial IDs", async () => {
  const inputPath = join(files, "cancelled.txt");
  await writeFile(inputPath, "pano-a\npano-b\n");
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(readDownloadInput(inputPath, "google", controller.signal), error => error.name === "AbortError");
});

test.after(async () => {
  await fake.close();
  await rm(files, { recursive: true, force: true });
});
