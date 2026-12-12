import { useEffect, useRef, useState } from "react";
import { useTheme } from "next-themes";
import { usePalettePreferences, useThemeContrast } from "../components/AppThemeProvider";
import type { Locale } from "../i18n";
import type { JobConfig } from "../lib/appStorage";
import type { WorkflowProfile } from "../lib/profiles";
import { useStartupAnimation } from "../lib/startupAppearance";
import { loadI18nResource } from "../i18n";
import { mergeUserSettings, readUserSettingsFile, userSettingsSnapshot, userSettingsValues, writeUserSettingsFile, type UserSettingsFile } from "../lib/userSettings";

type Snapshot = ReturnType<typeof userSettingsSnapshot>;
type FileIssue = "invalid" | "read" | "write" | "changed" | "missing" | "apply";
type SettingsValues = ReturnType<typeof userSettingsValues>;

export function useUserSettingsFile(initialFile: UserSettingsFile | null, config: JobConfig, profiles: WorkflowProfile[], language: Locale,
  onApply: (values: SettingsValues) => void) {
  const { theme, setTheme } = useTheme();
  const { palette, flavor, setPalette, setFlavor } = usePalettePreferences();
  const { contrast, setContrast } = useThemeContrast();
  const [startupAnimation, setStartupAnimation] = useStartupAnimation();
  const [file, setFile] = useState(initialFile);
  const [issue, setIssue] = useState<FileIssue | null>(file?.invalid ? "invalid" : file?.readFailed ? "read" : null);
  const [fileReady, setFileReady] = useState(Boolean(file?.revision));
  const [reloading, setReloading] = useState(false);
  const [reloaded, setReloaded] = useState(false);
  const writer = useRef({
    revision: file?.revision ?? null,
    document: file?.document ?? null,
    lastRequested: null as string | null,
    next: null as Snapshot | null,
    writing: null as Promise<void> | null,
    reloading: false,
    conflicted: false,
  });

  useEffect(() => {
    const current = writer.current;
    if (!file || file.invalid || file.readFailed || current.conflicted || current.reloading) return;
    const snapshot = userSettingsSnapshot(config, profiles, language, { theme, palette, catppuccinFlavor: flavor, contrast, startupAnimation });
    const serialized = JSON.stringify(snapshot);
    if (current.lastRequested === serialized) return;
    const firstRead = current.lastRequested === null && current.revision !== null;
    current.lastRequested = serialized;
    if (firstRead) return;
    setReloaded(false);
    current.next = snapshot;
    if (current.writing) return;

    async function saveQueuedSettings() {
      try {
        while (current.next) {
          const document = mergeUserSettings(current.document, current.next);
          current.next = null;
          const revision = await writeUserSettingsFile(document, current.revision);
          if (!revision) {
            current.conflicted = true;
            current.next = null;
            setIssue("changed");
            return;
          }
          current.revision = revision;
          current.document = document;
          setFileReady(true);
          setIssue(null);
        }
      } catch {
        current.next = null;
        setIssue("write");
      } finally {
        current.writing = null;
      }
    }
    current.writing = Promise.resolve().then(saveQueuedSettings);
  }, [file, config, profiles, language, theme, palette, flavor, contrast, startupAnimation, reloading]);

  async function reload() {
    const current = writer.current;
    if (current.reloading) return;
    current.reloading = true;
    setReloading(true);
    setReloaded(false);
    try {
      await current.writing;
      const nextFile = await readUserSettingsFile({ applyToStorage: false });
      if (!nextFile?.document) {
        current.conflicted = true;
        if (nextFile && !nextFile.readFailed) {
          setFile(nextFile);
          setFileReady(Boolean(nextFile.revision));
        }
        setIssue(nextFile?.invalid ? "invalid" : !nextFile || nextFile.readFailed ? "read" : "missing");
        return;
      }
      const values = userSettingsValues(nextFile.document, {});
      if (values.language) await loadI18nResource(values.language);
      onApply(values);
      setTheme(values.appearance.theme);
      setContrast(values.appearance.contrast);
      setPalette(values.appearance.palette);
      setFlavor(values.appearance.flavor);
      setStartupAnimation(values.appearance.startupAnimation);
      current.revision = nextFile.revision;
      current.document = nextFile.document;
      current.lastRequested = null;
      current.conflicted = false;
      setFile(nextFile);
      setFileReady(true);
      setIssue(null);
      setReloaded(true);
    } catch {
      current.conflicted = true;
      setIssue("apply");
    } finally {
      current.reloading = false;
      setReloading(false);
    }
  }

  return file ? { path: file.path, fileReady, issue, reload, reloading, reloaded } : null;
}
