import { useCallback, useEffect, useState } from "react";

export const startupAnimationStorageKey = "panoon.startup-animation.v1";
const changedEvent = "panoon-startup-animation-changed";

/** New installs and invalid stored values keep the decorative animation on. */
export function readStartupAnimationEnabled(): boolean {
  try { return window.localStorage.getItem(startupAnimationStorageKey) !== "false"; }
  catch { return true; }
}

export function useStartupAnimation() {
  const [enabled, updateEnabled] = useState(readStartupAnimationEnabled);
  useEffect(() => {
    const synchronize = (event: StorageEvent) => {
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      if (event.key === startupAnimationStorageKey || event.key === null) {
        updateEnabled(event.key === null || event.newValue !== "false");
      }
    };
    const synchronizeLocal = (event: Event) => updateEnabled((event as CustomEvent<boolean>).detail);
    window.addEventListener("storage", synchronize);
    window.addEventListener(changedEvent, synchronizeLocal);
    return () => {
      window.removeEventListener("storage", synchronize);
      window.removeEventListener(changedEvent, synchronizeLocal);
    };
  }, []);
  const setEnabled = useCallback((value: boolean) => {
    updateEnabled(value);
    try { window.localStorage.setItem(startupAnimationStorageKey, String(value)); }
    catch { /* The current window still honors the selection in memory. */ }
    window.dispatchEvent(new CustomEvent(changedEvent, { detail: value }));
  }, []);
  return [enabled, setEnabled] as const;
}
