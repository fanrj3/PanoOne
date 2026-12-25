import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import manifest from "../../examples/local-images/plugin.json" with { type: "json" };

if (process.argv.length < 5) {
  throw new Error("用法 node scripts/tests/check-plugin-acquisition-real.mjs <panoon-worker> <Python> <JPEG 文件> [...]");
}
const [worker, python, ...images] = process.argv.slice(2).map(path => resolve(path));
const root = fileURLToPath(new URL("../../", import.meta.url));
const example = join(root, "examples", "local-images");
const workspace = join(root, ".integration");
await mkdir(workspace, { recursive: true });
const scratch = await mkdtemp(join(await realpath(workspace), "plugin-acquisition-"));
const temporary = join(scratch, "temporary");
await mkdir(temporary);
Object.assign(process.env, {
  TEMP: temporary, TMP: temporary, TMPDIR: temporary, PANOON_MAPILLARY_PYTHON: python,
  PANOONE_KERNEL_DIR: join(scratch, "kernel"), PANOONE_PYTHON: python,
  PANOON_DIAGNOSTICS_DIR: join(scratch, "diagnostics"), PYTHONDONTWRITEBYTECODE: "1",
});
const { PluginInstaller } = await import("../../service-runtime/plugins/plugin-installer.js");
const { PluginService } = await import("../../service-runtime/plugins/plugin-service.js");
const { sha256File } = await import("../../service-runtime/plugins/plugin-package.js");
const { createMetadataManager } = await import("../../service-runtime/metadata/manager.js");
const { createProjectAcquisitionManager } = await import("../../service-runtime/distributed/project-acquisition.js");
const { validateAcquisitionFiles } = await import("../../service-runtime/distributed/acquisition-execution.js");
const { parseCsvManifest } = await import("../../service-runtime/distributed/artifacts.js");

// 示例安装包只包含本次选中的原图，验证目录由每次执行单独创建。
const pkg = join(scratch, "package");
await mkdir(join(pkg, "images"), { recursive: true });
const originals = new Map();
for (const path of images) {
  const id = basename(path, extname(path));
  assert(/\.jpe?g$/i.test(path) && /^[A-Za-z0-9_-]{1,96}$/.test(id), "请使用以字母、数字、下划线或短横线命名的 JPEG");
  assert(!originals.has(id), "图片 ID 重复");
  await copyFile(path, join(pkg, "images", id + ".jpg"));
  originals.set(id, await sha256File(path));
}
for (const name of ["plugin.json", "fields.json", "download.json"]) await copyFile(join(example, name), join(pkg, name));
await build({ entryPoints: [join(example, "main.mjs")], outfile: join(pkg, "main.mjs"),
  bundle: true, platform: "node", target: "node24", format: "esm" });
for (const [script, ...args] of [["update-files", pkg], ["pack", pkg, "--out", scratch]]) {
  execFileSync(process.execPath, [join(root, "scripts", "plugins", script + ".mjs"), ...args], { stdio: "inherit" });
}

const pluginFile = join(scratch, manifest.id + "-" + manifest.version + "-any.panoplugin");
const stateDir = join(scratch, "installed");
const installer = new PluginInstaller({ dir: stateDir });
const pending = await installer.request(pluginFile);
assert.equal(pending.plugin.id, manifest.id);
await installer.accept(pending.id, { decidedBy: "local-images-example" });
const plugins = new PluginService({ installer, stateDir, runtimes: { node: process.execPath, python } });
const metadata = createMetadataManager();
const manager = createProjectAcquisitionManager({ metadata, plugins, workerBinary: () => worker });
const namespace = manifest.contributes.sources[0].namespace;
const ids = [...originals.keys()];
const signal = AbortSignal.timeout(180_000);
const request = {
  assets: [{ kind: "image" }],
  acquireSettings: { namingTemplate: "{source_id}.jpg", workers: 2, plugin: { checksum: true } },
};

async function finish(task, expected) {
  while (["queued", "running"].includes(task.state)) {
    await delay(30, undefined, { signal });
    task = manager.inspect(task.id);
  }
  assert.equal(task.state, expected, JSON.stringify(task.error ?? task.progress));
  const names = await readdir(task.result.outputDir);
  assert(!names.some(name => name.startsWith(".panoone-acquire-")));
  return task;
}

async function verify(task) {
  const { progress, result } = await finish(task, "completed");
  assert.equal(progress.success, ids.length);
  const rows = parseCsvManifest(await readFile(result.manifestPath, "utf8"));
  assert.deepEqual(rows.map(row => row.source_id).sort(), [...ids].sort());
  for (const row of rows) {
    assert.equal(row.status, "success");
    assert.equal(row.filename, row.source_id + ".jpg");
    assert.equal(await sha256File(join(result.outputDir, row.filename)), originals.get(row.source_id));
  }
}

try {
  await plugins.start();
  await plugins.setEnabled(manifest.id, true);
  const parsed = await plugins.parseIds(namespace, ids.join("\n"), { signal });
  assert.deepEqual(parsed.ids, ids);
  const records = [];
  let sourcePlugin;
  const { missing } = await plugins.lookup(namespace, ids, {
    signal, onSource: source => { sourcePlugin = source.identity; },
    onRecords: batch => records.push(...batch.records),
  });
  assert.deepEqual(missing, []);
  const { source, templates, acquireSettings } = await plugins.resolveAcquisition(namespace, {
    assets: request.assets, acquireSettings: {},
  }, { signal });
  assert.equal(acquireSettings.plugin.checksum, true);
  assert.deepEqual(templates[0].postprocess, [{ op: "checksum" }]);
  const unchecked = await plugins.resolveAcquisition(namespace, {
    assets: request.assets, acquireSettings: { plugin: { checksum: false } },
  }, { signal });
  assert.deepEqual(unchecked.templates[0].postprocess, []);
  await assert.rejects(plugins.resolveAcquisition(namespace, {
    assets: request.assets, acquireSettings: { plugin: { checksum: "yes" } },
  }, { signal }), { category: "invalid_data" });
  const outputPath = join(temporary, "original.jpg");
  const acquired = await plugins.acquireAsset(source, {
    plan: { ...templates[0], namespace, settings: acquireSettings }, record: records[0], outputPath,
  }, { signal });
  assert.deepEqual(await validateAcquisitionFiles(temporary, acquired.files, Infinity, signal), ["original.jpg"]);
  assert.equal(await sha256File(outputPath), originals.get(records[0].id));
  await assert.rejects(validateAcquisitionFiles(pkg, acquired.files, Infinity, signal), { category: "invalid_data" });
  await assert.rejects(validateAcquisitionFiles(temporary, [...acquired.files, ...acquired.files], Infinity, signal),
    { category: "invalid_data" });
  const raw = join(scratch, "records.json");
  await writeFile(raw, JSON.stringify(records));
  const project = await metadata.result(metadata.submit("session_import", {
    name: "Local images", parentDir: scratch, provider: namespace, inputPaths: [raw], sourcePlugin, pluginRecords: true,
  }).jobId);
  assert.equal(project.summary.count, ids.length);
  const { workspaceDir, revision } = project;
  const prepared = await metadata.result(metadata.submit("session_prepare_download", {
    workspaceDir, revision, engine: "acquisition", config: { provider: namespace }, queue: true,
  }).jobId);
  await verify(manager.submit(project.manifest.id, {
    ...request, workspaceDir, revision, output: { directory: prepared.download.outputDir },
  }));
  const standalone = { ...request, namespace, ids, output: { directory: join(scratch, "standalone") } };
  await verify(manager.submitIds(standalone));
  assert.equal(manager.findIds(standalone).state, "completed");
  const { plugin, ...common } = standalone.acquireSettings;
  const reuse = await finish(manager.submitIds({ ...standalone, acquireSettings: { ...common, ...plugin } }), "completed");
  assert.equal(reuse.progress.exists, ids.length);
  assert.equal(reuse.progress.bytesWritten, 0);
  assert.equal(manager.findIds(standalone).id, reuse.id);
  assert.equal(manager.findIds({ ...standalone, acquireSettings: { ...common, plugin, metadataRetries: 6 } }).id, reuse.id);
  assert.equal(manager.findIds({ ...standalone, acquireSettings: { ...common, plugin: { checksum: false } } }), null);
  assert.equal(manager.findIds({ ...standalone, acquireSettings: { ...common, plugin: { ...plugin, workers: common.workers } } }), null);

  // 单条记录超出任务设置的大小限制时，应有独立失败记录。
  const oversized = await finish(manager.submitIds({
    ...standalone, ids: [ids[0]], output: { directory: join(scratch, "limit") }, execution: { maxResponseBytes: 1 },
  }), "completed_with_errors");
  assert.equal(oversized.progress.failed, 1);
  const [failure] = parseCsvManifest(await readFile(oversized.result.manifestPath, "utf8"));
  assert.equal(failure.kernel_category, "invalid_data");
  console.log(JSON.stringify({ pluginFile, images: ids.length, reused: reuse.progress.exists, rejected: oversized.progress.failed }));
} finally {
  await manager.shutdown();
  await metadata.shutdown();
  await plugins.shutdown();
}
