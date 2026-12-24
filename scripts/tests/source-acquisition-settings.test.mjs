import assert from "node:assert/strict";
import { mkdir, mkdtemp } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import localImages from "../../examples/local-images/plugin.json" with { type: "json" };
import download from "../../examples/local-images/download.json" with { type: "json" };
import gsv from "../../plugins/panoone.gsv/plugin.json" with { type: "json" };
import collection from "../../plugins/panoone.gsv/collection-settings.json" with { type: "json" };
import mapillary from "../../plugins/panoone.mapillary/plugin.json" with { type: "json" };
import discovery from "../../plugins/panoone.mapillary/discovery-settings.json" with { type: "json" };
import { legacyAcquisitionSettings, pluginAcquisitionSettings, resolvedAcquisitionSettings } from "../../service-runtime/distributed/acquisition-settings.js";
import { PluginInstaller } from "../../service-runtime/plugins/plugin-installer.js";
import { PluginService } from "../../service-runtime/plugins/plugin-service.js";
import { findBundledRuntime } from "../../service-runtime/python-runtime.js";

async function frontend(file) {
  const result = await build({ entryPoints: [resolve("src/lib", file)], bundle: true, platform: "node", format: "esm", write: false });
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].contents).toString("base64")}`);
}

const { defaultConfig, normalizeConfig } = await frontend("appStorage.ts");
const { userSettingsSnapshot, userSettingsValues } = await frontend("userSettings.ts");
const { acquisitionSettings } = await frontend("acquisitionSettings.ts");
const { sourceOptions, requiresLocalAcquisition } = await frontend("sourcePlugins.ts");
const { sourceFormSchema, sourceFormState, sourceDefaults, sourceSizeOptions, usesPluginDiscovery } = await frontend("sourceSettings.ts");
const ids = { kind: "ids", normalizedWorkers: 2, normalizedJpegQuality: 90 };
const project = { kind: "project", imageSubdir: "images" };

test("插件清单控制参数显示、默认值、输入检查和采集方式", () => {
  const google = sourceFormSchema(collection, "google", "discovery");
  assert.equal(google.properties.samplingIntervalMeters, undefined);
  assert.deepEqual(google.properties.filters, collection.properties.filters);
  assert.equal(sourceFormState(google, '{"filters":{"sampleSize":8}}').valid, true);
  assert.equal(sourceFormState(google, '{"filters":[]}').valid, false);
  assert.equal(usesPluginDiscovery("google", { includeHistory: true }), false);
  assert.equal(usesPluginDiscovery("google", { concurrency: 8 }), true);
  assert.equal(usesPluginDiscovery("mapillary", { workers: 4 }), false);
  assert.equal(usesPluginDiscovery("mapillary", { recoveryRounds: 2 }), true);
  assert.equal(sourceFormState(discovery, '{"workers":40}').valid, false);
  assert.deepEqual(sourceDefaults(download), { checksum: true });
  assert.equal(sourceFormState(download, '{"checksum":false}').valid, true);
  assert.equal(sourceFormState(download, '{"checksum":"false"}').valid, false);
  assert.equal(sourceFormState(download, '{"checksum":').valid, false);
});

test("切换数据源后按照插件声明决定是否允许远程执行", () => {
  const sources = [localImages, gsv, mapillary].flatMap(manifest => manifest.contributes.sources);
  assert.equal(requiresLocalAcquisition(sources, "localimages"), true);
  assert.equal(requiresLocalAcquisition(sources, "google"), false);
  assert.equal(requiresLocalAcquisition(sources, "mapillary"), false);
});

test("旧任务的下载参数只按插件声明读取，专用参数优先", () => {
  const settings = { checksum: false, workers: 3, jpegQuality: 90 };
  assert.deepEqual(pluginAcquisitionSettings(settings, download), { checksum: false });
  assert.deepEqual(pluginAcquisitionSettings({ ...settings, plugin: { checksum: true } }, download), { checksum: true });
  assert.deepEqual(legacyAcquisitionSettings({ plugin: { checksum: false }, workers: 3, jpegQuality: 90 }), settings);
  assert.deepEqual(pluginAcquisitionSettings(settings, null), {});
});

test("按 ID 和项目下载各自保留通用设置与数据源的同名参数", () => {
  const provider = localImages.contributes.sources[0].namespace;
  const plugin = { jpegQuality: 51, workers: 1, filters: { years: [2020, 2023] }, autoWorkers: true };
  const config = { ...defaultConfig, provider, workers: 3, jpegQuality: 80, autoWorkers: false,
    pluginAcquireSettings: { [provider]: plugin, google: { zoom: 2 }, mapillary: { imageSize: "original" } } };
  const saved = userSettingsSnapshot(config, [], "zh", {});
  const restored = normalizeConfig(userSettingsValues(JSON.parse(JSON.stringify(saved)), {}).config);
  assert.deepEqual(restored.pluginAcquireSettings, config.pluginAcquireSettings);
  for (const input of [project, ids]) {
    const settings = acquisitionSettings(restored, input);
    assert.equal(settings.jpegQuality, input.kind === "project" ? 80 : 90);
    assert.equal(settings.workers, input.kind === "project" ? 3 : 2);
    assert.equal(settings.autoWorkers, undefined);
    assert.deepEqual(settings.plugin, plugin);
    const resolved = resolvedAcquisitionSettings(settings, settings.plugin);
    assert.equal(resolved.jpegQuality, settings.jpegQuality);
    assert.equal(resolved.workers, settings.workers);
    assert.equal(resolved.autoWorkers, undefined);
    assert.deepEqual(resolved.plugin, plugin);
    assert.equal(legacyAcquisitionSettings(settings), null);
    for (const name of ["google", "mapillary"]) {
      const other = acquisitionSettings({ ...restored, provider: name }, input);
      assert.deepEqual(other.plugin, config.pluginAcquireSettings[name]);
      assert.equal(other.plugin.filters, undefined);
    }
  }
});

test("内置街景插件通过实际插件进程解析下载计划", async t => {
  const python = process.env.PANOONE_PYTHON ?? findBundledRuntime({ resourceDir: resolve("src-tauri/binaries") })?.python;
  assert(python, "请运行 node scripts/python-runtime/build.mjs 或通过 PANOONE_PYTHON 指定已安装依赖的 Python。");
  await mkdir(".integration", { recursive: true });
  const stateDir = await mkdtemp(resolve(".integration", "source-settings-"));
  const service = new PluginService({
    installer: new PluginInstaller({ dir: stateDir }), stateDir, configDir: join(stateDir, "settings"),
    bundledDir: resolve("plugins"), runtimes: { node: process.execPath, python },
  });
  t.after(() => service.shutdown());
  await service.start();
  const sources = await service.listSources();
  for (const [namespace, provider, strategy] of [["gsv", "google", "tiles"], ["mapillary", "mapillary", "single"]]) {
    assert.equal(await service.engineProvider(namespace), provider);
    const { acquireSettingsSchema } = await service.describeSource(namespace);
    const key = namespace === "gsv" ? "zoom" : "imageSize";
    const field = acquireSettingsSchema?.properties?.[key];
    assert.deepEqual(sourceSizeOptions(acquireSettingsSchema, provider), field?.enum.map(String));
    assert.equal(sourceFormSchema(acquireSettingsSchema, provider, "acquire")?.properties?.[key], undefined);
    const resolvePlan = acquireSettings => service.resolveAcquisition(namespace, { assets: [{ kind: "image" }], acquireSettings });
    const invalid = { data: { category: "invalid_data", code: "invalid_acquisition_settings" } };
    await assert.rejects(resolvePlan({ plugin: [] }), invalid);
    if (field) {
      assert.equal((await resolvePlan({})).acquireSettings.plugin[key], field.default);
      for (const value of field.enum) {
        assert.equal((await resolvePlan({ [key]: value })).acquireSettings.plugin[key], value);
        assert.equal((await resolvePlan({ plugin: { [key]: value } })).acquireSettings.plugin[key], value);
        const combined = await resolvePlan({ [key]: field.default, plugin: { [key]: value } });
        assert.equal(combined.acquireSettings.plugin[key], value);
      }
      await assert.rejects(resolvePlan({ plugin: { [key]: false } }), invalid);
      await assert.rejects(resolvePlan({ plugin: { [key]: namespace === "gsv" ? -1 : "unknown" } }), invalid);
    }
    for (const usage of ["region", "image", "ids"]) {
      const entry = sourceOptions({ sources }, "zh", usage).find(option => option.namespace === namespace);
      assert.equal(entry?.provider, provider);
    }
    for (const input of [project, ids]) {
      const config = { ...defaultConfig, provider };
      const acquireSettings = acquisitionSettings(config, input);
      const result = await service.resolveAcquisition(namespace, { assets: [{ kind: "image" }], acquireSettings });
      assert.equal(result.source.namespace, namespace);
      assert.equal(result.source.legacyProvider, provider);
      assert.equal(result.templates[0].fetch.strategy, strategy);
      if (namespace === "gsv") assert.equal(result.acquireSettings.zoom, config.zoom);
      else assert.equal(result.acquireSettings.imageSize, config.mapillary.imageSize);
    }
  }
});
