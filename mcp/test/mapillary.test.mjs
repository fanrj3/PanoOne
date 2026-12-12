import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { startFakeService } from "./fixtures/fake-service.mjs";

const fake = await startFakeService();
const graph = http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ data: [{ id: "1023259870534002", captured_at: "2024-01-01T00:00:00Z" }] }));
});
await new Promise((resolve) => graph.listen(0, "127.0.0.1", resolve));
const graphUrl = `http://127.0.0.1:${graph.address().port}/images`;
process.env.PANOON_SERVICE_URL = fake.url;
process.env.MAPILLARY_ACCESS_TOKEN = "test-token";
process.env.PANOON_DIAGNOSTICS_DIR = `${process.env.TEMP || "."}/panoon-mcp-mapillary-${process.pid}`;

const { Client } = await import("@modelcontextprotocol/client");
const { InMemoryTransport } = await import("@modelcontextprotocol/server");
const { createMcpServer } = await import("../src/server.mjs");

test("mapillary download embeds metadata through injected graph URL", async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1.0.0" });
  const server = createMcpServer({ deps: { fetchImpl: fetch, graphUrl } });
  await Promise.all([server.connect(a), client.connect(b)]);
  const result = await client.callTool({
    name: "panoon_download",
    arguments: { provider: "mapillary", panoids: ["1023259870534002"], outputDir: "." },
  });
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.equal(result.structuredContent.total, 1);
  await client.close();
  await server.close();
});

test.after(async () => {
  await fake.close();
  await new Promise((resolve) => graph.close(resolve));
});
