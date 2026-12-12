import { lazy, Suspense } from "react";
import type { JobConfig } from "../lib/appStorage";
import { downloadConfigForProvider } from "../lib/downloadPreferences";
import { isTauri } from "../lib/invoke";
import { readTourProject, sameProjectPath, useFirstPanoramaGuide, useTourProfileRestore } from "../lib/onboarding";
import { builtInProfiles } from "../lib/profiles";
import { createRetryableModuleLoader } from "../lib/retryableModuleLoader";
import { isWebRuntime } from "../lib/webRuntime";
import type { FirstPanoramaTourProps } from "./FirstPanoramaTour";

const loadFirstPanoramaTourModule = createRetryableModuleLoader(() => import("./FirstPanoramaTour"));
const LazyFirstPanoramaTour = lazy(async () => ({ default: (await loadFirstPanoramaTourModule()).FirstPanoramaTour }));

export type FirstPanoramaTourSlotProps = Pick<FirstPanoramaTourProps, "language" | "activeView" | "onNavigate" | "viewerOpen" | "onRetrySources"> & {
  /** The project open in the main window, or "" in quick mode. */
  projectDir: string;
  config: JobConfig;
  savedProfiles: readonly { id: string }[];
  onSelectProfile: (id: string, provider: JobConfig["provider"]) => void;
};

/**
 * The first-download tour in the main window (docs/design/first-panorama-onboarding.md).
 * It shows only in its sample project and only on the desktop, where the Kernel
 * runs collection and downloads. It also switches the Google profile back once
 * the tour has ended, even when the app quit in the middle of it.
 */
export function FirstPanoramaTourSlot({ projectDir, config, savedProfiles, onSelectProfile, ...props }: FirstPanoramaTourSlotProps) {
  const [state] = useFirstPanoramaGuide();
  const selectGoogleProfile = (id: string) => onSelectProfile(id, "google");
  useTourProfileRestore(state, selectGoogleProfile);
  const tourProject = readTourProject();
  if (!(state === "active" && isTauri() && !isWebRuntime() && sameProjectPath(projectDir, tourProject))) return null;
  return (
    <Suspense fallback={null}>
      <LazyFirstPanoramaTour
        key={tourProject}
        {...props}
        projectDir={tourProject}
        googleProfileId={downloadConfigForProvider(config, "google").activeDownloadProfileId ?? "custom"}
        restorableProfileIds={[...builtInProfiles.map((profile) => profile.id), ...savedProfiles.map((profile) => profile.id)]}
        onSelectGoogleProfile={selectGoogleProfile}
      />
    </Suspense>
  );
}
