import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { invoke } from "./invoke";

/**
 * Progress of the first-download tour (docs/design/first-panorama-onboarding.md §8).
 * No stored value means the tour was never started, so the start window offers it.
 */
export const firstPanoramaGuideStorageKey = "panoon.onboarding.first-panorama.v1";
const changedEvent = "panoon-first-panorama-guide-changed";
const projectKey = "panoon.onboarding.first-panorama.project";
const stepKey = "panoon.onboarding.first-panorama.step";
const profileKey = "panoon.onboarding.first-panorama.profile";

/**
 * Sample panoid offered by the download page's external-ID form: Google, 2026-04,
 * Broadway inside the tour block (checked 2026-11-27). Google retires panoids when
 * it publishes newer imagery, so this one will also go stale one day.
 */
export const samplePanoid = "0aQbHE7xmr8y6B0_swzGXQ";

export type FirstPanoramaGuideState = "new" | "active" | "done" | "dismissed";

function parseGuideState(value: string | null): FirstPanoramaGuideState {
  return value === "active" || value === "done" || value === "dismissed" ? value : "new";
}

function readKey(key: string): string {
  try { return window.localStorage.getItem(key) ?? ""; }
  catch { return ""; }
}

function writeKey(key: string, value: string): void {
  try {
    if (value) window.localStorage.setItem(key, value);
    else window.localStorage.removeItem(key);
  } catch { /* The tour still runs in memory for this window. */ }
}

/** Unreadable storage counts as "new": the offer may show once more, nothing else changes. */
export function readFirstPanoramaGuide(): FirstPanoramaGuideState {
  try { return parseGuideState(window.localStorage.getItem(firstPanoramaGuideStorageKey)); }
  catch { return "new"; }
}

export function writeFirstPanoramaGuide(state: FirstPanoramaGuideState): void {
  try {
    if (state === "new") window.localStorage.removeItem(firstPanoramaGuideStorageKey);
    else window.localStorage.setItem(firstPanoramaGuideStorageKey, state);
  } catch { /* The current window still follows the change in memory. */ }
  window.dispatchEvent(new CustomEvent(changedEvent, { detail: state }));
}

/**
 * Tour state shared by the start and main windows through the storage event.
 * `onActivate` runs when another window or component starts the tour.
 */
export function useFirstPanoramaGuide(onActivate?: () => void) {
  const [state, updateState] = useState(readFirstPanoramaGuide);
  const activate = useRef(onActivate);
  activate.current = onActivate;
  useEffect(() => {
    const apply = (next: FirstPanoramaGuideState) => {
      updateState(next);
      if (next === "active") activate.current?.();
    };
    const synchronize = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      if (event.key === firstPanoramaGuideStorageKey || event.key === null) apply(parseGuideState(event.newValue));
    };
    const synchronizeLocal = (event: Event) => apply((event as CustomEvent<FirstPanoramaGuideState>).detail);
    window.addEventListener("storage", synchronize);
    window.addEventListener(changedEvent, synchronizeLocal);
    return () => {
      window.removeEventListener("storage", synchronize);
      window.removeEventListener(changedEvent, synchronizeLocal);
    };
  }, []);
  const setState = useCallback((next: FirstPanoramaGuideState) => writeFirstPanoramaGuide(next), []);
  return [state, setState] as const;
}

// ---------------------------------------------------------------------------
// Tour steps, area and presets (design §4–§7)
// ---------------------------------------------------------------------------

export const tourStepIds = ["intro", "area", "collect", "process", "sample", "run", "open-download", "download", "view"] as const;
export type TourStepId = typeof tourStepIds[number];

/** One block next to the Flatiron Building, New York (west, south, east, north). */
export const tourBounds = ["-73.9905", "40.7405", "-73.989", "40.7417"] as const;
export const tourSampleCount = 5;
export const tourDownloadProfileId = "quick-preview";

export function readTourProject(): string { return readKey(projectKey); }
export function readTourStep(): TourStepId {
  const value = readKey(stepKey);
  return (tourStepIds as readonly string[]).includes(value) ? value as TourStepId : "intro";
}
export function writeTourStep(step: TourStepId): void { writeKey(stepKey, step); }
/** The Google download profile in use before step 8 switched it; "" when nothing needs restoring. */
export function readTourSavedProfile(): string { return readKey(profileKey); }
export function writeTourSavedProfile(id: string): void { writeKey(profileKey, id); }

/**
 * The tour switched Google to Quick Preview for its download; switch back once
 * it ends, also after an app restart in the middle of the tour (design §7).
 */
export function useTourProfileRestore(state: FirstPanoramaGuideState, selectGoogleProfile: (id: string) => void): void {
  const saved = state === "active" ? "" : readTourSavedProfile();
  const select = useRef(selectGoogleProfile);
  select.current = selectGoogleProfile;
  useEffect(() => {
    if (!saved) return;
    writeTourSavedProfile("");
    select.current(saved);
  }, [saved]);
}

/** Start the tour in a project: step 1, this project only. */
export function beginFirstPanoramaTour(projectDir: string): void {
  writeKey(projectKey, projectDir);
  writeTourStep("intro");
  writeFirstPanoramaGuide("active");
}

/** Same project folder, ignoring separators, a trailing separator and case (Windows paths). */
export function sameProjectPath(a: string | null | undefined, b: string | null | undefined): boolean {
  const normalize = (value: string) => value.trim().replace(/[\\/]+/g, "/").replace(/\/$/, "").toLowerCase();
  return Boolean(a && b) && normalize(a!) === normalize(b!);
}

const tourProjectNames = {
  zh: "纽约街区示例",
  en: "New York block sample",
  es: "Ejemplo de manzana de Nueva York",
  ja: "ニューヨーク街区のサンプル",
} as const;

/**
 * Create the tour's sample project under the default workspace root
 * (Documents\PanoOn) and stage it for the main window, without a folder picker.
 * create_session picks a new folder when the name is already taken.
 */
export async function createTourProject(language: keyof typeof tourProjectNames): Promise<string> {
  const parentDir = await invoke<string>("default_workspace_root");
  const name = tourProjectNames[language] ?? tourProjectNames.en;
  const workspace = await invoke<{ workspaceDir?: unknown }>("metadata_request", {
    request: { action: "session_create", parentDir, name, kind: "project" },
    waitForIdle: true,
  });
  const created = typeof workspace?.workspaceDir === "string" && workspace.workspaceDir.trim() ? workspace.workspaceDir : "";
  if (!created) throw new Error("The sample project was not created.");
  await invoke("stage_project_workspace", { path: created, workspace });
  return created;
}

// ---------------------------------------------------------------------------
// Session signals: SessionWorkspace publishes, the tour reads (design §9)
// ---------------------------------------------------------------------------

export type TourDownloadSignal = { state: string; success: number; exists: number; failed: number };

export type TourSessionSignals = {
  /** Open project folder; "" before a project is loaded. */
  workspaceDir: string;
  regionApplied: boolean;
  /** A metadata request (collection, processing, inspection) is running. */
  metadataPending: boolean;
  batches: number;
  records: number;
  error: boolean;
  sampleAvailable: boolean;
  /** Records in the result saved on the processing page this session; null before. */
  processed: number | null;
  download: TourDownloadSignal | null;
  downloadDir: string;
  /** The local service's source plugins for Google collection: still loading, read, or failed or missing. */
  sources: "loading" | "ready" | "failed";
};

/** What the tour asks SessionWorkspace for: its project and current step. */
export type TourControl = { projectDir: string; step: TourStepId | null };

export const emptyTourSignals: TourSessionSignals = {
  workspaceDir: "", regionApplied: false, metadataPending: false, batches: 0, records: 0, error: false,
  sampleAvailable: false, processed: null, download: null, downloadDir: "", sources: "ready",
};
const emptyControl: TourControl = { projectDir: "", step: null };

function createStore<T>(initial: T) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next: T) {
      if (Object.is(next, value)) return;
      value = next;
      listeners.forEach((listener) => listener());
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

const signalStore = createStore(emptyTourSignals);
const controlStore = createStore(emptyControl);

function sameSignals(a: TourSessionSignals, b: TourSessionSignals): boolean {
  return a.workspaceDir === b.workspaceDir && a.regionApplied === b.regionApplied && a.metadataPending === b.metadataPending
    && a.batches === b.batches && a.records === b.records && a.error === b.error && a.sampleAvailable === b.sampleAvailable
    && a.processed === b.processed && a.downloadDir === b.downloadDir && a.sources === b.sources
    && a.download?.state === b.download?.state && a.download?.success === b.download?.success
    && a.download?.exists === b.download?.exists && a.download?.failed === b.download?.failed;
}

export function publishTourSignals(next: TourSessionSignals): void {
  if (!sameSignals(signalStore.get(), next)) signalStore.set(next);
}
export function resetTourSignals(): void { signalStore.set(emptyTourSignals); }
export function useTourSignals(): TourSessionSignals {
  return useSyncExternalStore(signalStore.subscribe, signalStore.get, signalStore.get);
}

export function setTourControl(next: TourControl): void {
  const current = controlStore.get();
  if (current.projectDir !== next.projectDir || current.step !== next.step) controlStore.set(next);
}
export function useTourControl(): TourControl {
  return useSyncExternalStore(controlStore.subscribe, controlStore.get, controlStore.get);
}
