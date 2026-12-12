import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve, join } from "node:path";
import { mkdir } from "node:fs/promises";

const root = resolve(process.argv[2]);
await mkdir(root, { recursive: true });
process.env.PANOON_DIAGNOSTICS_DIR = root;
const { createServer } = await import("../../service-runtime/server.js");
const { getLogger } = await import("../../service-runtime/observability/logger.js");
const pairingCode = randomUUID();
const server = createServer({ distributedPairingCode: pairingCode,
  areaJobStateFile: join(root, "service/area.json"), distributedStateFile: join(root, "service/distributed.json") });
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const base = `http://127.0.0.1:${server.address().port}`;
const headers = { Authorization: `Bearer ${pairingCode}`, "Content-Type": "application/json" };
try {
  assert.equal((await fetch(`${base}/v1/diagnostics/status`)).status, 401);
  assert.equal((await fetch(`${base}/v1/diagnostics/status`, { headers: { Authorization: "Bearer invalid" } })).status, 401);
  assert.equal((await fetch(`${base}/v1/diagnostics/status`, { headers: { ...headers, Origin: "https://example.invalid" } })).status, 403);
  const status = await fetch(`${base}/v1/diagnostics/status`, { headers });
  assert.equal(status.status, 200);
  assert.ok((await status.json()).runId);
  assert.equal((await fetch(`${base}/v1/diagnostics/export`, { method: "POST", headers, body: JSON.stringify({ scope: "run", path: "../private" }) })).status, 400);
  const exported = await fetch(`${base}/v1/diagnostics/export`, { method: "POST", headers, body: JSON.stringify({ scope: "run" }) });
  assert.equal(exported.status, 201);
  const report = await exported.json();
  assert.ok(report.reportId);
  assert.equal(Object.hasOwn(report, "path"), false);
  const response = await fetch(`${base}/v1/diagnostics/reports/${report.reportId}`, { headers });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const document = await response.json();
  assert.equal(document.bundle.schemaVersion, 2);
  assert.ok(document.bundle.events.length);
  assert.equal(JSON.stringify(document).includes(pairingCode), false);
  process.stdout.write(JSON.stringify({ reportId: report.reportId, eventCount: document.bundle.events.length }) + "\n");
} finally {
  await server.shutdownAreaJobs();
  await new Promise((done) => server.close(done));
  await getLogger().close();
}
