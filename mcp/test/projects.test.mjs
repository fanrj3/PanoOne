import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const artifacts = join(root, ".integration/mcp-projects");
await mkdir(artifacts, { recursive: true });
const output = await mkdtemp(join(artifacts, "原生项目 空格-"));
const allowed = join(output, "allowed");
const outside = join(output, "outside");
await Promise.all([mkdir(allowed), mkdir(outside)]);
// The bundled CPython (scripts/python-runtime/build.mjs) and the data engine it runs.
const bundled = join(root, "src-tauri/binaries/python-runtime");
const runtime = process.env.PANOON_METADATA_RUNTIME_BIN || join(bundled, process.platform === "win32" ? "python/python.exe" : "python/bin/python3");
if (!process.env.PANOON_METADATA_RUNTIME_BIN) process.env.PANOON_METADATA_RUNTIME_SCRIPT = join(bundled, "mapillary-runtime/fetch.py");
process.env.PANOON_METADATA_RUNTIME_BIN = runtime;
process.env.PANOON_ALLOWED_OUTPUT_ROOTS = JSON.stringify([allowed]);
process.env.PANOON_DIAGNOSTICS_DIR = join(output, "diagnostics");
const { runMetadataRequest } = await import("../src/metadata.mjs");
const projects = await import("../src/tools/projects.mjs");
const { Client } = await import("@modelcontextprotocol/client");
const { InMemoryTransport } = await import("@modelcontextprotocol/server");
const { createMcpServer } = await import("../src/server.mjs");
const context = { mcpReq: { signal: new AbortController().signal } };
const call = async (tool, args) => {
  const result = await tool.handler(args, context);
  assert.equal(result.isError, undefined, JSON.stringify(result));
  return result.structuredContent;
};

test("project paths deny lexical and realpath escapes", async () => {
  await assert.rejects(projects.projectPath(outside), error => error.code === "OUTPUT_PATH_DENIED");
  const link = join(allowed, "outside-link");
  await symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
  await assert.rejects(projects.projectPath(join(link, "new project")), error => error.code === "OUTPUT_PATH_DENIED");
});

test("metadata bridge rejects arbitrary code, missing runtime, and already-cancelled requests", async () => {
  await assert.rejects(runMetadataRequest({ action: "session_rename", workspaceDir: allowed }), error => error.code === "INVALID_INPUT");
  await assert.rejects(runMetadataRequest({ action: "operations", provider: "google", operationModules: ["evil.py"] }), error => error.code === "INVALID_INPUT");
  const signal = AbortSignal.abort();
  await assert.rejects(runMetadataRequest({ action: "operations", provider: "google" }, { signal }), error => error.code === "CANCELLED");
  process.env.PANOON_METADATA_RUNTIME_BIN = join(output, "missing.exe");
  try { await assert.rejects(runMetadataRequest({ action: "operations", provider: "google" }), error => error.code === "CONFIG_INVALID"); }
  finally { process.env.PANOON_METADATA_RUNTIME_BIN = runtime; }
});

test("running native requests cancel and time out without preventing a later request", { skip: !existsSync(runtime) }, async () => {
  const controller = new AbortController();
  const abort = setTimeout(() => controller.abort(), 30);
  try {
    await assert.rejects(runMetadataRequest({ action: "operations", provider: "google" }, { signal: controller.signal }), error => error.code === "CANCELLED");
  } finally { clearTimeout(abort); }
  await assert.rejects(runMetadataRequest({ action: "operations", provider: "google" }, { timeoutMs: 100 }), error => error.code === "TIMEOUT");
  assert((await runMetadataRequest({ action: "operations", provider: "google" })).operations.length > 0);
});

test("MCP protocol advertises project tools with safe annotations", async () => {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "project-test", version: "1.0.0" });
  const server = createMcpServer();
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    const listed = (await client.listTools()).tools;
    for (const tool of projects.projectTools) assert(listed.some(item => item.name === tool.name));
    assert.equal(listed.find(item => item.name === "panoon_project_open").annotations.readOnlyHint, false);
    assert.equal(listed.find(item => item.name === "panoon_project_list").annotations.readOnlyHint, true);
    const denied = await client.callTool({ name: "panoon_project_create", arguments: { parentDir: outside, name: "denied" } });
    assert.equal(denied.isError, true);
  } finally { await client.close(); await server.close(); }
});

test("packaged native engine creates, imports, processes and prepares a real desktop project", { skip: !existsSync(runtime) }, async () => {
  const report = {};
  const created = await call(projects.projectCreateTool, { parentDir: allowed, name: "纽约研究 项目" });
  report.created = created;
  const workspaceDir = created.workspaceDir;
  assert.equal(created.project.name, "纽约研究 项目");
  const manifestBefore = await readFile(join(workspaceDir, "session.json"), "utf8");
  assert.equal(JSON.parse(await readFile(join(workspaceDir, "project.pano"), "utf8")).kind, "pano-project");
  const duplicate = await projects.projectCreateTool.handler({ parentDir: allowed, name: "纽约研究 项目" }, context);
  assert.equal(duplicate.isError, true);
  assert.equal(await readFile(join(workspaceDir, "session.json"), "utf8"), manifestBefore);
  const listed = await call(projects.projectListTool, { parentDir: allowed });
  assert(listed.projects.some(project => project.workspaceDir === workspaceDir));
  const input = join(allowed, "Google 元信息.json");
  await writeFile(input, JSON.stringify([
    { pano_id: "pano-test-a", lat: 40.70, lon: -74.01, year: 2020, month: 3 },
    { pano_id: "pano-test-b", lat: 40.71, lon: -74.02, year: 2023, month: 6 },
    { pano_id: "pano-test-c", lat: 40.72, lon: -74.03, year: 2024, month: 9 },
  ]));
  const imported = await call(projects.projectImportTool, { workspaceDir, provider: "google", inputPaths: [input], batchName: "本地导入" });
  report.imported = imported;
  assert.equal(imported.summary.count, 3);
  const opened = await call(projects.projectOpenTool, { workspaceDir: join(workspaceDir, "project.pano"), page: 1 });
  assert.equal(opened.batchId, imported.batchId);
  assert.equal(opened.rows.length, 3);
  const catalog = await call(projects.projectOperationsTool, { provider: "google" });
  assert(catalog.operations.some(operation => operation.name === "random_sample"));
  const processed = await call(projects.projectProcessTool, { workspaceDir, batchId: imported.batchId,
    steps: [{ name: "random_sample", mode: "count", count: 2, seed: 42 }], name: "随机两条" });
  report.processed = processed;
  assert.equal(processed.summary.count, 2);
  const prepared = await call(projects.projectPrepareDownloadTool, { workspaceDir, revision: processed.revision, name: "准备下载", zoom: 3, jpegQuality: 95 });
  report.prepared = prepared;
  assert.equal(prepared.download.count, 2);
  assert.equal(prepared.download.state, "prepared");
  assert.equal((await readFile(prepared.download.inputPath, "utf8")).trim().split(/\r?\n/).length, 2);
  const invalid = await projects.projectProcessTool.handler({ workspaceDir, revision: processed.revision,
    steps: [{ name: "python", operationModules: ["evil.py"] }] }, context);
  assert.equal(invalid.isError, true);
  const reopened = await call(projects.projectOpenTool, { workspaceDir, revision: processed.revision });
  assert.equal(reopened.summary.count, 2);
  await writeFile(join(output, "report.json"), JSON.stringify(report, null, 2));
  console.log(`Native MCP project evidence: ${output}`);
});
