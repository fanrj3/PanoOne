import { invoke, isTauri } from "@tauri-apps/api/core";
import { isSupportedLocale, languageStorageKey, type Locale } from "../i18n";
import { isSourceName, normalizeConfig, storageKeys, type JobConfig } from "./appStorage";
import { downloadConfigForProvider } from "./downloadPreferences";
import { defaultNetworkConfig, type NetworkConfig } from "./networkProxy";
import { findBuiltInProfile, normalizeProfileSettings, normalizeStoredProfiles, profileSettingsFromConfig, type ProfileSettings, type WorkflowProfile } from "./profiles";
import { startupAnimationStorageKey } from "./startupAppearance";
import {
  catppuccinFlavorStorageKey, contrastStorageKey, normalizeContrast, normalizeFlavor, normalizePalette,
  normalizeTheme, themePaletteStorageKey, themeStorageKey,
} from "./themePreferences";
import { isWebRuntime } from "./webRuntime";

type SettingsRecord = Record<string, unknown>;
export type UserSettingsFile = {
  path: string;
  revision: string | null;
  document: SettingsRecord | null;
  invalid: boolean;
  readFailed?: boolean;
};

function record(value: unknown): SettingsRecord {
  return value && typeof value === "object" && !Array.isArray(value) ? value as SettingsRecord : {};
}

function networkSettings(value: unknown): NetworkConfig {
  const { mode, url } = record(value);
  if (mode === "direct") return { mode, url: "" };
  if (mode === "manual" && typeof url === "string") {
    try {
      const parsed = new URL(url);
      if (["http:", "https:"].includes(parsed.protocol) && !parsed.username && !parsed.password
        && !parsed.search && !parsed.hash) return { mode, url };
    } catch { /* Keep the default until the proxy address is valid. */ }
  }
  return defaultNetworkConfig;
}

function profileForFile(settings: ProfileSettings, provider: JobConfig["provider"]) {
  const { mapillaryImageSize, saveDepthMaps, saveDepthMapMetadata, zoom, writeXmp360, writePanoId, writeCopyright, writeSoftware, ...common } = settings;
  return provider === "google"
    ? { ...common, zoom, writeXmp360, writePanoId, writeCopyright, writeSoftware }
    : provider === "mapillary" ? { ...common, mapillaryImageSize }
      : { ...common, writeXmp360, writePanoId, writeCopyright, writeSoftware };
}

export function userSettingsSnapshot(config: JobConfig, savedProfiles: WorkflowProfile[], language: Locale, appearance: {
  theme: unknown; contrast: unknown; palette: unknown; catppuccinFlavor: unknown; startupAnimation: boolean;
}) {
  const google = downloadConfigForProvider(config, "google");
  const mapillary = downloadConfigForProvider(config, "mapillary");
  const namespaces = new Set([config.provider, ...Object.keys(config.providerDownloadSettings ?? {}),
    ...Object.keys(config.customDownloadSettings ?? {}), ...Object.keys(config.pluginAcquireSettings ?? {})]);
  namespaces.delete("google");
  namespaces.delete("mapillary");
  const source = (value: JobConfig) => {
    const custom = config.customDownloadSettings?.[value.provider];
    const acquire = config.pluginAcquireSettings?.[value.provider];
    return {
      activeProfile: value.activeDownloadProfileId ?? "custom",
      download: profileForFile(profileSettingsFromConfig(value), value.provider),
      ...(acquire ? { acquire } : {}),
      ...(custom ? { custom: profileForFile(custom, value.provider) } : {}),
    };
  };
  return {
    version: 1,
    application: {
      language,
      downloadSource: config.provider,
      sourcePreferences: Object.fromEntries([...namespaces].map(name => [name, source(downloadConfigForProvider(config, name))])),
      network: networkSettings(config.network),
      progressOverlay: config.progressOverlayEnabled,
    },
    appearance: {
      theme: normalizeTheme(appearance.theme),
      contrast: normalizeContrast(appearance.contrast),
      palette: normalizePalette(appearance.palette),
      catppuccinFlavor: normalizeFlavor(appearance.catppuccinFlavor),
      startupAnimation: appearance.startupAnimation,
    },
    plugins: {
      "panoone.gsv": source(google),
      "panoone.mapillary": { ...source(mapillary), proxyPort: config.mapillary.proxyPort ?? null },
      "panoone.gsv-depth": {
        saveDepthMaps: google.saveDepthMaps,
        saveDepthMapMetadata: google.saveDepthMapMetadata,
        ...(config.customDownloadSettings?.google ? {
          custom: {
            saveDepthMaps: config.customDownloadSettings.google.saveDepthMaps,
            saveDepthMapMetadata: config.customDownloadSettings.google.saveDepthMapMetadata,
          },
        } : {}),
      },
    },
    downloadProfiles: normalizeStoredProfiles(savedProfiles),
  };
}

export function mergeUserSettings(document: SettingsRecord | null, snapshot: ReturnType<typeof userSettingsSnapshot>) {
  return {
    ...document,
    ...snapshot,
    application: { ...record(document?.application), ...snapshot.application },
    appearance: { ...record(document?.appearance), ...snapshot.appearance },
    plugins: { ...record(document?.plugins), ...snapshot.plugins },
  };
}

export function userSettingsValues(document: SettingsRecord, previous: SettingsRecord) {
  const plugins = record(document.plugins);
  const application = record(document.application);
  const appearance = record(document.appearance);
  const depth = record(plugins["panoone.gsv-depth"]);
  const depthFlags = (value: unknown) => Object.fromEntries(Object.entries(record(value))
    .filter(([key, enabled]) => ["saveDepthMaps", "saveDepthMapMetadata"].includes(key) && typeof enabled === "boolean"));
  const mapillaryPlugin = record(plugins["panoone.mapillary"]);
  const sources = Object.fromEntries(Object.entries(record(application.sourcePreferences))
    .filter(([name]) => isSourceName(name) && name !== "google" && name !== "mapillary"));
  const providerSettings = (provider: JobConfig["provider"]) => {
    const plugin = provider === "google" ? record(plugins["panoone.gsv"])
      : provider === "mapillary" ? mapillaryPlugin : record(sources[provider]);
    const profileId = typeof plugin.activeProfile === "string" && plugin.activeProfile.trim() ? plugin.activeProfile : "balanced";
    const defaults = findBuiltInProfile(profileId, provider)?.settings ?? findBuiltInProfile("balanced", provider)!.settings;
    const settings = normalizeProfileSettings({
      ...defaults, ...record(plugin.download), ...(provider === "google" ? depthFlags(depth) : {}),
    });
    const custom = plugin.custom && typeof plugin.custom === "object"
      ? normalizeProfileSettings({ ...defaults, ...record(plugin.custom), ...(provider === "google" ? depthFlags(depth.custom ?? depth) : {}) }) : undefined;
    return { profileId, settings, custom };
  };
  const profiles = ["google", "mapillary", ...Object.keys(sources)].map(name => ({ name, ...providerSettings(name) }));
  const provider = isSourceName(application.downloadSource) ? application.downloadSource : "google";
  const selected = providerSettings(provider);
  const config = {
    ...previous,
    ...selected.settings,
    provider,
    activeDownloadProfileId: selected.profileId,
    pluginAcquireSettings: Object.fromEntries(Object.entries({
      ...sources, google: plugins["panoone.gsv"], mapillary: mapillaryPlugin,
    }).flatMap(([name, value]) => {
      const acquire = record(record(value).acquire);
      return Object.keys(acquire).length ? [[name, acquire]] : [];
    })),
    providerDownloadSettings: Object.fromEntries(profiles.map(({ name, profileId, settings }) => [name, { profileId, settings }])),
    customDownloadSettings: Object.fromEntries(profiles.filter(item => item.custom).map(({ name, custom }) => [name, custom])),
    network: networkSettings(application.network),
    progressOverlayEnabled: application.progressOverlay === true,
    mapillary: {
      bbox: record(previous.mapillary).bbox,
      imageSize: providerSettings("mapillary").settings.mapillaryImageSize,
      proxyPort: mapillaryPlugin.proxyPort,
    },
  };
  return {
    config,
    profiles: normalizeStoredProfiles(document.downloadProfiles),
    language: isSupportedLocale(application.language) ? application.language : undefined,
    appearance: {
      theme: normalizeTheme(appearance.theme),
      contrast: normalizeContrast(appearance.contrast),
      palette: normalizePalette(appearance.palette),
      flavor: normalizeFlavor(appearance.catppuccinFlavor),
      startupAnimation: appearance.startupAnimation !== false,
    },
  };
}

export function applyUserSettings(document: SettingsRecord, storage: Pick<Storage, "getItem" | "setItem">) {
  let previous: SettingsRecord = {};
  try { previous = record(JSON.parse(storage.getItem(storageKeys.config) ?? "null")); }
  catch { /* Reset an invalid cache to the settings file. */ }
  const { config, profiles, language, appearance } = userSettingsValues(document, previous);
  storage.setItem(storageKeys.config, JSON.stringify(config));
  storage.setItem(storageKeys.profiles, JSON.stringify(profiles));
  if (language) storage.setItem(languageStorageKey, JSON.stringify(language));
  storage.setItem(themeStorageKey, appearance.theme);
  storage.setItem(contrastStorageKey, appearance.contrast);
  storage.setItem(themePaletteStorageKey, appearance.palette);
  storage.setItem(catppuccinFlavorStorageKey, appearance.flavor);
  storage.setItem(startupAnimationStorageKey, String(appearance.startupAnimation));
}

export function applyReloadedSettingsConfig(current: JobConfig, config: SettingsRecord): JobConfig {
  const settings = normalizeConfig(config);
  return {
    ...settings,
    workspaceRoot: current.workspaceRoot,
    workspaceName: current.workspaceName,
    outputDir: current.outputDir,
    inputPaths: current.inputPaths,
    inlinePanoids: current.inlinePanoids,
    mapillary: { ...settings.mapillary, bbox: current.mapillary.bbox, accessToken: current.mapillary.accessToken },
  };
}

export async function readUserSettingsFile({ applyToStorage = true } = {}): Promise<UserSettingsFile | null> {
  if (!isTauri() || isWebRuntime()) return null;
  try {
    const file = await invoke<UserSettingsFile>("read_user_settings");
    if (applyToStorage && file.document) applyUserSettings(file.document, window.localStorage);
    return file;
  } catch {
    return { path: "", revision: null, document: null, invalid: false, readFailed: true };
  }
}

export function writeUserSettingsFile(document: SettingsRecord, expectedRevision: string | null) {
  return invoke<string | null>("write_user_settings", { document, expectedRevision });
}

export function openUserSettingsFile() {
  return invoke<void>("open_user_settings");
}
