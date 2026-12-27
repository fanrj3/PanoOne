import { memo, useEffect, useRef } from "react";
import { isTauri } from "@tauri-apps/api/core";

type StartEarthBackgroundProps = {
  paused: boolean;
  onUnavailable?: () => void;
};

const clip = "/startup/earth-loop.mp4";

/** The clip already contains the Bayer pattern. The WebView compositor owns
 * playback, including while React is updating the project progress card. */
export const StartEarthBackground = memo(function StartEarthBackground({ paused, onUnavailable }: StartEarthBackgroundProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const pausedRef = useRef(paused);
  const unavailableRef = useRef(onUnavailable);
  const syncRef = useRef<(() => void) | null>(null);
  const startTimeRef = useRef<number | null>(null);
  pausedRef.current = paused;
  unavailableRef.current = onUnavailable;

  useEffect(() => {
    const host = hostRef.current!;
    const video = videoRef.current!;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const mediaAbort = new AbortController();
    let disposed = false, failed = false, loading = false, positioned = false;
    let inView = true, nativeVisible = true;
    let mediaObjectUrl: string | undefined;
    let unlistenFocus: (() => void) | undefined;
    let playRevision = 0;

    function unavailable() {
      if (disposed || failed) return;
      failed = true;
      video.pause();
      host.dataset.state = "unavailable";
      unavailableRef.current?.();
    }

    async function prepare() {
      loading = true;
      try {
        // WebView2's embedded-asset protocol has no seekable range. Give
        // the decoder a local Blob so the initial seek and loop both work.
        if (isTauri()) {
          const response = await fetch(clip, { signal: mediaAbort.signal });
          if (!response.ok) throw new Error("Local startup video unavailable");
          const blob = await response.blob();
          if (disposed) return;
          mediaObjectUrl = URL.createObjectURL(blob);
        }
        video.preload = "metadata";
        video.src = mediaObjectUrl ?? clip;
        video.load();
      } catch {
        unavailable();
      }
    }

    function syncPlayback() {
      if (disposed || failed) return;
      if (motion.matches || pausedRef.current || document.hidden || !inView || !nativeVisible) {
        playRevision++;
        video.pause();
        host.dataset.state = motion.matches ? "poster" : "paused";
        return;
      }
      if (!loading) {
        void prepare();
        return;
      }
      if (video.readyState < HTMLMediaElement.HAVE_METADATA) return;
      if (!positioned) {
        positioned = true;
        const last = Number.isFinite(video.duration) ? Math.max(0, Math.floor(video.duration - 5)) : 0;
        startTimeRef.current ??= Math.floor(Math.random() * (last + 1));
        try { video.currentTime = startTimeRef.current; } catch { /* Play from the beginning if seeking fails. */ }
      }
      if (video.seeking || !video.paused) return;
      const revision = ++playRevision;
      void video.play().then(() => {
        if (!disposed && revision === playRevision && !failed) host.dataset.state = "playing";
      }).catch(() => {
        if (revision === playRevision) unavailable();
      });
    }

    syncRef.current = syncPlayback;
    video.muted = true;
    video.addEventListener("error", unavailable);
    video.addEventListener("loadedmetadata", syncPlayback);
    video.addEventListener("seeked", syncPlayback);
    document.addEventListener("visibilitychange", syncPlayback);
    motion.addEventListener("change", syncPlayback);
    const observer = new IntersectionObserver(([entry]) => {
      inView = entry.isIntersecting;
      syncPlayback();
    });
    observer.observe(host);
    // A file picker can take focus while the window is still visible.
    // WebView2 can also report a hidden window as a visible document.
    if (isTauri()) {
      void import("@tauri-apps/api/window").then(async ({ getCurrentWindow }) => {
        if (disposed) return;
        const currentWindow = getCurrentWindow();
        let visibilityRevision = 0;
        async function updateVisibility(focused: boolean) {
          const revision = ++visibilityRevision;
          const visible = focused || await currentWindow.isVisible().catch(() => true);
          if (disposed || revision !== visibilityRevision) return;
          nativeVisible = visible;
          syncPlayback();
        }
        const stop = await currentWindow.onFocusChanged(({ payload }) => void updateVisibility(payload));
        if (disposed) { stop(); return; }
        unlistenFocus = stop;
        if (!visibilityRevision) void updateVisibility(false);
      }).catch(() => { /* Browser visibility remains the fallback. */ });
    }
    syncPlayback();
    return () => {
      disposed = true;
      syncRef.current = null;
      observer.disconnect();
      unlistenFocus?.();
      document.removeEventListener("visibilitychange", syncPlayback);
      motion.removeEventListener("change", syncPlayback);
      video.removeEventListener("error", unavailable);
      video.removeEventListener("loadedmetadata", syncPlayback);
      video.removeEventListener("seeked", syncPlayback);
      mediaAbort.abort();
      video.pause();
      if (mediaObjectUrl) URL.revokeObjectURL(mediaObjectUrl);
    };
  }, []);

  useEffect(() => { syncRef.current?.(); }, [paused]);

  return <div ref={hostRef} className="start-earth-background" data-state="poster" aria-hidden="true">
    <img className="start-earth-poster" src="/startup/earth-poster.webp" alt="" draggable={false} />
    <video ref={videoRef} className="start-earth-video" preload="none" muted loop playsInline tabIndex={-1} />
  </div>;
});
