import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

{
  const sourcePath = path.join(root, "src", "lib", "profiles.ts");
  const source = readFileSync(sourcePath, "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2020,
      module: ts.ModuleKind.ES2020,
      strict: true,
    },
    fileName: sourcePath,
    reportDiagnostics: true,
  });
  if (compiled.diagnostics?.length) {
    throw new Error(ts.formatDiagnosticsWithColorAndContext(compiled.diagnostics, {
      getCanonicalFileName: (fileName) => fileName,
      getCurrentDirectory: () => root,
      getNewLine: () => "\n",
    }));
  }
  const profiles = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputText).toString("base64")}`);
  assert(Object.isFrozen(profiles.builtInProfiles), "built-in profile list should be frozen");
  assert(profiles.builtInProfiles.length === 5, "there should be five built-in profiles");
  assert(profiles.builtinProfileIds.join(",") === "quick-preview,balanced,high-quality,large-batch,low-bandwidth", "built-in profile ids should be stable");
  assert(profiles.isBuiltInProfileId("balanced"), "balanced should be recognized as a built-in profile id");
  assert(!profiles.isBuiltInProfileId("custom"), "custom should not be recognized as a built-in profile id");

  const balanced = profiles.findBuiltInProfile("balanced");
  assert(balanced, "balanced built-in profile should be findable");
  assert(balanced.locked === true, "balanced built-in profile should be locked");
  assert(balanced.kind === "builtin", "balanced built-in profile should be builtin");
  assert(Object.isFrozen(balanced), "built-in profile objects should be frozen");
  assert(Object.isFrozen(balanced.settings), "built-in profile settings should be frozen");
  assert(JSON.stringify(balanced.settings) === JSON.stringify(profiles.defaultProfileSettings), "balanced should match default profile settings");
  assert(profiles.findMatchingBuiltInProfile(profiles.defaultProfileSettings)?.id === "balanced", "default settings should match balanced");
  assert(profiles.findMatchingBuiltInProfile({ ...profiles.defaultProfileSettings, workers: 17 }) === undefined, "changed settings should not match a built-in profile");
  assert(profiles.profileSettingsEqual(profiles.defaultProfileSettings, balanced.settings), "profile settings equality should normalize matching settings");

  for (const profile of profiles.builtInProfiles) {
    assert(profile.schemaVersion === profiles.PROFILE_SCHEMA_VERSION, `${profile.id} schema version should be current`);
    assert(profile.kind === "builtin", `${profile.id} should be builtin`);
    assert(profile.locked === true, `${profile.id} should be locked`);
    assert(profile.createdAtMillis === 0 && profile.updatedAtMillis === 0, `${profile.id} should use stable timestamps`);
    assert(profile.description.length > 20, `${profile.id} should have a useful description`);
    for (const key of profiles.profileSettingKeys) {
      assert(Object.hasOwn(profile.settings, key), `${profile.id} should include setting ${key}`);
    }
    const normalizedAgain = profiles.normalizeProfileSettings(profile.settings);
    assert(JSON.stringify(normalizedAgain) === JSON.stringify(profile.settings), `${profile.id} settings should already be normalized`);
  }

  const custom = profiles.createCustomProfile(1234);
  assert(custom.schemaVersion === 1, "custom profile schema version should be stable");
  assert(custom.id === "custom", "custom profile id should be custom");
  assert(custom.kind === "custom", "custom profile kind should be custom");
  assert(custom.locked === false, "custom profile should be editable");
  assert(custom.createdAtMillis === 1234 && custom.updatedAtMillis === 1234, "custom profile timestamps should use provided now");
  assert(custom.settings.namingTemplate.includes("{panoid}"), "default naming template should include panoid");

  const normalized = profiles.normalizeProfile({
    schemaVersion: 0,
    id: "",
    name: "  Imported  ",
    kind: "builtin",
    locked: false,
    createdAtMillis: -1,
    updatedAtMillis: 999.8,
    settings: {
      zoom: 99,
      resizeWidth: 1,
      resizeHeight: 99999,
      jpegQuality: 12,
      workers: 500,
      metadataRetries: -3,
      tileRetries: 20,
      requestTimeoutSecs: 999,
      autoWorkers: true,
      saveDepthMaps: true,
      overwrite: true,
      namingTemplate: "  {panoid}.jpg  ",
    },
  }, 42);

  assert(normalized.profile.locked === true, "built-in profiles must normalize to locked");
  assert(normalized.profile.settings.zoom === 5, "zoom should clamp to max");
  assert(normalized.profile.settings.resizeWidth === 1, "small positive widths should remain usable");
  assert(normalized.profile.settings.resizeHeight === 6656, "height should clamp to max");
  assert(normalized.profile.settings.jpegQuality === 50, "jpeg quality should clamp to min");
  assert(normalized.profile.settings.workers === 128, "workers should clamp to max");
  assert(normalized.profile.settings.metadataRetries === 0, "metadata retries should clamp to min");
  assert(normalized.profile.settings.tileRetries === 12, "tile retries should clamp to max");
  assert(normalized.profile.settings.requestTimeoutSecs === 120, "timeout should clamp to max");
  assert(normalized.profile.settings.namingTemplate === "{panoid}.jpg", "template should trim");
  assert(normalized.warnings.includes("schemaVersion"), "schema mismatch should warn");
  assert(normalized.warnings.includes("id"), "missing id should warn");
  assert(normalized.warnings.includes("createdAtMillis"), "bad timestamp should warn");

  const nullable = profiles.normalizeProfileSettings({ resizeWidth: null, resizeHeight: null });
  assert(nullable.resizeWidth === null && nullable.resizeHeight === null, "null resize dimensions should remain null");
  assert(nullable.sourceSizeMode === "manual", "profiles without a source size mode should use manual selection");
  assert(profiles.profileSettingKeys.includes("sourceSizeMode"), "source size mode should be a persisted profile setting");
  const automatic = profiles.profileSettingsFromConfig({ sourceSizeMode: "auto", zoom: 2, resizeWidth: 256, resizeHeight: 128 });
  assert(automatic.sourceSizeMode === "auto", "automatic source selection should survive normalization");
  assert(automatic.resizeWidth === 256 && automatic.resizeHeight === 128, "small output dimensions should remain unchanged");
  assert(!profiles.profileSettingsEqual(automatic, { ...automatic, sourceSizeMode: "manual" }), "mode changes should affect profile equality");
  const resizedManual = profiles.profileSettingsFromConfig({ ...automatic, sourceSizeMode: "manual", resizeWidth: 8000, resizeHeight: 4000 });
  assert(resizedManual.zoom === 2, "editing manual output dimensions should preserve the chosen zoom");
  const exportedAutomatic = JSON.stringify({ ...custom, settings: automatic });
  const importedAutomatic = profiles.normalizeProfile(JSON.parse(exportedAutomatic), 1234).profile;
  assert(profiles.profileSettingsEqual(importedAutomatic.settings, automatic), "profile JSON export and import should preserve automatic source selection");

  const applied = profiles.applyProfileSettings({ outputDir: "D:/data" }, custom.settings);
  assert(applied.outputDir === "D:/data", "applying profile settings should preserve run-specific fields");
  assert(applied.zoom === custom.settings.zoom, "applying profile settings should copy profile fields");

  const editable = profiles.createEditableProfile({
    name: "  Field Capture  ",
    description: "  Imported field settings  ",
    settings: { workers: 24 },
    existingIds: profiles.builtinProfileIds,
    now: 5000,
    kind: "imported",
  });
  assert(editable.id === "field-capture", "editable profile IDs should use stable slugs");
  assert(editable.name === "Field Capture" && editable.description === "Imported field settings", "editable profile text should trim");
  assert(editable.kind === "imported" && editable.locked === false, "editable imported profiles must remain unlocked");
  assert(editable.settings.workers === 24 && editable.createdAtMillis === 5000, "editable profile settings and timestamps should normalize");

  const restoredProfiles = profiles.normalizeStoredProfiles([
    { ...editable, id: "balanced" },
    { ...editable, id: "balanced", name: "Second" },
    null,
  ], 6000);
  assert(restoredProfiles.length === 2, "stored profile restoration should filter invalid entries");
  assert(restoredProfiles[0].id === "balanced-2" && restoredProfiles[1].id === "balanced-3", "stored profile IDs must not collide with built-ins or siblings");
  assert(profiles.slugifyProfileName("  A/B Test  ") === "a-b-test", "profile filename slugs should remain stable");

  console.log("profile schema ok");
}
