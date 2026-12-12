import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { build } from "esbuild";

async function loadModule(path) {
  const result = await build({ entryPoints: [resolve(path)], bundle: true, format: "esm", platform: "node", write: false });
  return import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}`);
}
const [{ updateDownloadPreferences }, { defaultConfig, toStoredConfig, readAppStartupState, storageKeys }, { selectPreferencesProfile, applyPreferencesProfileSettings }, { findBuiltInProfile }] = await Promise.all([
  loadModule("src/lib/downloadPreferences.ts"), loadModule("src/lib/appStorage.ts"), loadModule("src/controllers/preferencesController.ts"),
  loadModule("src/lib/profiles.ts"),
]);

function loadStartupConfig(config) {
  sessionStorage.clear();
  sessionStorage.setItem(storageKeys.config, JSON.stringify(toStoredConfig(config)));
  return readAppStartupState({ storage: sessionStorage, defaultNodeName: "本地验证", serviceUrl: "http://127.0.0.1:8787" }).config;
}

test("自定义参数在选择其他预设后能够恢复", () => {
  const original = { ...defaultConfig, activeDownloadProfileId: "large-batch" };
  const customized = updateDownloadPreferences(original, { ...original, jpegQuality: 97, zoom: 4 }, "large-batch");
  const profileState = { activeProfileId: "custom", savedProfiles: [] };
  const selected = selectPreferencesProfile(profileState, "quick-preview", customized);
  const changed = updateDownloadPreferences(customized, applyPreferencesProfileSettings(customized, selected.settings, "quick-preview"), "large-batch");
  const restored = selectPreferencesProfile(selected.profileState, "custom", changed);
  assert.equal(restored.settings.jpegQuality, 97);
  assert.equal(restored.settings.zoom, 4);
  assert.equal(changed.jpegQuality, 85);
});

test("Google 与 Mapillary 的自定义参数独立保存并能够序列化", () => {
  let config = { ...defaultConfig, activeDownloadProfileId: "large-batch" };
  config = updateDownloadPreferences(config, { ...config, jpegQuality: 97, zoom: 4 }, "large-batch");
  config = updateDownloadPreferences(config, { ...config, provider: "mapillary" }, "large-batch");
  config = updateDownloadPreferences(config, { ...config, jpegQuality: 88, mapillary: { ...config.mapillary, imageSize: "original" } }, "large-batch");
  const saved = JSON.parse(JSON.stringify(toStoredConfig(config)));
  assert.equal(saved.customDownloadSettings.google.jpegQuality, 97);
  assert.equal(saved.customDownloadSettings.mapillary.jpegQuality, 88);
  assert.equal(saved.customDownloadSettings.mapillary.mapillaryImageSize, "original");
  config = updateDownloadPreferences(config, { ...config, provider: "google" }, "large-batch");
  assert.equal(config.jpegQuality, 97);
  assert.equal(config.zoom, 4);
  config = updateDownloadPreferences(config, { ...config, provider: "mapillary" }, "large-batch");
  assert.equal(config.jpegQuality, 88);
  assert.equal(config.mapillary.imageSize, "original");
});

test("启动时迁移当前 Google 默认预设并保留自定义参数", () => {
  const legacy = { ...findBuiltInProfile("large-batch").settings, zoom: 3 };
  const config = {
    ...defaultConfig,
    ...legacy,
    activeDownloadProfileId: "large-batch",
    customDownloadSettings: { google: legacy },
    providerDownloadSettings: { google: { profileId: "large-batch", settings: legacy } },
  };
  const restored = loadStartupConfig(config);
  assert.equal(restored.zoom, 2);
  assert.equal(restored.providerDownloadSettings.google.settings.zoom, 2);
  assert.equal(restored.customDownloadSettings.google.zoom, 3);
  assert.equal(selectPreferencesProfile({ activeProfileId: "large-batch", savedProfiles: [] }, "custom", restored).settings.zoom, 3);
  const stored = JSON.parse(sessionStorage.getItem(storageKeys.config));
  assert.equal(stored.zoom, 2);
  assert.equal(stored.providerDownloadSettings.google.settings.zoom, 2);
  assert.equal(stored.customDownloadSettings.google.zoom, 3);
});

test("启动时迁移未选中的 Google 默认预设且切换来源后继续使用迁移结果", () => {
  const legacy = { ...findBuiltInProfile("large-batch").settings, zoom: 3 };
  const config = {
    ...defaultConfig,
    ...legacy,
    provider: "mapillary",
    activeDownloadProfileId: "custom",
    providerDownloadSettings: {
      google: { profileId: "large-batch", settings: legacy },
      mapillary: { profileId: "custom", settings: legacy },
    },
    customDownloadSettings: { mapillary: legacy },
  };
  const restored = loadStartupConfig(config);
  assert.equal(restored.zoom, 3);
  assert.equal(restored.providerDownloadSettings.mapillary.settings.zoom, 3);
  assert.equal(restored.customDownloadSettings.mapillary.zoom, 3);
  assert.equal(restored.providerDownloadSettings.google.settings.zoom, 2);
  const changed = updateDownloadPreferences(restored, { ...restored, provider: "google" }, "large-batch");
  assert.equal(changed.zoom, 2);
  const stored = JSON.parse(sessionStorage.getItem(storageKeys.config));
  assert.equal(stored.providerDownloadSettings.google.settings.zoom, 2);
});

test("启动迁移保留自定义预设及具有不同参数的 large-batch 配置", () => {
  const legacy = { ...findBuiltInProfile("large-batch").settings, zoom: 3 };
  for (const profileId of ["custom", "field-profile"]) {
    const restored = loadStartupConfig({
      ...defaultConfig,
      ...legacy,
      activeDownloadProfileId: profileId,
      providerDownloadSettings: { google: { profileId, settings: legacy } },
    });
    assert.equal(restored.zoom, 3);
    assert.equal(restored.providerDownloadSettings.google.settings.zoom, 3);
  }
  for (const update of [{ metadataRetries: 5 }, { tileRetries: 3 }, { requestTimeoutSecs: 30 }, { saveDepthMaps: true }, { overwrite: true }]) {
    const settings = { ...legacy, ...update };
    const restored = loadStartupConfig({
      ...defaultConfig,
      ...settings,
      activeDownloadProfileId: "large-batch",
      providerDownloadSettings: { google: { profileId: "large-batch", settings } },
    });
    assert.equal(restored.zoom, 3);
    assert.equal(restored.providerDownloadSettings.google.settings.zoom, 3);
  }
});

test("完成迁移后保留用户重新选择的 zoom 参数", () => {
  const migrated = loadStartupConfig({ ...defaultConfig, ...findBuiltInProfile("large-batch").settings, activeDownloadProfileId: "large-batch", zoom: 3 });
  assert.equal(migrated.zoom, 2);
  sessionStorage.setItem(storageKeys.config, JSON.stringify(toStoredConfig({ ...migrated, zoom: 3 })));
  const restored = readAppStartupState({ storage: sessionStorage, defaultNodeName: "本地验证", serviceUrl: "http://127.0.0.1:8787" }).config;
  assert.equal(restored.zoom, 3);
});
