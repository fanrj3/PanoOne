import type { JobConfig } from "../lib/appStorage";
import {
  applyProfileSettings,
  builtinProfileIds,
  createEditableProfile,
  findBuiltInProfile,
  findMatchingBuiltInProfile,
  normalizeEditableProfile,
  PROFILE_SCHEMA_VERSION,
  profileSettingsFromConfig,
  slugifyProfileName,
  type ProfileSettings,
  type WorkflowProfile,
} from "../lib/profiles";

export type PreferencesProfileState = {
  activeProfileId: string;
  savedProfiles: WorkflowProfile[];
};

export type PreferencesProfileSelection = {
  profileState: PreferencesProfileState;
  settings: ProfileSettings | null;
};

export type PreferencesProfileDuplicate = {
  profileState: PreferencesProfileState;
  profile: WorkflowProfile;
};

export type PreferencesProfileRename = {
  profileState: PreferencesProfileState;
  renamedProfile: WorkflowProfile | null;
};

export function selectPreferencesProfile(
  state: PreferencesProfileState,
  profileId: string,
  config?: JobConfig,
): PreferencesProfileSelection | null {
  if (profileId === "custom") {
    return {
      profileState: { ...state, activeProfileId: "custom" },
      settings: config?.customDownloadSettings?.[config.provider] ?? null,
    };
  }
  const selected = findBuiltInProfile(profileId, config?.provider)
    ?? state.savedProfiles.find((profile) => profile.id === profileId);
  if (!selected) return null;
  return {
    profileState: { ...state, activeProfileId: profileId },
    settings: { ...selected.settings },
  };
}

export function applyPreferencesProfileSettings(
  config: JobConfig,
  settings: Readonly<ProfileSettings>,
  profileId?: string,
): JobConfig {
  const next = applyProfileSettings(config, settings);
  return { ...next, ...(config.provider === "mapillary" ? { saveDepthMaps: false, saveDepthMapMetadata: false, lockAspectRatio: false } : {}),
    ...(profileId ? { activeDownloadProfileId: profileId } : {}) };
}

export function updatePreferencesSettings(
  state: PreferencesProfileState,
  config: ProfileSettings,
  patch: Partial<ProfileSettings>,
) {
  return {
    profileState: { ...state, activeProfileId: "custom" },
    config: { ...config, ...patch },
  };
}

export function duplicatePreferencesProfile(
  state: PreferencesProfileState,
  config: Partial<ProfileSettings> & { provider?: JobConfig["provider"] },
  name: string,
  description: string,
  now = Date.now(),
): PreferencesProfileDuplicate {
  const profile = createEditableProfile({
    name,
    description,
    settings: profileSettingsFromConfig(config),
    existingIds: [...builtinProfileIds, ...state.savedProfiles.map((item) => item.id)],
    now,
  });
  return {
    profileState: {
      activeProfileId: profile.id,
      savedProfiles: [profile, ...state.savedProfiles],
    },
    profile,
  };
}

export function renamePreferencesProfile(
  state: PreferencesProfileState,
  profileName: string,
  profileDescription: string,
  now = Date.now(),
): PreferencesProfileRename {
  const name = profileName.trim();
  const selected = state.savedProfiles.find((profile) => profile.id === state.activeProfileId);
  if (!selected || !name) return { profileState: state, renamedProfile: null };
  const renamedProfile = {
    ...selected,
    name,
    description: profileDescription.trim(),
    updatedAtMillis: now,
  };
  return {
    profileState: {
      ...state,
      savedProfiles: state.savedProfiles.map((profile) => profile.id === selected.id ? renamedProfile : profile),
    },
    renamedProfile,
  };
}

export function preferencesProfileForExport(
  state: PreferencesProfileState,
  config: Partial<ProfileSettings> & { provider?: JobConfig["provider"] },
  customName: string,
  customDescription: string,
  now = Date.now(),
): WorkflowProfile {
  const builtInProfile = findBuiltInProfile(state.activeProfileId, config.provider);
  if (builtInProfile) {
    return {
      ...builtInProfile,
      settings: { ...builtInProfile.settings },
    };
  }
  const savedProfile = state.savedProfiles.find((profile) => profile.id === state.activeProfileId);
  if (savedProfile) return savedProfile;
  return {
    schemaVersion: PROFILE_SCHEMA_VERSION,
    id: "custom",
    name: customName,
    description: customDescription,
    kind: "custom",
    locked: false,
    settings: profileSettingsFromConfig(config),
    createdAtMillis: now,
    updatedAtMillis: now,
  };
}

export function preferencesProfileFileName(profile: WorkflowProfile) {
  return `panoon-profile-${slugifyProfileName(profile.name) || profile.id}.json`;
}

export function parsePreferencesProfileImport(
  input: unknown,
  state: PreferencesProfileState,
  now = Date.now(),
) {
  const items = Array.isArray(input) ? input : [input];
  const usedIds = new Set<string>([
    ...builtinProfileIds,
    ...state.savedProfiles.map((profile) => profile.id),
  ]);
  return items
    .map((item, index) => normalizeEditableProfile(item, usedIds, now + index))
    .filter((profile): profile is WorkflowProfile => Boolean(profile));
}

export function applyImportedPreferencesProfiles(
  state: PreferencesProfileState,
  importedProfiles: WorkflowProfile[],
): PreferencesProfileSelection | null {
  if (!importedProfiles.length) return null;
  return {
    profileState: {
      activeProfileId: importedProfiles[0].id,
      savedProfiles: [...importedProfiles, ...state.savedProfiles],
    },
    settings: importedProfiles[0].settings,
  };
}

export function resetPreferencesProfile(
  state: PreferencesProfileState,
  config: JobConfig,
  defaultConfig: JobConfig,
) {
  const settings = findBuiltInProfile("balanced", config.provider)!.settings;
  const profileId = findMatchingBuiltInProfile(settings, config.provider)?.id ?? "custom";
  return {
    profileState: { ...state, activeProfileId: profileId },
    config: {
      ...defaultConfig,
      ...settings,
      activeDownloadProfileId: profileId,
      customDownloadSettings: config.customDownloadSettings,
      providerDownloadSettings: config.providerDownloadSettings,
      network: config.network,
      provider: config.provider,
      mapillary: { ...config.mapillary, imageSize: settings.mapillaryImageSize ?? "2048" },
      inputPaths: config.inputPaths,
      inlinePanoids: config.inlinePanoids,
      outputDir: config.outputDir,
      // The workspace is where outputs live, not a preference, so a reset keeps it.
      workspaceRoot: config.workspaceRoot,
      workspaceName: config.workspaceName,
    },
  };
}
