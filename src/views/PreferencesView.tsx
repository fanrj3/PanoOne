import {
  AlertTriangle,
  ChevronDown,
  Copy,
  FileCheck2,
  FileDown,
  FileText,
  Film,
  Gauge,
  Globe2,
  Network,
  RefreshCcw,
  Monitor,
  Moon,
  Sun,
  TimerReset,
  UploadCloud,
} from "lucide-react";
import { invoke, isTauri } from "../lib/invoke";
import { RuntimeDiagnosticsPanel } from "../components/RuntimeDiagnosticsPanel";
import { open, save } from "@tauri-apps/plugin-dialog";
import { useEffect, useId, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { useTheme } from "next-themes";
import { usePalettePreferences, useThemeContrast } from "../components/AppThemeProvider";
import { useStartupAnimation } from "../lib/startupAppearance";

// Official palette/flavor names are product names shared by every locale.
const paletteNames = { calcite: "Calcite", everforest: "Everforest", catppuccin: "Catppuccin" } as const;
const flavorNames = { latte: "Latte", frappe: "Frappé", macchiato: "Macchiato", mocha: "Mocha" } as const;
import { defaultConfig, type JobConfig } from "../lib/appStorage";
import { getI18nResource, languageOptions, preloadI18nResource, type I18nResource, type Locale } from "../i18n";
import { useToast } from "../controllers/toastContext";
import { showInFolder } from "../lib/showInFolder";
import {
  applyImportedPreferencesProfiles,
  applyPreferencesProfileSettings,
  duplicatePreferencesProfile,
  parsePreferencesProfileImport,
  preferencesProfileFileName,
  preferencesProfileForExport,
  renamePreferencesProfile,
  resetPreferencesProfile,
  selectPreferencesProfile,
  updatePreferencesSettings,
  type PreferencesProfileState,
} from "../controllers/preferencesController";
import { compactPath, formatTemplate } from "../lib/uiFormatters";
import { downloadConfigForProvider, saveProviderDownloadConfig } from "../lib/downloadPreferences";
import {
  builtInProfilesForProvider,
  defaultProfileSettings,
  isBuiltInProfileId,
  type ProfileSettings,
} from "../lib/profiles";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Field, FieldContent, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Item, ItemContent, ItemDescription, ItemTitle } from "@/components/ui/item";
import { Select, SelectTrigger, SelectValue, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectSeparator } from "@/components/ui/select";
import { PreferenceNumberField } from "./PreferenceNumberField";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { ImageSizeSettings } from "./ImageSizeSettings";
import { useAcquisitionFields } from "./SourceSettingFields";
import { NetworkProxySettings } from "./NetworkProxySettings";
import { HelpTip } from "./SessionIndicators";
import { MapillaryCredentialField } from "../components/MapillaryCredentialField";
import { localizedText, type CredentialCheckStatus, type InstalledPlugin } from "../lib/kernelApi";
import { hasPluginSettings, sourceOptions, sourcePluginText, withAvailableDownloadAssets, type SourcePluginStatus } from "../lib/sourcePlugins";
import { PluginSettingsForm, pluginSettingsText } from "./PluginSettingsForm";
import { ThemeSelector, type ThemeOption } from "@/components/ui/theme-selector";
import { THEME_PREVIEWS } from "../themes/theme-previews";
import { HelpFaq } from "./HelpFaq";
import "./PreferencesView.css";

const googleTemplatePresets = [
  { key: "coordinate", value: defaultProfileSettings.namingTemplate },
  { key: "panoid", value: "{panoid}_{year}-{month}_z{zoom}_d{heading}.jpg" },
  { key: "compact", value: "{panoid}_z{zoom}.jpg" },
  { key: "folders", value: "{year}-{month}/{lat},{lon}_{panoid}_z{zoom}.jpg" },
  { key: "datePanoid", value: "{year}-{month}_{panoid}_{lat},{lon}_z{zoom}.jpg" },
] as const;

const sampleTokens = {
  lat: "35.681236",
  lon: "139.767125",
  year: "2024",
  month: "08",
  panoid: "XoqMpBltkgKHqLEhej0Rsg",
  heading: "180",
};

type PreferencesLabels = I18nResource["preferences"];

function profileSettingsSummary(settings: ProfileSettings & { mapillary?: JobConfig["mapillary"] }, labels: PreferencesLabels, provider: JobConfig["provider"]) {
  const output = settings.resizeWidth && settings.resizeHeight
    ? `${provider === "mapillary" ? "≤ " : ""}${settings.resizeWidth}×${settings.resizeHeight}`
    : labels.keepSourceSize;
  const source = provider !== "mapillary" && provider !== "google" ? provider
    : settings.sourceSizeMode === "auto" ? labels.sourceSizeAuto : `${labels.sourceSizeManual} · ${provider === "mapillary" ? `Mapillary ${settings.mapillary?.imageSize ?? settings.mapillaryImageSize ?? "2048"}` : `${labels.googleZoom} ${settings.zoom}`}`;
  return `${source} · ${output} · ${formatTemplate(labels.workersCount, { n: settings.workers })} · JPEG ${settings.jpegQuality}${provider === "google" && settings.saveDepthMaps ? " · PNG" : ""}${provider === "google" && settings.saveDepthMapMetadata ? " · JSON" : ""}`;
}

export type PreferencesViewProps = {
  config: JobConfig;
  sourcePlugins: SourcePluginStatus;
  pluginSettingsTarget?: string;
  settingsPlugins?: { port: number; plugins: InstalledPlugin[] | "error" | undefined } | null;
  settingsFile?: ReactNode;
  onOpenPlugins: () => void;
  onCheckMapillaryCredential: () => Promise<CredentialCheckStatus>;
  progressOverlayEnabled: boolean;
  normalizedWorkers?: number | null;
  unknownTemplateTokens: string[];
  profileState: PreferencesProfileState;
  language: Locale;
  languageBusy: boolean;
  areaCalibrationCount: number;
  preferencesLabels: PreferencesLabels;
  onSetProfileState: Dispatch<SetStateAction<PreferencesProfileState>>;
  onSetConfig: Dispatch<SetStateAction<JobConfig>>;
  onShowToast: (tone: "success" | "warning" | "error" | "info", title: string, description?: string) => void;
  onSelectLanguage: (language: Locale) => void | Promise<void>;
  onClearAreaCalibration: () => void;
};

function previewTemplate(template: string, zoom: number, provider: JobConfig["provider"]) {
  const sourceId = provider === "mapillary" ? "1035526562465835" : sampleTokens.panoid;
  const tokens = { ...sampleTokens, lat: "35.68123600", lon: "139.76712500", provider, source_id: sourceId, panoid: sourceId, zoom: String(provider === "mapillary" ? 0 : zoom) };
  const name = template.replace(/\{(lat|lon|year|month|panoid|heading|zoom|provider|source_id)\}/g, (_, token: keyof typeof tokens) => tokens[token]);
  return /\.jpe?g$/i.test(name) ? name : `${name}.jpg`;
}

function PreferenceControl(props: Omit<React.ComponentProps<typeof PreferenceNumberField>, "errorMessages"> & { labels: PreferencesLabels }) {
  return <PreferenceNumberField {...props} errorMessages={{ required: props.labels.numberRequired, number: props.labels.numberInvalid, range: props.labels.numberRange, step: props.labels.numberStep }} />;
}

function PreferenceToggle({ label, description, checked, onCheckedChange, icon }: {
  label: string;
  description: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  icon?: ReactNode;
}) {
  const id = useId();
  return (
    <Field className="preference-toggle-item" orientation="horizontal">
      <FieldContent>
        <div className="flex items-center gap-1"><FieldLabel htmlFor={id}>{icon}{label}</FieldLabel><HelpTip label={description} name={label} /></div>
        <FieldDescription className="sr-only" id={`${id}-description`}>{description}</FieldDescription>
      </FieldContent>
      <Switch id={id} aria-describedby={`${id}-description`} checked={checked} onCheckedChange={onCheckedChange} />
    </Field>
  );
}

function SourceDownloadPreferences({
  config: workspaceConfig,
  sourcePlugins,
  onCheckMapillaryCredential,
  profileState: workspaceProfileState,
  language,
  preferencesLabels,
  onSetProfileState: onSetWorkspaceProfileState,
  onSetConfig: onSetWorkspaceConfig,
  onShowToast,
  provider: editingProvider,
  providerName,
}: PreferencesViewProps & { provider: JobConfig["provider"]; providerName: string }) {
  const sectionId = useId();
  const toast = useToast();
  const [profileIssue, setProfileIssue] = useState("");
  const [numericResetRevision, setNumericResetRevision] = useState(0);
  const config = downloadConfigForProvider(workspaceConfig, editingProvider);
  const { fields, options: sourceSizes } = useAcquisitionFields(sourcePlugins, config, onSetWorkspaceConfig, language);
  const profileState = { ...workspaceProfileState, activeProfileId: config.activeDownloadProfileId ?? "custom" };
  const builtInProfiles = builtInProfilesForProvider(editingProvider);
  const templatePresets = editingProvider === "google"
    ? googleTemplatePresets.map(preset => ({ ...preset, ...preferencesLabels.templatePresets[preset.key] }))
    : [{ key: "compact", value: "{source_id}.jpg", label: preferencesLabels.sourceIdTemplate, description: preferencesLabels.sourceIdTemplateHelp }];
  const knownTokens = new Set(["lat", "lon", "year", "month", "panoid", "heading", "zoom", "provider", "source_id"]);
  const allowedTemplateTokens = (editingProvider === "google"
    ? ["panoid", "provider", "source_id", "lat", "lon", "year", "month", "heading", "zoom"]
    : ["source_id", "provider", "lat", "lon", "year", "month", "heading"]).map((token) => "{" + token + "}");
  const unknownTemplateTokens = [...config.namingTemplate.matchAll(/\{([^}]+)\}/g)]
    .map((match) => match[1]).filter((token) => !knownTokens.has(token));
  const onSetConfig: Dispatch<SetStateAction<JobConfig>> = (update) => {
    onSetWorkspaceConfig((current) => {
      const selected = downloadConfigForProvider(current, editingProvider);
      const edited = typeof update === "function" ? update(selected) : update;
      return saveProviderDownloadConfig(current, edited);
    });
  };
  const onSetProfileState: Dispatch<SetStateAction<PreferencesProfileState>> = (update) => {
    onSetWorkspaceProfileState((current) => {
      const selected = { ...current, activeProfileId: profileState.activeProfileId };
      const edited = typeof update === "function" ? update(selected) : update;
      return { ...edited, activeProfileId: editingProvider === workspaceConfig.provider ? edited.activeProfileId : current.activeProfileId };
    });
  };
  const profileImportInputRef = useRef<HTMLInputElement | null>(null);
  const namingTemplateInputRef = useRef<HTMLInputElement | null>(null);
  const { activeProfileId, savedProfiles } = profileState;
  const selectedSavedProfile = savedProfiles.find((profile) => profile.id === activeProfileId);
  const selectedBuiltInProfileLabels = isBuiltInProfileId(activeProfileId)
    ? preferencesLabels.builtInProfiles[activeProfileId]
    : null;
  const activeProfileLabel = activeProfileId === "custom"
    ? preferencesLabels.customProfile
    : selectedSavedProfile?.name
      ?? selectedBuiltInProfileLabels?.label
      ?? preferencesLabels.customProfile;
  const [profileRenameName, setProfileRenameName] = useState(selectedSavedProfile?.name ?? "");
  const [profileRenameDescription, setProfileRenameDescription] = useState(selectedSavedProfile?.description ?? "");

  useEffect(() => {
    setProfileRenameName(selectedSavedProfile?.name ?? "");
    setProfileRenameDescription(selectedSavedProfile?.description ?? "");
  }, [selectedSavedProfile?.description, selectedSavedProfile?.id, selectedSavedProfile?.name]);

  const selectedTemplatePreset = templatePresets.find((preset) => preset.value === config.namingTemplate);
  const namingPreview = previewTemplate(config.namingTemplate, config.zoom, config.provider);
  function applyWorkflowProfile(profileId: string) {
    const result = selectPreferencesProfile(profileState, profileId, config);
    if (!result) return;
    setNumericResetRevision((value) => value + 1);
    onSetProfileState((current) => ({ ...current, activeProfileId: result.profileState.activeProfileId }));
    const settings = result.settings;
    if (settings) {
      onSetConfig((current) => applyPreferencesProfileSettings(current, settings, profileId));
    } else {
      onSetConfig((current) => ({ ...current, activeDownloadProfileId: profileId }));
    }
  }

  function updatePreferenceSettings(patch: Partial<ProfileSettings>) {
    const result = updatePreferencesSettings(profileState, config, patch);
    onSetProfileState((current) => ({ ...current, activeProfileId: result.profileState.activeProfileId }));
    onSetConfig((current) => ({
      ...current, ...patch, activeDownloadProfileId: "custom",
      ...(patch.mapillaryImageSize ? { mapillary: { ...current.mapillary, imageSize: patch.mapillaryImageSize } } : {}),
    }));
  }

  function duplicateActiveProfile() {
    const result = duplicatePreferencesProfile(
      profileState,
      config,
      formatTemplate(preferencesLabels.duplicateName, { name: activeProfileLabel }),
      preferencesLabels.duplicateDescription,
    );
    onSetProfileState((current) => ({
      activeProfileId: result.profile.id,
      savedProfiles: [result.profile, ...current.savedProfiles],
    }));
    onSetConfig((current) => ({ ...current, activeDownloadProfileId: result.profile.id }));
    onShowToast("success", preferencesLabels.duplicateCreated, result.profile.name);
  }

  function renameActiveProfile() {
    const result = renamePreferencesProfile(profileState, profileRenameName, profileRenameDescription);
    if (!result.renamedProfile) {
      setProfileIssue(preferencesLabels.renameUnavailable);
      return;
    }
    setProfileIssue("");
    const renamedProfile = result.renamedProfile;
    onSetProfileState((current) => ({
      ...current,
      savedProfiles: current.savedProfiles.map((profile) => profile.id === renamedProfile.id ? renamedProfile : profile),
    }));
    onShowToast("success", preferencesLabels.renameSaved, renamedProfile.name);
  }

  async function exportActiveProfile() {
    const profile = preferencesProfileForExport(
      profileState,
      config,
      preferencesLabels.customProfile,
      preferencesLabels.customProfileDescription,
    );
    const fileName = preferencesProfileFileName(profile);
    const contents = JSON.stringify(profile, null, 2);
    if (isTauri()) {
      try {
        const selected = await save({
          defaultPath: fileName,
          filters: [{ name: "JSON", extensions: ["json"] }],
        });
        if (!selected) return;
        await invoke("write_text_file", { path: selected, contents });
        toast.showActionToast({
          title: preferencesLabels.exportStarted,
          description: compactPath(selected),
          action: { label: getI18nResource(language).common.showInFolder, onAction: () => { void showInFolder(selected).catch(() => undefined); } },
        });
      } catch (error) {
        onShowToast("error", preferencesLabels.exportFailed, String(error));
      }
      return;
    }
    const blob = new Blob([contents], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = fileName;
    link.click();
    URL.revokeObjectURL(url);
    onShowToast("success", preferencesLabels.exportStarted, fileName);
  }

  async function applyImportedProfileText(contents: string) {
    const importedProfiles = parsePreferencesProfileImport(JSON.parse(contents), profileState);
    if (!importedProfiles.length) {
      setProfileIssue(preferencesLabels.importFailed);
      return;
    }
    setProfileIssue("");
    onSetProfileState((current) => applyImportedPreferencesProfiles(current, importedProfiles)!.profileState);
    onSetConfig((current) => applyPreferencesProfileSettings(current, importedProfiles[0].settings, importedProfiles[0].id));
    setNumericResetRevision((value) => value + 1);
    onShowToast(
      "success",
      preferencesLabels.importSuccess,
      formatTemplate(preferencesLabels.importSuccessDescription, { count: importedProfiles.length }),
    );
  }

  async function importProfileFile(file: File | undefined) {
    if (!file) return;
    try {
      await applyImportedProfileText(await file.text());
    } catch {
      setProfileIssue(preferencesLabels.importFailedFull);
    }
  }

  async function chooseProfileImport() {
    if (!isTauri()) {
      profileImportInputRef.current?.click();
      return;
    }
    try {
      const selected = await open({
        directory: false,
        multiple: false,
        filters: [{ name: "JSON", extensions: ["json"] }],
      });
      if (typeof selected !== "string") return;
      const contents = await invoke<string>("read_text_file", { path: selected });
      await applyImportedProfileText(contents);
    } catch {
      setProfileIssue(preferencesLabels.importFailedFull);
    }
  }

  /** Reset only replaces settings, so it happens at once and offers Undo instead of asking first. */
  function resetPreferences() {
    const previous = { activeProfileId: profileState.activeProfileId, config };
    const result = resetPreferencesProfile(profileState, config, defaultConfig);
    onSetProfileState((current) => ({ ...current, activeProfileId: result.profileState.activeProfileId }));
    onSetConfig((current) => resetPreferencesProfile(profileState, current, defaultConfig).config);
    setNumericResetRevision((value) => value + 1);
    const common = getI18nResource(language).common;
    toast.showActionToast({
      title: formatTemplate(preferencesLabels.resetDoneShort, { provider: providerName }),
      action: {
        label: common.undo,
        doneTitle: preferencesLabels.resetUndone,
        onAction: () => {
          onSetProfileState((current) => ({ ...current, activeProfileId: previous.activeProfileId }));
          onSetConfig(previous.config);
          setNumericResetRevision((value) => value + 1);
        },
      },
    });
  }

  return <div className="plugin-download-settings">
            {editingProvider === "mapillary" && <MapillaryCredentialField language={language} checkCredential={onCheckMapillaryCredential} />}
            <section className="profile-selector-panel">
              <Field>
                <div className="flex items-center gap-1">
                  <FieldLabel htmlFor={`${sectionId}-profile`}>{preferencesLabels.profileSelector}</FieldLabel>
                  <HelpTip name={preferencesLabels.profileSelector} label={[
                    preferencesLabels.profileSelectorDescription,
                    selectedSavedProfile?.description || selectedBuiltInProfileLabels?.description || preferencesLabels.customProfileDescription,
                    profileSettingsSummary(withAvailableDownloadAssets(config, sourcePlugins), preferencesLabels, config.provider),
                  ].join(" ")} />
                </div>
                <Select value={activeProfileId} onValueChange={applyWorkflowProfile}>
                  <SelectTrigger id={`${sectionId}-profile`} className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent position="popper">
                    <SelectGroup>
                      <SelectLabel>{preferencesLabels.builtInGroup}</SelectLabel>
                      {builtInProfiles.map((profile) => <SelectItem key={profile.id} value={profile.id}>{preferencesLabels.builtInProfiles[profile.id].label}</SelectItem>)}
                      <SelectItem value="custom">{preferencesLabels.customProfile}</SelectItem>
                    </SelectGroup>
                    {savedProfiles.length > 0 && <><SelectSeparator /><SelectGroup><SelectLabel>{preferencesLabels.savedGroup}</SelectLabel>
                      {savedProfiles.map((profile) => <SelectItem key={profile.id} value={profile.id}>{profile.name}</SelectItem>)}
                    </SelectGroup></>}
                  </SelectContent>
                </Select>
              </Field>
              <Collapsible className="preferences-disclosure">
                <CollapsibleTrigger asChild><Button type="button" variant="ghost" size="sm" className="preferences-disclosure-trigger"><ChevronDown size={15} />{preferencesLabels.manageProfiles}</Button></CollapsibleTrigger>
                <CollapsibleContent>              <div className="profile-management-bar">
                <Button type="button" variant="outline" onClick={duplicateActiveProfile}>
                  <Copy size={15} /> {preferencesLabels.duplicateProfile}
                </Button>
                <Button type="button" variant="outline" onClick={() => { void exportActiveProfile(); }}>
                  <FileDown size={15} /> {preferencesLabels.exportProfile}
                </Button>
                <Button type="button" variant="outline" onClick={() => { void chooseProfileImport(); }}>
                  <UploadCloud size={15} /> {preferencesLabels.importProfile}
                </Button>
                <input
                  ref={profileImportInputRef}
                  type="file"
                  accept="application/json,.json"
                  className="hidden-file-input"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.currentTarget.value = "";
                    void importProfileFile(file);
                  }}
                />
              </div>
              {profileIssue ? <FieldError className="profile-issue">{profileIssue}</FieldError> : null}
              {selectedSavedProfile ? (
                <div className="profile-rename-panel">
                  <Field>
                    <FieldLabel htmlFor={`${sectionId}-profile-name`}>{preferencesLabels.profileName}</FieldLabel>
                    <Input id={`${sectionId}-profile-name`} value={profileRenameName} onChange={(event) => setProfileRenameName(event.target.value)} />
                  </Field>
                  <Field>
                    <FieldLabel htmlFor={`${sectionId}-profile-description`}>{preferencesLabels.profileDescription}</FieldLabel>
                    <Input id={`${sectionId}-profile-description`} value={profileRenameDescription} onChange={(event) => setProfileRenameDescription(event.target.value)} />
                  </Field>
                  <Button
                    type="button"
                    onClick={renameActiveProfile}
                    disabled={!profileRenameName.trim()}
                  >
                    <FileCheck2 size={15} /> {preferencesLabels.renameProfile}
                  </Button>
                </div>
              ) : null}
</CollapsibleContent>
              </Collapsible>
            </section>
            <Collapsible className="preferences-disclosure">
              <CollapsibleTrigger asChild><Button type="button" variant="ghost" className="preferences-disclosure-trigger"><ChevronDown size={15} />{preferencesLabels.image}</Button></CollapsibleTrigger>
              <CollapsibleContent><section className="preference-section">
                {fields}
                <ImageSizeSettings
                  key={editingProvider}
                  sourceSizes={sourceSizes}
                  resetKey={`${editingProvider}-${numericResetRevision}`}
                  config={config}
                  labels={preferencesLabels}
                  onChange={updatePreferenceSettings}
                  onMapillarySizeChange={(mapillaryImageSize) => updatePreferenceSettings({ mapillaryImageSize })}
                />
                <PreferenceControl
                  labels={preferencesLabels}
                  resetKey={`${editingProvider}-${activeProfileId}-${numericResetRevision}`}
                  label={preferencesLabels.jpegQuality}
                  value={config.jpegQuality}
                  min={50}
                  max={100}
                  step={1}
                  unit="%"
                  description={preferencesLabels.jpegHelp}
                  onChange={(jpegQuality) => updatePreferenceSettings({ jpegQuality })}
                />
              </section></CollapsibleContent>
            </Collapsible>
            <Collapsible className="preferences-disclosure">
              <CollapsibleTrigger asChild><Button type="button" variant="ghost" className="preferences-disclosure-trigger"><ChevronDown size={15} />{preferencesLabels.output}</Button></CollapsibleTrigger>
              <CollapsibleContent><section className="preference-section output-preferences">
              <PreferenceToggle label={preferencesLabels.overwriteExisting} description={preferencesLabels.overwriteHelp} checked={config.overwrite} onCheckedChange={(overwrite) => updatePreferenceSettings({ overwrite })} />
              <Card className="template-builder" size="sm" variant="flat">
                <CardHeader className="template-head">
                  <div className="flex items-center gap-1">
                    <CardTitle className="parameter-title" id={`${sectionId}-naming-template-label`}>
                      {preferencesLabels.namingTemplate}
                    </CardTitle>
                    <HelpTip label={`${preferencesLabels.namingHelp} ${preferencesLabels.tokens} ${allowedTemplateTokens.join(" ")}`} name={preferencesLabels.namingTemplate} />
                  </div>
                  <Badge variant="secondary">{selectedTemplatePreset?.label ?? preferencesLabels.customTemplate}</Badge>
                </CardHeader>
                <CardContent className="template-builder-content">
                <Item className="template-preview" variant="muted" size="xs"><ItemContent><ItemTitle>{preferencesLabels.preview}</ItemTitle><ItemDescription><code>{namingPreview}</code></ItemDescription></ItemContent></Item>
                <Field>
                  <div className="flex items-center gap-1">
                    <FieldLabel htmlFor={`${sectionId}-naming-preset`}>{preferencesLabels.namingPreset}</FieldLabel>
                    <HelpTip name={preferencesLabels.namingPreset} label={selectedTemplatePreset?.description ?? preferencesLabels.customTemplateDescription} />
                  </div>
                  <Select value={selectedTemplatePreset?.key ?? "custom"} onValueChange={(presetKey) => {
                    const preset = templatePresets.find((item) => item.key === presetKey);
                    if (preset) updatePreferenceSettings({ namingTemplate: preset.value });
                    else namingTemplateInputRef.current?.focus();
                  }}>
                    <SelectTrigger id={`${sectionId}-naming-preset`} className="w-full"><SelectValue /></SelectTrigger>
                    <SelectContent position="popper"><SelectGroup>
                      {templatePresets.map((preset) => <SelectItem key={preset.key} value={preset.key}>{preset.label}</SelectItem>)}
                      <SelectItem value="custom">{preferencesLabels.customTemplate}</SelectItem>
                    </SelectGroup></SelectContent>
                  </Select>
                </Field>
                <Field data-invalid={unknownTemplateTokens.length > 0}>
                <Input
                  ref={namingTemplateInputRef}
                  aria-labelledby={`${sectionId}-naming-template-label`}
                  aria-invalid={unknownTemplateTokens.length > 0}
                  aria-describedby={unknownTemplateTokens.length > 0 ? `${sectionId}-naming-error` : undefined}
                  value={config.namingTemplate}
                  onChange={(event) => updatePreferenceSettings({ namingTemplate: event.target.value })}
                />
                {unknownTemplateTokens.length ? (
                  <FieldError id={`${sectionId}-naming-error`} className="template-warning" role="alert">
                    <AlertTriangle size={14} /> {formatTemplate(preferencesLabels.templateWarning, { tokens: unknownTemplateTokens.join(", "), allowed: allowedTemplateTokens.join(", ") })}
                  </FieldError>
                ) : null}
                </Field>
                </CardContent>
              </Card>
              </section></CollapsibleContent>
            </Collapsible>
            <Collapsible className="preferences-disclosure">
              <CollapsibleTrigger asChild><Button type="button" variant="ghost" className="preferences-disclosure-trigger"><ChevronDown size={15} />{preferencesLabels.requestSettings}</Button></CollapsibleTrigger>
              <CollapsibleContent><section className="preference-section" data-parameters="request">
                <h2><Network size={16} /> {preferencesLabels.network}</h2>
                <PreferenceToggle label={preferencesLabels.autoWorkers} description={preferencesLabels.autoWorkersHelp} checked={config.autoWorkers} onCheckedChange={(autoWorkers) => updatePreferenceSettings({ autoWorkers })} />
                <PreferenceControl
                  labels={preferencesLabels}
                  resetKey={`${editingProvider}-${activeProfileId}-${numericResetRevision}`}
                  label={preferencesLabels.workersLabel}
                  value={config.workers}
                  min={1}
                  max={128}
                  description={preferencesLabels.workersHelp}
                  onChange={(workers) => updatePreferenceSettings({ workers })}
                />
                <PreferenceControl
                  labels={preferencesLabels}
                  resetKey={`${editingProvider}-${activeProfileId}-${numericResetRevision}`}
                  label={preferencesLabels.timeout}
                  value={config.requestTimeoutSecs}
                  min={5}
                  max={120}
                  step={5}
                  unit={preferencesLabels.secondsUnit}
                  description={preferencesLabels.timeoutHelp}
                  onChange={(requestTimeoutSecs) => updatePreferenceSettings({ requestTimeoutSecs })}
                />
                <PreferenceControl
                  labels={preferencesLabels}
                  resetKey={`${editingProvider}-${activeProfileId}-${numericResetRevision}`}
                  label={preferencesLabels.metadataRetriesLabel}
                  value={config.metadataRetries}
                  min={0}
                  max={12}
                  description={preferencesLabels.metadataRetriesHelp}
                  onChange={(metadataRetries) => updatePreferenceSettings({ metadataRetries })}
                />
                <PreferenceControl
                  labels={preferencesLabels}
                  resetKey={`${editingProvider}-${activeProfileId}-${numericResetRevision}`}
                  label={preferencesLabels.tileRetriesLabel}
                  value={config.tileRetries}
                  min={0}
                  max={12}
                  description={preferencesLabels.tileRetriesHelp}
                  onChange={(tileRetries) => updatePreferenceSettings({ tileRetries })}
                />
              </section>
</CollapsibleContent>
            </Collapsible>
            {config.provider === "google" && <>            <Collapsible className="preferences-disclosure">
              <CollapsibleTrigger asChild><Button type="button" variant="ghost" className="preferences-disclosure-trigger"><ChevronDown size={15} />{preferencesLabels.panoramaMetadata}</Button></CollapsibleTrigger>
              <CollapsibleContent>{config.provider === "google" && <section className="preference-section" data-parameters="metadata">
                <h2><FileText size={16} /> {preferencesLabels.panoramaMetadata}</h2>
                <PreferenceToggle label={preferencesLabels.metadataXmp360} description={preferencesLabels.metadataXmp360Help} checked={config.writeXmp360} onCheckedChange={(writeXmp360) => updatePreferenceSettings({ writeXmp360 })} />
                <PreferenceToggle label={preferencesLabels.metadataPanoId} description={preferencesLabels.metadataPanoIdHelp} checked={config.writePanoId} onCheckedChange={(writePanoId) => updatePreferenceSettings({ writePanoId })} />
                <PreferenceToggle label={preferencesLabels.metadataCopyright} description={preferencesLabels.metadataCopyrightHelp} checked={config.writeCopyright} onCheckedChange={(writeCopyright) => updatePreferenceSettings({ writeCopyright })} />
                <PreferenceToggle label={preferencesLabels.metadataSoftware} description={preferencesLabels.metadataSoftwareHelp} checked={config.writeSoftware} onCheckedChange={(writeSoftware) => updatePreferenceSettings({ writeSoftware })} />
              </section>}

</CollapsibleContent>
            </Collapsible>
</>}
            <section className="preferences-reset">
              <Button type="button" variant="outline" onClick={resetPreferences}><RefreshCcw size={15} />{preferencesLabels.resetProvider}</Button>
              <HelpTip name={preferencesLabels.resetProvider} label={formatTemplate(preferencesLabels.resetHelp, { provider: providerName })} />
            </section>
  </div>;
}

function PluginSettingsSection({ id, label, target, children }: { id: string; label: string; target?: string; children: ReactNode }) {
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (target !== id) return;
    trigger.current?.focus({ preventScroll: true });
    trigger.current?.scrollIntoView({ block: "nearest" });
  }, [id, target]);
  return <Collapsible className="plugin-settings-section" defaultOpen={target === id}>
    <h2><CollapsibleTrigger asChild>
      <Button ref={trigger} type="button" variant="ghost" className="plugin-settings-trigger"><ChevronDown size={16} aria-hidden="true" />{label}</Button>
    </CollapsibleTrigger></h2>
    <CollapsibleContent className="plugin-settings-content">{children}</CollapsibleContent>
  </Collapsible>;
}

export function PreferencesView(props: PreferencesViewProps) {
  const {
    config: workspaceConfig, sourcePlugins, pluginSettingsTarget, language, languageBusy, progressOverlayEnabled,
    areaCalibrationCount, preferencesLabels, onSetConfig: onSetWorkspaceConfig, onSelectLanguage, settingsPlugins,
    onClearAreaCalibration, onOpenPlugins, settingsFile,
  } = props;
  const sectionId = useId();
  const [category, setCategory] = useState<"download" | "plugins" | "appearance" | "advanced">(
    pluginSettingsTarget && !hasPluginSettings(pluginSettingsTarget) ? "plugins" : "download",
  );
  const pluginSettingsLabels = pluginSettingsText[language];
  const categoryNavigationRef = useRef<HTMLDivElement>(null);
  const options = sourceOptions(sourcePlugins, language, "image");
  const pluginText = sourcePluginText[language];
  const depthEnabled = sourcePlugins === null || (sourcePlugins && sourcePlugins !== "error" && sourcePlugins.depthDecoder);
  const depthConfig = downloadConfigForProvider(workspaceConfig, "google");
  function updateDepth(patch: Partial<ProfileSettings>) {
    onSetWorkspaceConfig(current => {
      const config = downloadConfigForProvider(current, "google");
      const result = updatePreferencesSettings({ ...props.profileState, activeProfileId: config.activeDownloadProfileId ?? "custom" }, config, patch);
      return saveProviderDownloadConfig(current, applyPreferencesProfileSettings(config, result.config, result.profileState.activeProfileId));
    });
  }
  const { theme, setTheme, systemTheme } = useTheme();
  const { contrast, setContrast } = useThemeContrast();
  const { palette, setPalette, flavor, setFlavor } = usePalettePreferences();
  // Each thumbnail shows its palette as it would look with the current mode, contrast and flavor.
  const previewMode = (theme === "system" ? systemTheme : theme) === "light" ? "light" : "dark";
  const paletteOptions: ThemeOption[] = [
    { value: "calcite", label: paletteNames.calcite, colors: THEME_PREVIEWS[`calcite-${previewMode}`] },
    { value: "everforest", label: paletteNames.everforest, colors: THEME_PREVIEWS[`everforest-${previewMode}-${contrast}`] ?? THEME_PREVIEWS[`everforest-${previewMode}-medium`] },
    { value: "catppuccin", label: paletteNames.catppuccin, colors: THEME_PREVIEWS[`catppuccin-${flavor}`] ?? THEME_PREVIEWS["catppuccin-mocha"] },
  ];
  const [startupAnimationEnabled, setStartupAnimationEnabled] = useStartupAnimation();
  const startupAnimationText = language === "zh"
    ? { label: "启动页背景动画", description: "播放地球背景。关闭后保留静态画面；减少动态效果的系统偏好仍优先。" }
    : language === "ja"
      ? { label: "起動画面の背景アニメーション", description: "地球の背景を再生します。オフでは静止画を表示し、システムの視差効果設定を優先します。" }
      : language === "es"
        ? { label: "Animación de fondo al iniciar", description: "Reproduce el fondo de la Tierra. Al desactivar se muestra una imagen fija. Se respeta la preferencia de movimiento reducido." }
        : { label: "Startup background animation", description: "Play the Earth background. Turning it off keeps a still image. The system's reduced-motion preference takes priority." };
  const paletteText = language === "zh"
    ? { title: "主题系列", description: "为所有窗口选择配色。", flavor: "Catppuccin 口味", flavorDescription: "Latte 为浅色；Frappé、Macchiato 和 Mocha 为深色。" }
    : language === "ja"
      ? { title: "カラーパレット", description: "すべてのウィンドウの配色を選択します。", flavor: "Catppuccin フレーバー", flavorDescription: "Latte はライト、Frappé・Macchiato・Mocha はダークです。" }
      : language === "es"
        ? { title: "Paleta de colores", description: "Elige los colores de todas las ventanas.", flavor: "Variante Catppuccin", flavorDescription: "Latte es clara; Frappé, Macchiato y Mocha son oscuras." }
        : { title: "Color palette", description: "Choose the colors used across all windows.", flavor: "Catppuccin flavor", flavorDescription: "Latte is light; Frappé, Macchiato and Mocha are dark." };
  const themeText = language === "zh"
    ? { title: palette === "calcite" ? "Calcite 主题" : "Everforest 主题", description: palette === "calcite" ? "中性灰色界面与蓝色交互，适用于所有窗口。" : "柔和的森林色调，适用于所有窗口。", light: "浅色", dark: "深色", system: "跟随系统", contrast: "背景对比度", hard: "鲜明", medium: "适中", soft: "柔和" }
    : language === "ja"
      ? { title: palette === "calcite" ? "Calcite テーマ" : "Everforest テーマ", description: palette === "calcite" ? "すべてのウィンドウにニュートラルグレーと青の操作色を適用します。" : "すべてのウィンドウに柔らかな森の配色を適用します。", light: "ライト", dark: "ダーク", system: "システム", contrast: "背景のコントラスト", hard: "高", medium: "中", soft: "低" }
      : language === "es"
        ? { title: palette === "calcite" ? "Tema Calcite" : "Tema Everforest", description: palette === "calcite" ? "Grises neutros y controles azules en todas las ventanas." : "Colores suaves del bosque en todas las ventanas.", light: "Claro", dark: "Oscuro", system: "Sistema", contrast: "Contraste del fondo", hard: "Alto", medium: "Medio", soft: "Suave" }
        : { title: palette === "calcite" ? "Calcite theme" : "Everforest theme", description: palette === "calcite" ? "Neutral gray surfaces and blue controls across all windows." : "Warm forest colors across all windows.", light: "Light", dark: "Dark", system: "System", contrast: "Background contrast", hard: "Hard", medium: "Medium", soft: "Soft" };
  return (
    <section className="preferences-workbench preferences-card" data-view-transition>
      <div className="preferences-category-navigation" ref={categoryNavigationRef}>
        <ToggleGroup type="single" value={category} aria-label={preferencesLabels.categoryLabel} onValueChange={(value) => {
          if (value === "download" || value === "plugins" || value === "appearance" || value === "advanced") {
            setCategory(value);
            categoryNavigationRef.current?.scrollIntoView({ block: "start" });
          }
        }}>
          <ToggleGroupItem value="download" aria-controls={`${sectionId}-download`}>{preferencesLabels.downloadCategory}</ToggleGroupItem>
          {settingsPlugins && <ToggleGroupItem value="plugins" aria-controls={`${sectionId}-plugins`}>{pluginSettingsLabels.category}</ToggleGroupItem>}
          <ToggleGroupItem value="appearance" aria-controls={`${sectionId}-appearance`}>{preferencesLabels.appearanceCategory}</ToggleGroupItem>
          <ToggleGroupItem value="advanced" aria-controls={`${sectionId}-advanced`}>{preferencesLabels.advancedCategory}</ToggleGroupItem>
        </ToggleGroup>
        {category !== "plugins" && <HelpTip name={category === "download" ? preferencesLabels.downloadCategory : category === "appearance" ? preferencesLabels.appearanceCategory : preferencesLabels.advancedCategory} label={category === "download" ? preferencesLabels.downloadApplyHelp : category === "appearance" ? preferencesLabels.appearanceApplyHelp : preferencesLabels.advancedApplyHelp} />}
        {settingsFile}
      </div>
      <div className="preferences-workbench-body preferences-layout"><div className="preferences-main">
        <section id={`${sectionId}-download`} hidden={category !== "download"} aria-label={preferencesLabels.downloadCategory} className="preferences-category-content">
          {options.length > 0 || depthEnabled ? <>
            {options.map(({ provider, pluginId, label }) => <PluginSettingsSection key={provider} id={pluginId} label={label} target={pluginSettingsTarget}>
              <SourceDownloadPreferences {...props} provider={provider} providerName={label} />
            </PluginSettingsSection>)}
            {depthEnabled && <PluginSettingsSection id="panoone.gsv-depth" label={pluginText.depth} target={pluginSettingsTarget}>
              <PreferenceToggle label={preferencesLabels.depthMaps} description={preferencesLabels.depthMapsHelp} checked={depthConfig.saveDepthMaps} onCheckedChange={saveDepthMaps => updateDepth({ saveDepthMaps })} />
              <PreferenceToggle label={preferencesLabels.depthMapMetadata} description={preferencesLabels.depthMapMetadataHelp} checked={depthConfig.saveDepthMapMetadata} onCheckedChange={saveDepthMapMetadata => updateDepth({ saveDepthMapMetadata })} />
            </PluginSettingsSection>}
          </> : <section className="provider-preferences-panel">
            <div>
              <h2>{preferencesLabels.providerSettings}</h2>
              <p role="status">{sourcePlugins === undefined ? pluginText.loading : sourcePlugins === "error" ? pluginText.loadFailed : pluginText.empty}</p>
            </div>
            {sourcePlugins !== undefined && <Button variant="outline" onClick={onOpenPlugins}>{formatTemplate(getI18nResource(language).common.openPage, { page: getI18nResource(language).navigation.plugins })}</Button>}
          </section>}
        </section>
        {settingsPlugins && <section id={`${sectionId}-plugins`} hidden={category !== "plugins"} aria-label={pluginSettingsLabels.category} className="preferences-category-content">
          {Array.isArray(settingsPlugins.plugins) && settingsPlugins.plugins.length ? settingsPlugins.plugins.map((plugin) => (
            <PluginSettingsSection key={`${settingsPlugins.port}/${plugin.id}@${plugin.version}`} id={plugin.id}
              label={localizedText(plugin.displayName, language) || plugin.id} target={pluginSettingsTarget}>
              <PluginSettingsForm port={settingsPlugins.port} pluginId={plugin.id} language={language} />
            </PluginSettingsSection>
          )) : <section className="provider-preferences-panel">
            <p role="status">{settingsPlugins.plugins === "error" ? pluginSettingsLabels.failed : settingsPlugins.plugins ? pluginSettingsLabels.empty : pluginSettingsLabels.loading}</p>
            {settingsPlugins.plugins !== undefined && <Button variant="outline" onClick={onOpenPlugins}>{formatTemplate(getI18nResource(language).common.openPage, { page: getI18nResource(language).navigation.plugins })}</Button>}
          </section>}
        </section>}
        <section id={`${sectionId}-appearance`} hidden={category !== "appearance"} aria-label={preferencesLabels.appearanceCategory} className="preferences-category-content appearance-preferences">
            <section className="language-bar">
              <div>
                <h2><Globe2 size={16} /> {preferencesLabels.language}</h2>
              </div>
              <div className="language-options">
                <ToggleGroup
                  type="single"
                  value={language}
                  aria-label={preferencesLabels.language}
                  disabled={languageBusy}
                  onValueChange={(code) => {
                    const selected = languageOptions.find((item) => item.code === code);
                    if (selected) void onSelectLanguage(selected.code);
                  }}
                >
                  {languageOptions.map((item) => (
                    <ToggleGroupItem
                      key={item.code}
                      value={item.code}
                      lang={item.code === "zh" ? "zh-Hans" : item.code}
                      onPointerEnter={() => preloadI18nResource(item.code)}
                      onFocus={() => preloadI18nResource(item.code)}
                    >
                      {item.label}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
              </div>
            </section>

            <section className="language-bar appearance-palette">
              <div>
                <h2><Sun size={16} /> {paletteText.title} <HelpTip label={paletteText.description} name={paletteText.title} /></h2>
              </div>
              <ThemeSelector
                themes={paletteOptions}
                value={palette}
                aria-label={paletteText.title}
                itemClassName="w-32"
                onChange={(value) => {
                  if (value === "calcite" || value === "everforest" || value === "catppuccin") setPalette(value);
                }}
              />
            </section>

            {palette !== "catppuccin" ? <section className="language-bar">
              <div>
                <h2><Sun size={16} /> {themeText.title} <HelpTip label={themeText.description} name={themeText.title} /></h2>
              </div>
              <div className="language-options">
                <ToggleGroup type="single" value={theme} aria-label={themeText.title} onValueChange={(value) => {
                  if (value === "light" || value === "dark" || value === "system") setTheme(value);
                }}>
                  <ToggleGroupItem value="light"><Sun size={14} />{themeText.light}</ToggleGroupItem>
                  <ToggleGroupItem value="dark"><Moon size={14} />{themeText.dark}</ToggleGroupItem>
                  <ToggleGroupItem value="system"><Monitor size={14} />{themeText.system}</ToggleGroupItem>
                </ToggleGroup>
              </div>
            </section> : <section className="language-bar">
              <div>
                <h2><Sun size={16} /> {paletteText.flavor} <HelpTip label={paletteText.flavorDescription} name={paletteText.flavor} /></h2>
              </div>
              <div className="language-options">
                <Select value={String(flavor)} onValueChange={(value) => {
                  if (value === "latte" || value === "frappe" || value === "macchiato" || value === "mocha") setFlavor(value);
                }}><SelectTrigger aria-label={paletteText.flavor} className="w-full min-w-0"><SelectValue /></SelectTrigger><SelectContent position="popper"><SelectGroup>
                  <SelectItem value={"latte"}>{flavorNames.latte}</SelectItem>
                  <SelectItem value={"frappe"}>{flavorNames.frappe}</SelectItem>
                  <SelectItem value={"macchiato"}>{flavorNames.macchiato}</SelectItem>
                  <SelectItem value={"mocha"}>{flavorNames.mocha}</SelectItem>
                </SelectGroup></SelectContent></Select>
              </div>
            </section>}

            {palette === "everforest" && <section className="language-bar appearance-contrast">
              <h2 id={`${sectionId}-contrast`}>{themeText.contrast}</h2>
              <div className="language-options">
                <ToggleGroup type="single" value={contrast} aria-labelledby={`${sectionId}-contrast`} onValueChange={(value) => {
                  if (value === "hard" || value === "medium" || value === "soft") setContrast(value);
                }}>
                  {(["hard", "medium", "soft"] as const).map((value) => (
                    <ToggleGroupItem key={value} value={value}>{themeText[value]}</ToggleGroupItem>
                  ))}
                </ToggleGroup>
              </div>
            </section>}

            <PreferenceToggle label={startupAnimationText.label} description={startupAnimationText.description}
              icon={<Film size={16} aria-hidden="true" />} checked={startupAnimationEnabled} onCheckedChange={setStartupAnimationEnabled} />

            <PreferenceToggle
                label={preferencesLabels.progressOverlay}
                description={preferencesLabels.progressOverlayHelp}
                icon={<Gauge size={16} aria-hidden="true" />}
                checked={progressOverlayEnabled}
                onCheckedChange={(progressOverlayEnabled) => onSetWorkspaceConfig((current) => ({ ...current, progressOverlayEnabled }))}
            />


        </section>
        <section id={`${sectionId}-advanced`} hidden={category !== "advanced"} aria-label={preferencesLabels.advancedCategory} className="preferences-category-content">
          <NetworkProxySettings config={workspaceConfig} language={language} onSetConfig={onSetWorkspaceConfig} />
            <section className="calibration-panel">
              <div className="service-summary">
                <span><TimerReset size={16} /></span>
                <div>
                  <h2>{preferencesLabels.areaCalibration} <HelpTip label={preferencesLabels.areaCalibrationDescription} name={preferencesLabels.areaCalibration} /></h2>
                </div>
                <strong>{formatTemplate(preferencesLabels.areaCalibrationCount, { count: areaCalibrationCount })}</strong>
              </div>
              <Button type="button" variant="outline" onClick={onClearAreaCalibration} disabled={!areaCalibrationCount}>
                <RefreshCcw size={15} /> {preferencesLabels.clearAreaCalibration}
              </Button>
            </section>

            <Collapsible className="preferences-disclosure">
              <CollapsibleTrigger asChild><Button type="button" variant="ghost" className="preferences-disclosure-trigger"><ChevronDown size={15} />{preferencesLabels.runtimeDiagnostics}</Button></CollapsibleTrigger>
              <CollapsibleContent>            <RuntimeDiagnosticsPanel settings /></CollapsibleContent>
            </Collapsible>

        </section>
        <HelpFaq page="preferences" language={language} />
      </div></div>
    </section>
  );
}
