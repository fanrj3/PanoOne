import { useEffect, useRef } from "react";
import { isTauri } from "@tauri-apps/api/core";
import { createEarthDitherRenderer } from "../lib/earthDither";

type StartEarthBackgroundProps = {
  paused: boolean;
  onUnavailable?: () => void;
};

/** Decorative media only; project loading keeps this mounted and playing. */
export function StartEarthBackground({ paused, onUnavailable }: StartEarthBackgroundProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const posterRef = useRef<HTMLImageElement>(null);
  const pausedRef = useRef(paused);
  const unavailableRef = useRef(onUnavailable);
  const syncRef = useRef<(() => void) | null>(null);
  const startTimeRef = useRef<number | null>(null);
  pausedRef.current = paused;
  unavailableRef.current = onUnavailable;

  useEffect(() => {
    const host = hostRef.current, canvas = canvasRef.current;
    const video = videoRef.current, poster = posterRef.current;
    if (!host || !canvas || !video || !poster) return;
    const render = createEarthDitherRenderer(canvas);
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let disposed = false, inView = true, unavailable = false;
    let videoFailed = false, paintedVideo = false, playPending = false;
    let mediaLoadStarted = false;
    // WebView2's embedded-asset protocol reports an empty seekable range.
    // A local Blob gives the media decoder random access to the bundled clip.
    let mediaPrepared = !isTauri();
    let mediaObjectUrl: string | null = null;
    const mediaAbort = new AbortController();
    let startTimeApplied = false;
    let nativeFocused = true;
    let unlistenFocus: (() => void) | null = null;
    let playRevision = 0, frameId: number | null = null, resizeFrame: number | null = null;
    let frameType: "video" | "animation" | null = null;
    let lastDraw = -Infinity, lastMediaTime = -1;
    const frameInterval = 1000 / 30;

    function notifyUnavailable() {
      if (disposed || unavailable) return;
      unavailable = true;
      host!.dataset.state = "unavailable";
      unavailableRef.current?.();
    }

    function cancelFrame() {
      if (frameId === null) return;
      if (frameType === "video") video!.cancelVideoFrameCallback(frameId);
      else window.cancelAnimationFrame(frameId);
      frameId = null;
      frameType = null;
    }

    function paint(source: HTMLVideoElement | HTMLImageElement) {
      if (disposed || !render) return false;
      const width = host!.clientWidth, height = host!.clientHeight;
      const sourceWidth = source instanceof HTMLVideoElement ? source.videoWidth : source.naturalWidth;
      const sourceHeight = source instanceof HTMLVideoElement ? source.videoHeight : source.naturalHeight;
      try {
        return render(source, sourceWidth, sourceHeight, width, height);
      } catch {
        // A failed Canvas read must never interfere with opening a project.
        videoFailed = true;
        cancelFrame();
        video!.pause();
        canvas!.dataset.ready = "false";
        notifyUnavailable();
        return false;
      }
    }

    function paintStill() {
      if (!motion.matches && paintedVideo && video!.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
        if (paint(video!)) return;
      }
      if (poster!.complete && poster!.naturalWidth) paint(poster!);
    }

    function canAnimate() {
      return !disposed && !videoFailed && !motion.matches && !pausedRef.current
        && document.visibilityState === "visible" && inView && nativeFocused;
    }

    function scheduleFrame() {
      if (frameId !== null || !canAnimate() || video!.paused) return;
      const tick = (now: number) => {
        frameId = null;
        frameType = null;
        if (!canAnimate() || video!.paused) return;
        if (now - lastDraw >= frameInterval - 1 && video!.currentTime !== lastMediaTime
          && video!.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
          const elapsed = now - lastDraw;
          lastDraw = Number.isFinite(elapsed) ? now - elapsed % frameInterval : now;
          lastMediaTime = video!.currentTime;
          if (paint(video!)) paintedVideo = true;
        }
        scheduleFrame();
      };
      if (typeof video!.requestVideoFrameCallback === "function") {
        frameType = "video";
        frameId = video!.requestVideoFrameCallback(tick);
      } else {
        frameType = "animation";
        frameId = window.requestAnimationFrame(tick);
      }
    }

    function syncPlayback() {
      if (disposed) return;
      if (!render) {
        video!.pause();
        notifyUnavailable();
        return;
      }
      if (!canAnimate()) {
        playRevision++;
        playPending = false;
        cancelFrame();
        video!.pause();
        if (!unavailable) host!.dataset.state = motion.matches ? "poster" : "paused";
        if (document.visibilityState === "visible" && inView) paintStill();
        return;
      }
      if (!video!.paused) {
        host!.dataset.state = "playing";
        scheduleFrame();
        return;
      }
      if (playPending) return;
      const hasMetadata = video!.readyState >= HTMLMediaElement.HAVE_METADATA;
      if (!mediaPrepared || !hasMetadata) {
        if (!mediaLoadStarted) {
          mediaLoadStarted = true;
          if (mediaPrepared) {
            video!.preload = "metadata";
            video!.load();
          } else {
            void fetch("/startup/earth-loop.mp4", { signal: mediaAbort.signal })
              .then(response => {
                if (!response.ok) throw new Error("Local startup video unavailable");
                return response.blob();
              }).then(blob => {
                if (disposed) return;
                mediaObjectUrl = URL.createObjectURL(blob);
                mediaPrepared = true;
                video!.src = mediaObjectUrl;
                video!.preload = "metadata";
                video!.load();
              }).catch(() => { if (!disposed) handleVideoError(); });
          }
        }
        return;
      }
      if (!startTimeApplied) {
        // The bundled clip already excludes the opening and outro. Choose once
        // per window, leaving five seconds before the first native loop.
        const lastStartSecond = Number.isFinite(video!.duration)
          ? Math.max(0, Math.floor(video!.duration - 5)) : 0;
        startTimeRef.current ??= Math.floor(Math.random() * (lastStartSecond + 1));
        startTimeApplied = true;
        if (startTimeRef.current > 0) {
          try {
            video!.currentTime = startTimeRef.current;
            return;
          } catch {
            // Unsupported seeking retains the usable local clip and poster.
          }
        }
      }
      if (video!.seeking) return;
      playPending = true;
      const revision = ++playRevision;
      void video!.play().then(() => {
        if (disposed || revision !== playRevision) return;
        playPending = false;
        if (video!.paused) return;
        if (!canAnimate()) {
          video!.pause();
          return;
        }
        host!.dataset.state = "playing";
        scheduleFrame();
      }).catch(() => {
        if (disposed || revision !== playRevision) return;
        playPending = false;
        videoFailed = true;
        cancelFrame();
        paintStill();
        notifyUnavailable();
      });
    }

    function handleVideoError() {
      videoFailed = true;
      playRevision++;
      playPending = false;
      cancelFrame();
      video!.pause();
      paintedVideo = false;
      paintStill();
      notifyUnavailable();
    }

    function handlePosterLoad() {
      if (!paintedVideo) paintStill();
    }

    function handleLoadedData() {
      // Keep the decoded poster visible until requestVideoFrameCallback/rAF
      // supplies a real frame after the initial randomized seek.
      syncPlayback();
    }

    function resize() {
      if (resizeFrame !== null || disposed) return;
      resizeFrame = window.requestAnimationFrame(() => {
        resizeFrame = null;
        if (document.visibilityState === "visible" && inView) paintStill();
      });
    }

    syncRef.current = syncPlayback;
    video.addEventListener("error", handleVideoError);
    video.addEventListener("loadedmetadata", syncPlayback);
    video.addEventListener("loadeddata", handleLoadedData);
    video.addEventListener("seeked", syncPlayback);
    poster.addEventListener("load", handlePosterLoad);
    document.addEventListener("visibilitychange", syncPlayback);
    motion.addEventListener("change", syncPlayback);
    const resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(host);
    const intersectionObserver = new IntersectionObserver(([entry]) => {
      inView = entry.isIntersecting;
      syncPlayback();
    });
    intersectionObserver.observe(host);
    // WebView2 can keep visibilityState="visible" when its Tauri window hides.
    // Native focus also stops this nonessential loop while another app is active.
    if (isTauri()) {
      void import("@tauri-apps/api/window").then(async ({ getCurrentWindow }) => {
        if (disposed) return;
        const currentWindow = getCurrentWindow();
        let focusChanged = false;
        const unlisten = await currentWindow.onFocusChanged(({ payload }) => {
          if (disposed) return;
          focusChanged = true;
          nativeFocused = payload;
          syncPlayback();
        });
        if (disposed) { unlisten(); return; }
        unlistenFocus = unlisten;
        const focused = await currentWindow.isFocused();
        if (!disposed && !focusChanged) {
          nativeFocused = focused;
          syncPlayback();
        }
      }).catch(() => {
        // Missing native permissions retain the browser visibility fallback.
      });
    }
    paintStill();
    syncPlayback();

    return () => {
      disposed = true;
      playRevision++;
      syncRef.current = null;
      cancelFrame();
      if (resizeFrame !== null) window.cancelAnimationFrame(resizeFrame);
      resizeObserver.disconnect();
      intersectionObserver.disconnect();
      unlistenFocus?.();
      document.removeEventListener("visibilitychange", syncPlayback);
      motion.removeEventListener("change", syncPlayback);
      video.removeEventListener("error", handleVideoError);
      video.removeEventListener("loadedmetadata", syncPlayback);
      video.removeEventListener("loadeddata", handleLoadedData);
      video.removeEventListener("seeked", syncPlayback);
      poster.removeEventListener("load", handlePosterLoad);
      mediaAbort.abort();
      video.pause();
      if (mediaObjectUrl) URL.revokeObjectURL(mediaObjectUrl);
    };
  }, []);

  useEffect(() => { syncRef.current?.(); }, [paused]);

  return <div ref={hostRef} className="start-earth-background" data-state="poster" aria-hidden="true">
    <img ref={posterRef} className="start-earth-poster" src="/startup/earth-poster.webp" alt="" draggable={false} />
    <video ref={videoRef} className="start-earth-video" src="/startup/earth-loop.mp4" preload="none" muted loop playsInline tabIndex={-1} />
    <canvas ref={canvasRef} className="start-earth-canvas" data-ready="false" />
  </div>;
}
