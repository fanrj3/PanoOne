import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

let created = 0;
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const send = (status, body) => { res.statusCode = status; res.setHeader("content-type", "application/json"); res.end(JSON.stringify(body)); };
  for await (const _ of req) { /* drain */ }
  if (url.pathname === "/health") return send(200, { ok: true });
  if (url.pathname === "/version") return send(200, { version: "test", areaMetadata: true });
  if (url.pathname === "/v1/area/jobs" && req.method === "POST") {
    created += 1;
    const jobId = created === 1 ? "job-fail" : "job-retry";
    return send(202, { jobId, snapshot: { jobId, state: "running", stage: "probing", executionId: `e${created}`, revision: 1, progress: { checkedLocations: 1, totalLocations: 1, uniquePanoIds: 0, errorCount: created === 1 ? 1 : 0, elapsedMillis: 1 } } });
  }
  if (url.pathname === "/v1/area/jobs/job-fail") return send(200, { jobId: "job-fail", state: "failed", stage: "failed", executionId: "e1", revision: 2, progress: { checkedLocations: 1, totalLocations: 1, uniquePanoIds: 0, errorCount: 1, elapsedMillis: 2 } });
  if (url.pathname === "/v1/area/jobs/job-retry") return send(200, { jobId: "job-retry", state: "completed", stage: "completed", executionId: "e2", revision: 2, progress: { checkedLocations: 1, totalLocations: 1, uniquePanoIds: 1, errorCount: 0, elapsedMillis: 2 } });
  if (url.pathname === "/v1/area/jobs/job-fail/result") {
    if (url.searchParams.get("view") === "preview") return send(200, { jobId: "job-fail", state: "failed", successCount: 0, errorCount: 1, uniquePanoIdCount: 0, errorResults: [{ message: "fetch failed", location: { lat: 1, lng: 2 } }] });
    return send(200, { jobId: "job-fail", state: "failed", uniquePanoIds: [], successResults: [], errorResults: [{ message: "fetch failed" }] });
  }
  return send(404, { error: "not_found", message: "not found" });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
process.env.PANOON_SERVICE_URL = `http://127.0.0.1:${server.address().port}`;
process.env.PANOON_DIAGNOSTICS_DIR = `${process.env.TEMP || "."}/panoon-mcp-retry-${process.pid}`;

const { Client } = await import("@modelcontextprotocol/client");
const { InMemoryTransport } = await import("@modelcontextprotocol/server");
const { createMcpServer } = await import("../src/server.mjs");

test("transient area failure is retried once by panoon_wait", async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  const mcp = createMcpServer();
  await Promise.all([mcp.connect(a), client.connect(b)]);
  const scan = await client.callTool({ name: "panoon_area_scan", arguments: { polygon: [{ lat: 1, lng: 2 }, { lat: 2, lng: 3 }, { lat: 3, lng: 2 }] } });
  assert.equal(scan.isError, undefined, JSON.stringify(scan));
  assert.equal(scan.structuredContent.jobId, "job-fail");
  const waited = await client.callTool({ name: "panoon_wait", arguments: { jobId: "job-fail", kind: "area", timeoutSeconds: 1 } });
  assert.equal(waited.isError, undefined, JSON.stringify(waited));
  assert.equal(waited.structuredContent.retriedFrom, "job-fail");
  assert.equal(waited.structuredContent.jobId, "job-retry");
  assert.equal(waited.structuredContent.state, "running");
  const again = await client.callTool({ name: "panoon_wait", arguments: { jobId: "job-retry", kind: "area", timeoutSeconds: 1 } });
  assert.equal(again.isError, undefined, JSON.stringify(again));
  assert.equal(again.structuredContent.state, "completed");
  await client.close();
  await mcp.close();
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
});
