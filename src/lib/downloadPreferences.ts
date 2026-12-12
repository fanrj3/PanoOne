import type { JobConfig } from "./appStorage";
import { applyPreferencesProfileSettings } from "../controllers/preferencesController";
import { findBuiltInProfile, findMatchingBuiltInProfile, profileSettingsEqual, profileSettingsFromConfig } from "./profiles";

export function downloadConfigForProvider(config: JobConfig, provider: JobConfig["provider"]): JobConfig {
  if (provider === config.provider) {
    const settings = profileSettingsFromConfig(config);
    return applyPreferencesProfileSettings(config, settings, config.activeDownloadProfileId ?? findMatchingBuiltInProfile(settings, provider)?.id ?? "custom");
  }
  const saved = config.providerDownloadSettings?.[provider];
  // Defaults for a provider the user has not tuned yet follow the Balanced
  // profile, which carries the legacy 4.2.2 numbers (zoom 3 / native / JPEG 80).
  const settings = saved?.settings ?? findBuiltInProfile("balanced", provider)!.settings;
  return applyPreferencesProfileSettings({ ...config, provider }, profileSettingsFromConfig(settings), saved?.profileId ?? "balanced");
}

export function saveProviderDownloadConfig(current: JobConfig, edited: JobConfig): JobConfig {
  const settings = profileSettingsFromConfig(edited);
  const profileId = edited.activeDownloadProfileId ?? "custom";
  const next = {
    ...current,
    providerDownloadSettings: {
      ...current.providerDownloadSettings,
      [edited.provider]: { profileId, settings },
    },
    customDownloadSettings: profileId === "custom"
      ? { ...current.customDownloadSettings, [edited.provider]: settings } : current.customDownloadSettings,
  };
  return edited.provider === current.provider
    ? applyPreferencesProfileSettings(next, settings, profileId) : next;
}

export function updateDownloadPreferences(current: JobConfig, update: JobConfig, defaultProfileId: string): JobConfig {
  let next = update;
  if (next === current) return current;
  if (next.provider !== current.provider) {
    const target = downloadConfigForProvider(current, next.provider);
    next = applyPreferencesProfileSettings(next, profileSettingsFromConfig(target), target.activeDownloadProfileId);
  } else if (!profileSettingsEqual(current, next) && next.activeDownloadProfileId === current.activeDownloadProfileId) {
    next = { ...next, activeDownloadProfileId: "custom" };
  }
  const settings = profileSettingsFromConfig(next);
  const profileId = next.activeDownloadProfileId ?? defaultProfileId;
  return { ...next,
    customDownloadSettings: profileId === "custom"
      ? { ...next.customDownloadSettings, [next.provider]: settings } : next.customDownloadSettings,
    providerDownloadSettings: { ...next.providerDownloadSettings, [current.provider]: {
      profileId: current.activeDownloadProfileId ?? defaultProfileId, settings: profileSettingsFromConfig(current),
    }, [next.provider]: { profileId, settings } },
  };
}
