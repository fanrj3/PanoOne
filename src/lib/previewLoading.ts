import { convertFileSrc, invoke, isTauri } from "./invoke";
import { useEffect, useRef, useState } from "react";
import { startVisiblePolling } from "./visiblePolling";

function readPreviewDataUrl(path: string) {
  return invoke<string>("read_preview_image", { path });
}

export function useThrottledPreviewDataUrl(path: string, enabled: boolean) {
  const pathRef = useRef(path);
  const [loaded, setLoaded] = useState<[string, string]>();
  pathRef.current = path;

  useEffect(() => {
    if (enabled && path && isTauri()) {
      let cancelled: boolean | undefined;
      let lastRequestedPath: string | undefined;
      const stopPolling = startVisiblePolling({
        intervalMs: 5_000,
        task: async () => {
          const nextPath = pathRef.current;
          if (nextPath && nextPath !== lastRequestedPath) {
            lastRequestedPath = nextPath;
            const dataUrl = await readPreviewDataUrl(nextPath);
            if (!cancelled) setLoaded([nextPath, dataUrl]);
          }
        },
      });

      return () => {
        cancelled = true;
        stopPolling();
      };
    }
    setLoaded(undefined);
  }, [enabled, !!path]);

  return loaded?.[0] === path ? loaded[1] : "";
}

export type StickyPreviewImage = {
  /** The image that should be rendered: the new one when ready, otherwise the previous one. */
  src: string;
  /** Path belonging to src (may be the previous image while a new one is loading). */
  path: string;
  /** True when there is nothing to render yet. */
  waiting: boolean;
  /** True when src is the previous image while the current path is still loading/failing. */
  stale: boolean;
  /** True when the current path could not be loaded. */
  failed: boolean;
};

/**
 * Keep the previous panorama visible until the next one has actually loaded.
 *
 * Download snapshots expose the preview path as soon as a row is written, but
 * the webview can still race the file/asset protocol (and an old snapshot can
 * briefly keep a deleted path). Preloading through an Image avoids replacing a
 * good panorama with an empty <img> while the next file is not readable yet.
 */
export function useStickyPreviewImage(path: string, enabled = true, sampleUpdates = false): StickyPreviewImage {
  const latestPath = useRef(path);
  latestPath.current = path;
  const [display, setDisplay] = useState<{ path: string; src: string } | null>(null);
  const [requestedPath, setRequestedPath] = useState("");
  const [failedPath, setFailedPath] = useState("");
  const hasPath = Boolean(path);
  const immediatePath = sampleUpdates ? "" : path;

  useEffect(() => {
    if (!enabled || !hasPath || !isTauri()) return;
    let cancelled = false;
    let lastLoadedPath = "";
    let lastAttemptAt = -Infinity;
    const stopPolling = startVisiblePolling({
      intervalMs: 5_000,
      task: async () => {
        const nextPath = sampleUpdates ? latestPath.current : immediatePath;
        if (!nextPath || nextPath === lastLoadedPath || performance.now() - lastAttemptAt < 5_000) return;
        lastAttemptAt = performance.now();
        setRequestedPath(nextPath);
        try {
          const dataUrl = await readPreviewDataUrl(nextPath).catch(() => "");
          if (cancelled) return false;
          const src = dataUrl || convertFileSrc(nextPath);
          const image = new Image();
          image.src = src;
          await image.decode();
          if (cancelled) return false;
          lastLoadedPath = nextPath;
          setDisplay({ path: nextPath, src });
          setFailedPath("");
          return sampleUpdates;
        } catch {
          if (!cancelled) setFailedPath(nextPath);
        }
      },
    });
    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [enabled, hasPath, immediatePath, sampleUpdates]);

  return {
    src: display?.src || "",
    path: display?.path || "",
    waiting: !display && hasPath,
    stale: !!display && !!requestedPath && display.path !== requestedPath,
    failed: !!requestedPath && failedPath === requestedPath,
  };
}
