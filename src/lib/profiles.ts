export const PROFILE_SCHEMA_VERSION = 1;

export type ProfileKind = "builtin" | "custom" | "imported";

export type ProfileSettings = {
  mapillaryImageSize?: "256" | "1024" | "2048" | "original";
  sourceSizeMode: "manual" | "auto";
  zoom: number;
  resizeWidth: number | null;
  resizeHeight: number | null;
  lockAspectRatio: boolean;
  jpegQuality: number;
  workers: number;
  autoWorkers: boolean;
  metadataRetries: number;
  tileRetries: number;
  requestTimeoutSecs: number;
  saveDepthMaps: boolean;
  saveDepthMapMetadata: boolean;
  writeXmp360: boolean;
  writePanoId: boolean;
  writeCopyright: boolean;
  writeSoftware: boolean;
  overwrite: boolean;
  namingTemplate: string;
};

export type WorkflowProfile = {
  schemaVersion: typeof PROFILE_SCHEMA_VERSION;
  id: string;
  name: string;
  description: string;
  kind: ProfileKind;
  locked: boolean;
  settings: ProfileSettings;
  createdAtMillis: number;
  updatedAtMillis: number;
};

export type ProfileValidationResult = {
  profile: WorkflowProfile;
  warnings: string[];
};

export const builtinProfileIds = [
  "quick-preview",
  "balanced",
  "high-quality",
  "large-batch",
  "low-bandwidth",
] as const;

export type BuiltinProfileId = typeof builtinProfileIds[number];

export type BuiltInWorkflowProfile = Omit<WorkflowProfile, "id" | "kind" | "locked" | "settings"> & {
  id: BuiltinProfileId;
  kind: "builtin";
  locked: true;
  settings: Readonly<ProfileSettings>;
};

export const defaultProfileSettings: ProfileSettings = {
  mapillaryImageSize: "2048",
  sourceSizeMode: "manual",
  // Legacy 4.2.2 defaults: 3328×1664 (Google zoom 3), no scale-down, JPEG 0.8.
  zoom: 3,
  resizeWidth: null,
  resizeHeight: null,
  lockAspectRatio: true,
  jpegQuality: 80,
  workers: 16,
  autoWorkers: false,
  metadataRetries: 6,
  tileRetries: 4,
  requestTimeoutSecs: 20,
  saveDepthMaps: false,
  saveDepthMapMetadata: false,
  // Panorama metadata toggles, mirroring the legacy 4.2.2 defaults (all on).
  writeXmp360: true,
  writePanoId: true,
  writeCopyright: true,
  writeSoftware: true,
  overwrite: false,
  namingTemplate: "{lat},{lon}_{year}-{month}_{panoid}_d{heading}_z{zoom}.jpg",
};

export function isMapillaryAcquisitionNamingTemplate(template: string): boolean {
  // Delimit the ID from adjacent numeric fields so two records cannot render the same name.
  if (!/(?:^|[^\d}])\{(?:source_id|panoid)\}(?=$|[^\d{])/.test(template)) return false;
  const literals = template.replace(/\{(?:lat|lon|year|month|panoid|heading|zoom|provider|source_id)\}/g, "");
  return !/[{}\u0000-\u001f\u007f]/.test(literals);
}

export function supportsMapillaryAutomaticWorkers(template: string): boolean {
  return [defaultProfileSettings.namingTemplate, "{source_id}.jpg", "{panoid}_z{zoom}.jpg"].includes(template);
}

export const profileLimits = {
  zoom: { min: 1, max: 5 },
  resizeWidth: { min: 1, max: 13312 },
  resizeHeight: { min: 1, max: 6656 },
  jpegQuality: { min: 50, max: 100 },
  workers: { min: 1, max: 128 },
  metadataRetries: { min: 0, max: 12 },
  tileRetries: { min: 0, max: 12 },
  requestTimeoutSecs: { min: 5, max: 120 },
} as const;

const builtinCreatedAtMillis = 0;

export const builtInProfiles: ReadonlyArray<BuiltInWorkflowProfile> = Object.freeze([
  createBuiltInProfile("quick-preview", "Quick Preview", "Small, fast downloads for checking inputs before a full run.", {
    sourceSizeMode: "manual",
    zoom: 2,
    resizeWidth: 1664,
    resizeHeight: 832,
    jpegQuality: 85,
    workers: 8,
    autoWorkers: false,
    metadataRetries: 2,
    tileRetries: 2,
    requestTimeoutSecs: 10,
    saveDepthMaps: false,
    overwrite: false,
    namingTemplate: defaultProfileSettings.namingTemplate,
  }),
  createBuiltInProfile("balanced", "Balanced", "Default production settings for reliable street-level datasets.", {
    ...defaultProfileSettings,
  }),
  createBuiltInProfile("high-quality", "High Quality", "Larger panoramas, high JPEG quality, and depth maps for inspection work.", {
    mapillaryImageSize: "original",
    sourceSizeMode: "manual",
    zoom: 4,
    resizeWidth: 6656,
    resizeHeight: 3328,
    jpegQuality: 98,
    workers: 16,
    autoWorkers: false,
    metadataRetries: 8,
    tileRetries: 6,
    requestTimeoutSecs: 35,
    saveDepthMaps: true,
    overwrite: false,
    namingTemplate: defaultProfileSettings.namingTemplate,
  }),
  createBuiltInProfile("large-batch", "Large Batch", "Higher throughput defaults for long unattended panoid lists.", {
    // 2048×1024 output only needs Google level 2 (4096×2048 source). Level 3
    // would download four times more tiles for no visible output benefit.
    sourceSizeMode: "manual",
    zoom: 2,
    resizeWidth: 2048,
    resizeHeight: 1024,
    jpegQuality: 92,
    workers: 48,
    autoWorkers: true,
    metadataRetries: 6,
    tileRetries: 4,
    requestTimeoutSecs: 25,
    saveDepthMaps: false,
    overwrite: false,
    namingTemplate: "{panoid}_z{zoom}.jpg",
  }),
  createBuiltInProfile("low-bandwidth", "Low Bandwidth", "Conservative network pressure for slower or shared connections.", {
    sourceSizeMode: "manual",
    zoom: 2,
    resizeWidth: 1664,
    resizeHeight: 832,
    jpegQuality: 88,
    workers: 4,
    autoWorkers: false,
    metadataRetries: 4,
    tileRetries: 3,
    requestTimeoutSecs: 45,
    saveDepthMaps: false,
    overwrite: false,
    namingTemplate: defaultProfileSettings.namingTemplate,
  }),
]);

export const profileSettingKeys = [
  "mapillaryImageSize",
  "sourceSizeMode",
  "zoom",
  "resizeWidth",
  "resizeHeight",
  "lockAspectRatio",
  "jpegQuality",
  "workers",
  "autoWorkers",
  "metadataRetries",
  "tileRetries",
  "requestTimeoutSecs",
  "saveDepthMaps",
  "saveDepthMapMetadata",
  "writeXmp360",
  "writePanoId",
  "writeCopyright",
  "writeSoftware",
  "overwrite",
  "namingTemplate",
] as const satisfies ReadonlyArray<keyof ProfileSettings>;

export function createCustomProfile(now = Date.now()): WorkflowProfile {
  return {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    id: "custom",
    name: "Custom",
    description: "User-tuned workflow settings.",
    kind: "custom",
    locked: false,
    settings: { ...defaultProfileSettings },
    createdAtMillis: now,
    updatedAtMillis: now,
  };
}

export function profileSettingsFromConfig(
  config: Partial<ProfileSettings> & { mapillary?: { imageSize: NonNullable<ProfileSettings["mapillaryImageSize"]> } },
  fallback: Readonly<ProfileSettings> = defaultProfileSettings,
): ProfileSettings {
  return normalizeProfileSettings({
    ...fallback,
    ...config,
    saveDepthMapMetadata: config.saveDepthMapMetadata ?? config.saveDepthMaps ?? fallback.saveDepthMapMetadata,
    lockAspectRatio: config.lockAspectRatio ?? (
      (config.resizeWidth === undefined ? fallback.resizeWidth : config.resizeWidth) === null
      || (config.resizeHeight === undefined ? fallback.resizeHeight : config.resizeHeight) === null
      || (config.resizeWidth ?? fallback.resizeWidth) === 2 * (config.resizeHeight ?? fallback.resizeHeight ?? 0)
    ),
    mapillaryImageSize: config.mapillary?.imageSize ?? config.mapillaryImageSize ?? fallback.mapillaryImageSize,
  }, [], fallback);
}

export function applyProfileSettings<TConfig extends Partial<ProfileSettings> & { mapillary?: { imageSize: NonNullable<ProfileSettings["mapillaryImageSize"]> } }>(
  config: TConfig,
  settings: Readonly<ProfileSettings>,
): TConfig & ProfileSettings {
  return {
    ...config,
    ...settings,
    ...(config.mapillary ? { mapillary: { ...config.mapillary, imageSize: settings.mapillaryImageSize ?? "2048" } } : {}),
  };
}

export function builtInProfilesForProvider(provider: "google" | "mapillary"): ReadonlyArray<BuiltInWorkflowProfile> {
  if (provider === "google") return builtInProfiles;
  return builtInProfiles.map((profile) => ({
    ...profile,
    settings: {
      ...profile.settings,
      mapillaryImageSize: profile.id === "high-quality" ? "original"
        : profile.id === "low-bandwidth" ? "256"
          : profile.id === "quick-preview" ? "1024" : "2048",
      resizeWidth: null,
      resizeHeight: null,
      lockAspectRatio: false,
      saveDepthMaps: false,
      saveDepthMapMetadata: false,
      namingTemplate: "{source_id}.jpg",
    },
  }));
}

export function findBuiltInProfile(id: string, provider: "google" | "mapillary" = "google"): BuiltInWorkflowProfile | undefined {
  return builtInProfilesForProvider(provider).find((profile) => profile.id === id);
}

export function findMatchingBuiltInProfile(settings: Partial<ProfileSettings>, provider: "google" | "mapillary" = "google"): BuiltInWorkflowProfile | undefined {
  const normalized = profileSettingsFromConfig(settings);
  return builtInProfilesForProvider(provider).find((profile) => profileSettingsEqual(profile.settings, normalized));
}

export function isBuiltInProfileId(id: string): id is BuiltinProfileId {
  return (builtinProfileIds as readonly string[]).includes(id);
}

export function profileSettingsEqual(left: Partial<ProfileSettings>, right: Partial<ProfileSettings>): boolean {
  const normalizedLeft = profileSettingsFromConfig(left);
  const normalizedRight = profileSettingsFromConfig(right);
  return profileSettingKeys.every((key) => normalizedLeft[key] === normalizedRight[key]);
}

export function normalizeProfile(input: unknown, now = Date.now()): ProfileValidationResult {
  const raw = isRecord(input) ? input : {};
  const warnings: string[] = [];
  const schemaVersion = Number(raw.schemaVersion);
  if (schemaVersion !== PROFILE_SCHEMA_VERSION) {
    warnings.push("schemaVersion");
  }
  const kind = normalizeKind(raw.kind, warnings);
  const locked = kind === "builtin" ? true : Boolean(raw.locked);
  const id = normalizeText(raw.id, kind === "custom" ? "custom" : `profile-${now}`, warnings, "id");
  const name = normalizeText(raw.name, kind === "custom" ? "Custom" : "Imported profile", warnings, "name");
  const description = normalizeText(raw.description, "", warnings, "description");
  const createdAtMillis = normalizeMillis(raw.createdAtMillis, now, warnings, "createdAtMillis");
  const updatedAtMillis = normalizeMillis(raw.updatedAtMillis, now, warnings, "updatedAtMillis");
  const settings = normalizeProfileSettings(isRecord(raw.settings) ? raw.settings : {}, warnings);

  return {
    profile: {
      schemaVersion: PROFILE_SCHEMA_VERSION,
      id,
      name,
      description,
      kind,
      locked,
      settings,
      createdAtMillis,
      updatedAtMillis,
    },
    warnings,
  };
}

export function normalizeEditableProfile(
  input: unknown,
  usedIds: Set<string>,
  now: number,
): WorkflowProfile | null {
  if (!isImportableProfile(input)) return null;
  const { profile } = normalizeProfile(input, now);
  const id = uniqueProfileId(profile.id, usedIds);
  usedIds.add(id);
  return {
    ...profile,
    id,
    kind: profile.kind === "custom" ? "custom" : "imported",
    locked: false,
    settings: profileSettingsFromConfig(profile.settings),
    createdAtMillis: profile.createdAtMillis || now,
    updatedAtMillis: profile.updatedAtMillis || now,
  };
}

export function normalizeStoredProfiles(input: unknown, now = Date.now()): WorkflowProfile[] {
  if (!Array.isArray(input)) return [];
  const usedIds = new Set<string>(builtinProfileIds as readonly string[]);
  return input
    .map((item, index) => normalizeEditableProfile(item, usedIds, now + index))
    .filter((profile): profile is WorkflowProfile => Boolean(profile));
}

export function createEditableProfile(input: {
  name: string;
  description: string;
  settings: Partial<ProfileSettings>;
  existingIds: Iterable<string>;
  now?: number;
  kind?: "custom" | "imported";
}): WorkflowProfile {
  const now = input.now ?? Date.now();
  const usedIds = new Set(input.existingIds);
  const baseId = slugifyProfileName(input.name) || `profile-${now}`;
  const id = uniqueProfileId(baseId, usedIds);
  return {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    id,
    name: input.name.trim(),
    description: input.description.trim(),
    kind: input.kind ?? "custom",
    locked: false,
    settings: profileSettingsFromConfig(input.settings),
    createdAtMillis: now,
    updatedAtMillis: now,
  };
}

export function isImportableProfile(input: unknown) {
  return isRecord(input) && isRecord(input.settings);
}

export function slugifyProfileName(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
}

export function uniqueProfileId(baseId: string, usedIds: Set<string>) {
  const safeBase = slugifyProfileName(baseId) || "profile";
  let id = safeBase;
  let suffix = 2;
  while (usedIds.has(id)) {
    id = `${safeBase}-${suffix}`;
    suffix += 1;
  }
  return id;
}

export function normalizeProfileSettings(
  input: Partial<ProfileSettings>,
  warnings: string[] = [],
  fallback: Readonly<ProfileSettings> = defaultProfileSettings,
): ProfileSettings {
  const resizeWidth = normalizeNullableInteger(input.resizeWidth, profileLimits.resizeWidth.min, profileLimits.resizeWidth.max, fallback.resizeWidth, warnings, "resizeWidth");
  const resizeHeight = normalizeNullableInteger(input.resizeHeight, profileLimits.resizeHeight.min, profileLimits.resizeHeight.max, fallback.resizeHeight, warnings, "resizeHeight");
  const ratioMatches = resizeWidth === null || resizeHeight === null || resizeWidth === resizeHeight * 2;
  const saveDepthMaps = typeof input.saveDepthMaps === "boolean" ? input.saveDepthMaps : fallback.saveDepthMaps;
  return {
    mapillaryImageSize: input.mapillaryImageSize && ["256", "1024", "2048", "original"].includes(input.mapillaryImageSize)
      ? input.mapillaryImageSize : fallback.mapillaryImageSize ?? "2048",
    sourceSizeMode: input.sourceSizeMode === "auto" ? "auto" : "manual",
    zoom: clampInteger(input.zoom, profileLimits.zoom.min, profileLimits.zoom.max, fallback.zoom, warnings, "zoom"),
    resizeWidth,
    resizeHeight,
    lockAspectRatio: ratioMatches && (typeof input.lockAspectRatio === "boolean" ? input.lockAspectRatio : true),
    jpegQuality: clampInteger(input.jpegQuality, profileLimits.jpegQuality.min, profileLimits.jpegQuality.max, fallback.jpegQuality, warnings, "jpegQuality"),
    workers: clampInteger(input.workers, profileLimits.workers.min, profileLimits.workers.max, fallback.workers, warnings, "workers"),
    autoWorkers: typeof input.autoWorkers === "boolean" ? input.autoWorkers : fallback.autoWorkers,
    metadataRetries: clampInteger(input.metadataRetries, profileLimits.metadataRetries.min, profileLimits.metadataRetries.max, fallback.metadataRetries, warnings, "metadataRetries"),
    tileRetries: clampInteger(input.tileRetries, profileLimits.tileRetries.min, profileLimits.tileRetries.max, fallback.tileRetries, warnings, "tileRetries"),
    requestTimeoutSecs: clampInteger(input.requestTimeoutSecs, profileLimits.requestTimeoutSecs.min, profileLimits.requestTimeoutSecs.max, fallback.requestTimeoutSecs, warnings, "requestTimeoutSecs"),
    saveDepthMaps,
    saveDepthMapMetadata: typeof input.saveDepthMapMetadata === "boolean" ? input.saveDepthMapMetadata : saveDepthMaps,
    writeXmp360: typeof input.writeXmp360 === "boolean" ? input.writeXmp360 : fallback.writeXmp360,
    writePanoId: typeof input.writePanoId === "boolean" ? input.writePanoId : fallback.writePanoId,
    writeCopyright: typeof input.writeCopyright === "boolean" ? input.writeCopyright : fallback.writeCopyright,
    writeSoftware: typeof input.writeSoftware === "boolean" ? input.writeSoftware : fallback.writeSoftware,
    overwrite: typeof input.overwrite === "boolean" ? input.overwrite : fallback.overwrite,
    namingTemplate: normalizeTemplate(input.namingTemplate, warnings, fallback.namingTemplate),
  };
}

function normalizeKind(value: unknown, warnings: string[]): ProfileKind {
  if (value === "builtin" || value === "custom" || value === "imported") return value;
  warnings.push("kind");
  return "imported";
}

function normalizeText(value: unknown, fallback: string, warnings: string[], key: string): string {
  if (typeof value === "string" && value.trim()) return value.trim();
  warnings.push(key);
  return fallback;
}

function normalizeMillis(value: unknown, fallback: number, warnings: string[], key: string): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.trunc(value);
  warnings.push(key);
  return fallback;
}

function normalizeTemplate(value: unknown, warnings: string[], fallback = defaultProfileSettings.namingTemplate): string {
  if (typeof value === "string" && value.trim()) return value.trim();
  warnings.push("namingTemplate");
  return fallback;
}

// Built-in profiles only spell out the settings that differ from the defaults;
// normalizeProfileSettings fills the rest (including the panorama metadata toggles).
function createBuiltInProfile(id: BuiltinProfileId, name: string, description: string, settings: Partial<ProfileSettings>): BuiltInWorkflowProfile {
  return Object.freeze({
    schemaVersion: PROFILE_SCHEMA_VERSION,
    id,
    name,
    description,
    kind: "builtin",
    locked: true,
    settings: Object.freeze(normalizeProfileSettings(settings)),
    createdAtMillis: builtinCreatedAtMillis,
    updatedAtMillis: builtinCreatedAtMillis,
  });
}

function clampInteger(value: unknown, min: number, max: number, fallback: number, warnings: string[], key: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    warnings.push(key);
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.round(value)));
}

function normalizeNullableInteger(
  value: unknown,
  min: number,
  max: number,
  fallback: number | null,
  warnings: string[],
  key: string,
): number | null {
  if (value == null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    warnings.push(key);
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.round(value)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
