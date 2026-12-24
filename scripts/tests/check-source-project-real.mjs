import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

// 使用已完成区域采集的项目和对应的本机插件包，所有写入均位于独立目录。
if (process.argv.length !== 5) {
  throw new Error("用法 node scripts/tests/check-source-project-real.mjs <插件包> <项目目录> <Python 解释器>");
}
const [packagePath, samplePath, pythonPath] = process.argv.slice(2).map(p => resolve(p));
const root = fileURLToPath(new URL("../../.integration/", import.meta.url));
await mkdir(root, { recursive: true });
const scratch = await mkdtemp(join(root, "source-project-"));
const temporary = join(scratch, "temporary");
await mkdir(temporary);
Object.assign(process.env, {
  TEMP: temporary, TMP: temporary, TMPDIR: temporary, PANOON_MAPILLARY_PYTHON: pythonPath,
  PANOONE_KERNEL_DIR: join(scratch, "kernel"), PANOONE_PYTHON: pythonPath,
  PANOON_DIAGNOSTICS_DIR: join(scratch, "diagnostics"), PYTHONDONTWRITEBYTECODE: "1",
});
const { PluginInstaller } = await import("../../service-runtime/plugins/plugin-installer.js");
const { PluginService } = await import("../../service-runtime/plugins/plugin-service.js");
const { openDiscoveryCheckpoint } = await import("../../service-runtime/plugins/discovery-checkpoint.js");
const { createMetadataManager } = await import("../../service-runtime/metadata/manager.js");
const frontend = await build({
  entryPoints: [fileURLToPath(new URL("../../src/lib/sourcePlugins.ts", import.meta.url))],
  bundle: true, platform: "node", format: "esm", write: false,
});
const { sourceOptions, requireSourcePlugin, supportsIdDownload } = await import(
  `data:text/javascript;base64,${Buffer.from(frontend.outputFiles[0].contents).toString("base64")}`
);
const metadata = createMetadataManager();
const read = async path => JSON.parse(await readFile(path, "utf8"));
const session = await read(join(samplePath, "session.json"));
const batch = session.batches.find(item => item.id === session.activeBatchId);
assert(batch?.source.kind === "area" && batch.source.plugin && batch.source.discoverySettings,
  "请选择已由数据源插件完成区域采集的批次");
const { source, provider } = batch;
const originalRevision = session.rawRevisions.find(item => item.id === batch.rawRevision);
assert(originalRevision?.summary.count > 0);
const raw = join(samplePath, originalRevision.directory, "original.json");
const records = await read(raw);
const stateDir = join(scratch, "installed");
const installer = new PluginInstaller({ dir: stateDir });
const pending = await installer.request(packagePath);
assert.equal(pending.plugin.id, source.plugin);
await installer.accept(pending.id, { decidedBy: "source-project-test" });
const service = new PluginService({ installer, stateDir, configDir: join(scratch, "settings"),
  runtimes: { node: process.execPath, python: pythonPath } });
async function readSources() {
  return { sources: await service.listSources(), depth: false, depthDecoder: false };
}
async function checkOptions(enabled, supportsIds) {
  const catalog = await readSources();
  for (const usage of ["region", "image", "ids"]) {
    const expected = enabled && (usage !== "ids" || supportsIds);
    const option = sourceOptions(catalog, "zh", usage).find(entry => entry.namespace === source.namespace);
    assert.equal(Boolean(option), expected, `${usage} 入口与插件状态不一致`);
    if (expected) {
      assert.equal(option.pluginId, source.plugin);
      assert.equal(option.provider, provider);
      await requireSourcePlugin(provider, readSources, usage, {});
    } else {
      await assert.rejects(requireSourcePlugin(provider, readSources, usage, { unavailable: "unavailable" }), /unavailable/);
    }
  }
}
async function call(action, params) {
  return metadata.result(metadata.submit(action, params).jobId);
}
try {
  await service.start();
  await service.setEnabled(source.plugin, true);
  const plugin = await service.describeSource(source.namespace);
  assert.equal(plugin.pluginId, source.plugin);
  await checkOptions(true, supportsIdDownload(plugin));
  const region = source.regionGeometry, settings = source.discoverySettings;
  const estimate = plugin.capabilities.estimate ? (await service.estimate(source.namespace, { region, settings })).estimate : null;
  if (plugin.capabilities.estimate) assert(estimate && typeof estimate === "object");
  const identity = { plugin: plugin.pluginId, namespace: plugin.namespace, version: plugin.version,
    sha256: pending.packageHash, fields: plugin.fields, geometry: plugin.capabilities.geometry.type };
  const project = { parentDir: scratch, name: session.name };
  const checkpoint = () => openDiscoveryCheckpoint(scratch, identity, project, { region, settings });
  if (plugin.capabilities.discover.resume === "checkpoint") {
    const active = checkpoint();
    active.append({ entries: records });
    active.put({ key: "project", value: session.id });
    assert.throws(checkpoint, { code: "discovery_active" });
    active.close(false);
    const reopened = checkpoint();
    let page = reopened.list({}), index = 0;
    while (true) {
      assert.deepEqual(page.entries, records.slice(index, index + page.entries.length));
      index += page.entries.length;
      if (!page.next) break;
      page = reopened.list({ after: page.next });
    }
    assert.equal(index, records.length);
    assert.equal(reopened.get({ key: "project" }).value, session.id);
    reopened.close(true);
    const completed = checkpoint();
    assert.equal(completed.list({}).entries.length, 0);
    assert.equal(completed.get({ key: "project" }).value, null);
    completed.close(true);
  }
  const params = { provider, regionGeometry: region, discoverySettings: settings, discoveryCompleteness: source.discoveryCompleteness,
    sourcePlugin: identity, pluginRecords: true, inputPaths: [raw] };
  const original = await call("session_import", { ...params, ...project });
  assert.equal(original.summary.count, records.length);
  const { workspaceDir, revision, batchId } = original;
  const repeated = await call("session_import", { workspaceDir, batchId, ...params });
  assert.equal(repeated.revision, revision);
  assert.equal(repeated.manifest.batches.length, 1);
  await service.setEnabled(source.plugin, false);
  await checkOptions(false);
  const opened = await call("session_open", { workspaceDir });
  assert.equal(opened.provider, provider);
  assert.equal(opened.source.kind, source.kind);
  assert.equal(opened.source.plugin, source.plugin);
  assert.deepEqual(opened.source.discoverySettings, settings);
  assert.equal(opened.source.discoveryCompleteness, source.discoveryCompleteness);
  assert.deepEqual(opened.source.regionGeometry, region);
  const expected = await read(join(samplePath, originalRevision.directory, "images.json"));
  const actual = await read(opened.files.json);
  assert.deepEqual(actual, expected);
  await service.setEnabled(source.plugin, true);
  await checkOptions(true, supportsIdDownload(plugin));
  const inspection = await call("session_inspect", { workspaceDir, revision, acquisitionInputOnly: true });
  assert.equal(inspection.source.plugin, plugin.pluginId);
  assert.equal(inspection.source.namespace, plugin.namespace);
  const task = await call("session_prepare_download", { workspaceDir, revision, engine: "acquisition", queue: true, config: { provider } });
  assert.equal(task.download.provider, provider);
  assert.equal(task.download.state, "queued");
  const restored = await call("session_open", { workspaceDir });
  assert(restored.manifest.downloads.some(item => item.id === task.download.id && item.state === "queued" && item.revision === revision));
  const resume = await call("session_prepare_download", { workspaceDir, revision, downloadId: task.download.id });
  assert.equal(resume.download.outputDir, task.download.outputDir);
  const request = await service.resolveAcquisition(source.namespace, { assets: [{ kind: "image" }], acquireSettings: {} });
  assert.equal(request.source.plugin, inspection.source.plugin);
  assert.equal(request.source.namespace, inspection.source.namespace);
  assert(inspection.sourcePins.some(pin => pin.version === request.source.version && pin.sha256 === request.source.sha256));
  console.log(JSON.stringify({ workspaceDir, count: records.length, provider, strategy: request.templates[0].fetch.strategy, estimate }));
} finally {
  await metadata.shutdown();
  await service.shutdown();
}
