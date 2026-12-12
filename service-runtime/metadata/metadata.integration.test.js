import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import readline from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const source = process.env.PANOON_METADATA_REAL_SOURCE;
const enabled = source && (process.env.PANOON_MAPILLARY_PYTHON || process.env.PANOON_MAPILLARY_RUNTIME);
const REQUEST_TIMEOUT = 600000;
const progress = message => process.stdout.write(`${new Date().toISOString()} ${message}\n`);

test("本机元信息 API 和 MCP 使用真实采集文件及 Python 引擎", { skip: enabled ? false : "需要 PANOON_METADATA_REAL_SOURCE 和元信息运行程序", timeout: 1800000 }, async () => {
  const root = join(repository, ".integration", "metadata-api", randomUUID());
  await mkdir(root, { recursive: true });
  process.env.PANOON_DIAGNOSTICS_DIR = join(root, "diagnostics");
  process.env.TEMP = root;
  process.env.TMP = root;
  process.env.TMPDIR = root;
  progress(`启动真实元信息验证：${root}`);
  const { createServer } = await import("../server.js");
  const { getLogger } = await import("../observability/logger.js");
  const pairingCode = randomUUID();
  const server = createServer({ areaJobStateFile: join(root, "area.json"), distributedPairingCode: pairingCode });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  let mcp;
  const api = async (path, body, expected = 200, authenticated = true) => {
    const report = !path.startsWith("jobs/") || path.endsWith("/cancel");
    const started = Date.now();
    if (report) progress(`开始 API ${path}`);
    const response = await fetch(base + "/v1/metadata/" + path, { method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", ...(authenticated ? { "x-panoon-pairing-code": pairingCode } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(REQUEST_TIMEOUT) });
    const value = await response.json();
    assert.equal(response.status, expected, JSON.stringify(value));
    if (report) progress(`完成 API ${path}，HTTP ${response.status}，耗时 ${Date.now() - started} 毫秒`);
    return value;
  };
  try {
    await api("catalog", { provider: "google" }, 401, false);
    const catalog = await api("catalog", { provider: "google" });
    assert.ok(catalog.operations.some(item => item.name === "filter_capture_type"));
    const extensionPath = join(repository, "examples", "metadata-operations", "capture-year");
    const extensionsDir = join(root, "extensions");
    await api("extension-validate", { extensionPath });
    const installation = await api("extension-install", { extensionPath, extensionsDir });
    assert.equal(installation.extension.id, "capture-year");
    const installed = await api("extension-list", { extensionsDir });
    assert.equal(installed.extensions.length, 1);
    const extensionRequest = { extensionsDir, extensions: ["capture-year@1.0.0"] };
    const extendedCatalog = await api("catalog", { provider: "google", ...extensionRequest });
    assert.ok(extendedCatalog.operations.some(item => item.name === "user_capture_year"));
    await api("catalog", { provider: "google", action: "session_fetch" }, 400);
    const imported = await api("import", { provider: "google", inputPaths: [resolve(source)], parentDir: root, name: "真实采集处理" });
    const workspaceDir = imported.workspaceDir;
    assert.equal(typeof workspaceDir, "string");
    assert.ok(imported.summary.count > 0);
    const request = { workspaceDir, revision: "raw", ...extensionRequest,
      steps: [{ name: "filter_capture_type", capture_type: "current" }, { name: "user_capture_year", minimum_year: 1 }] };
    const validated = await api("validate", request);
    assert.equal(validated.valid, true);
    assert.equal(validated.executesOperations, false);
    assert.equal(validated.inputCount, imported.summary.count);
    assert.equal(validated.steps.length, request.steps.length);
    const preview = await api("preview", request);
    assert.ok(preview.after > 0);
    assert.equal(preview.report.length, request.steps.length);
    const started = await api("process", request, 202);
    let completed = started;
    const deadline = Date.now() + REQUEST_TIMEOUT;
    while (!["completed", "failed", "cancelled"].includes(completed.state) && Date.now() < deadline) {
      await delay(500);
      completed = await api(`jobs/${started.jobId}`);
    }
    assert.equal(completed.state, "completed", JSON.stringify(completed));
    progress(`异步处理完成：${started.jobId}`);
    const inspected = await api("inspect", { workspaceDir, revision: completed.result.revision });
    assert.ok(inspected.summary.count > 0);
    assert.equal(inspected.summary.count, preview.after);
    const exported = await api("export", { workspaceDir, revision: completed.result.revision,
      outputDir: join(root, "exported"), formats: ["json", "csv", "geojson", "ids"] });
    assert.equal(exported.count, inspected.summary.count);
    const selected = JSON.parse(await readFile(join(root, "exported", "images.json"), "utf8"));
    assert.ok(selected.length > 0);
    assert.ok(selected.every(row => row.selection_label === "capture-year-selection"));
    const cancellation = await api("process", request, 202);
    assert.equal((await api(`jobs/${cancellation.jobId}/cancel`, {})).state, "cancelled");
    const unchanged = await api("inspect", { workspaceDir, revision: "raw" });
    assert.equal(unchanged.summary.count, imported.summary.count);

    mcp = spawn(process.execPath, [join(repository, "mcp", "panoon-mcp.mjs")], { windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, PANOON_SERVICE_URL: base,
        PANOON_SERVICE_PAIRING_CODE: pairingCode, PANOON_DIAGNOSTICS_DIR: join(root, "mcp-diagnostics") } });
    const exited = new Promise(resolve => mcp.once("close", resolve));
    const pending = new Map();
    let errors = "";
    mcp.stderr.on("data", chunk => { errors = (errors + chunk).slice(-16000); });
    readline.createInterface({ input: mcp.stdout, crlfDelay: Infinity }).on("line", line => {
      const response = JSON.parse(line);
      const waiter = pending.get(response.id);
      if (waiter) { pending.delete(response.id); waiter(response); }
    });
    let sequence = 0;
    const rpc = async (method, params) => {
      progress(`开始 MCP ${method}${params?.name ? ` ${params.name}` : ""}`);
      const id = ++sequence;
      let timer;
      const response = await new Promise((resolve, reject) => {
        pending.set(id, resolve);
        timer = setTimeout(() => { pending.delete(id); reject(new Error(`MCP 超时：${errors}`)); }, REQUEST_TIMEOUT);
        mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      }).finally(() => clearTimeout(timer));
      assert.equal(response.error, undefined, JSON.stringify(response));
      progress(`完成 MCP ${method}${params?.name ? ` ${params.name}` : ""}`);
      return response.result;
    };
    const initialized = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "metadata-integration", version: "1" } });
    assert.ok(initialized.capabilities.resources);
    mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    const listed = await rpc("tools/list", {});
    assert.equal(listed.tools.length, 23);
    for (const name of ["metadata_catalog", "metadata_process", "metadata_job_status", "metadata_cancel", "metadata_extension_install"]) {
      assert.ok(listed.tools.some(tool => tool.name === name));
    }
    const toolResult = await rpc("tools/call", { name: "metadata_inspect", arguments: { workspaceDir } });
    assert.equal(toolResult.isError, undefined, JSON.stringify(toolResult));
    assert.equal(JSON.parse(toolResult.content[0].text).summary.count, imported.summary.count);
    const extensionResult = await rpc("tools/call", { name: "metadata_extension_list", arguments: { extensionsDir } });
    assert.equal(extensionResult.isError, undefined, JSON.stringify(extensionResult));
    assert.equal(JSON.parse(extensionResult.content[0].text).extensions.length, 1);
    const callMetadata = async (name, args) => {
      const result = await rpc("tools/call", { name, arguments: args });
      assert.equal(result.isError, undefined, JSON.stringify(result));
      return JSON.parse(result.content[0].text);
    };
    const mcpCatalog = await callMetadata("metadata_catalog", { provider: "google", ...extensionRequest });
    assert.ok(mcpCatalog.operations.some(item => item.name === "user_capture_year"));
    await callMetadata("metadata_validate", request);
    const mcpPreview = await callMetadata("metadata_preview", request);
    assert.equal(mcpPreview.after, preview.after);
    const mcpTask = await callMetadata("metadata_process", request);
    let mcpCompleted;
    const mcpDeadline = Date.now() + REQUEST_TIMEOUT;
    do {
      mcpCompleted = await callMetadata("metadata_job_status", { jobId: mcpTask.jobId });
      if (["completed", "failed", "cancelled"].includes(mcpCompleted.state)) break;
      await delay(250);
    } while (Date.now() < mcpDeadline);
    assert.equal(mcpCompleted.state, "completed", JSON.stringify(mcpCompleted));
    const mcpExported = await callMetadata("metadata_export", { workspaceDir, revision: mcpCompleted.result.revision,
      outputDir: join(root, "mcp-exported"), formats: ["json", "ids"] });
    assert.equal(mcpExported.count, preview.after);
    const resources = await rpc("resources/list", {});
    assert.ok(resources.resources.some(resource => resource.uri === "panoon://service"));
    assert.ok(resources.resources.some(resource => resource.uri === "panoon://workers"));
    const developmentResources = resources.resources.filter(resource => resource.uri.startsWith("panoon://metadata/"));
    assert.equal(developmentResources.length, 3);
    for (const resource of developmentResources) {
      const content = await rpc("resources/read", { uri: resource.uri });
      assert.ok(content.contents[0].text.length > 100);
      if (resource.mimeType === "application/schema+json") JSON.parse(content.contents[0].text);
    }
    assert.equal(errors.includes(pairingCode), false);
    mcp.stdin.end();
    assert.equal(await exited, 0, errors);
    mcp = null;
    const stopping = await api("process", request, 202);
    progress("检查元信息服务关闭与进程退出");
    await server.shutdownMetadataJobs();
    assert.equal((await api(`jobs/${stopping.jobId}`)).state, "cancelled");
    assert.ok((await readFile(join(root, "exported", "images.json"), "utf8")).length > 0);
    await writeFile(join(root, "verification.json"), JSON.stringify({ passed: true, source: resolve(source),
      checks: ["authentication", "catalog", "import", "validate", "preview", "async-process", "inspect", "export",
        "cancel", "raw-preserved", "extension-install", "extension-validate", "extension-list", "extension-process",
        "mcp-tools", "mcp-resources", "shutdown"],
      rawCount: imported.summary.count, processedCount: inspected.summary.count }, null, 2));
    process.stdout.write(`元信息 API 验证记录：${join(root, "verification.json")}\n`);
  } finally {
    if (mcp && mcp.exitCode === null && mcp.signalCode === null) {
      const stopped = new Promise(resolve => mcp.once("close", resolve));
      mcp.kill();
      await stopped;
    }
    await server.shutdownMetadataJobs();
    await server.shutdownAreaJobs();
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await getLogger().close();
    progress("元信息服务及诊断记录器已经关闭");
  }
});
