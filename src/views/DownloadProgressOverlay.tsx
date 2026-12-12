import { LiveCount, LiveCountPair } from "./LiveCount";
import { invoke, isTauri } from "../lib/invoke";
import { LogicalSize, PhysicalPosition } from "@tauri-apps/api/dpi";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Maximize2, Minimize2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { getI18nResource, loadI18nResource, readStoredLocale, syncDocumentLanguage } from "../i18n";
import type { DesktopTaskProgress } from "../models/desktopTaskProgress";
import panoramaLogoUrl from "../assets/panorama-logo.png";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";

const browserPreview: DesktopTaskProgress = {
  kind: "download",
  state: "running",
  stage: "download",
  total: 1_000,
  completed: 421,
  percent: 42,
};

const initialProgress: DesktopTaskProgress = isTauri()
  ? { kind: "download", state: "queued", stage: "queued", total: 0, completed: 0, percent: 0 }
  : browserPreview;

const compactStorageKey = "panoon.progressOverlay.compact.v1";
const overlaySize = {
  expanded: new LogicalSize(304, 94),
  compact: new LogicalSize(146, 50),
};

function readStoredCompactMode() {
  try {
    return window.localStorage.getItem(compactStorageKey) === "true";
  } catch {
    return false;
  }
}

async function resizeProgressWindow(compact: boolean) {
  const appWindow = getCurrentWindow();
  const [position, currentSize, scaleFactor] = await Promise.all([
    appWindow.outerPosition(),
    appWindow.outerSize(),
    appWindow.scaleFactor(),
  ]);
  const nextSize = compact ? overlaySize.compact : overlaySize.expanded;
  const nextPhysicalSize = nextSize.toPhysical(scaleFactor);
  await appWindow.setSize(nextSize);
  await appWindow.setPosition(new PhysicalPosition(
    position.x + currentSize.width - nextPhysicalSize.width,
    position.y,
  ));
}

export function DownloadProgressOverlay() {
  const [progress, setProgress] = useState(initialProgress);
  const [compact, setCompact] = useState(readStoredCompactMode);
  const [labels, setLabels] = useState(() => getI18nResource("en").appShell);
  const lastMovedAtRef = useRef(0);

  useEffect(() => {
    document.documentElement.dataset.window = "progress";
    let disposed = false;
    let unlisten: (() => void) | undefined;
    if (isTauri()) {
      void listen<DesktopTaskProgress>("download-progress", (event) => {
        if (!disposed) setProgress(event.payload);
      }).then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      });
    }
    return () => {
      disposed = true;
      unlisten?.();
      delete document.documentElement.dataset.window;
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    const locale = readStoredLocale();
    void loadI18nResource(locale).then((resource) => {
      if (!disposed) {
        setLabels(resource.appShell);
        syncDocumentLanguage(locale);
      }
    }).catch(() => undefined);
    return () => { disposed = true; };
  }, []);

  useEffect(() => {
    if (!isTauri()) return;
    const appWindow = getCurrentWindow();
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void appWindow.onMoved(() => {
      lastMovedAtRef.current = performance.now();
    }).then((stop) => {
      if (disposed) stop();
      else unlisten = stop;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem(compactStorageKey, String(compact));
    } catch {
      // A blocked preference store must not affect progress reporting.
    }
    if (isTauri()) void resizeProgressWindow(compact).catch(() => undefined);
  }, [compact]);

  function showMainWindow() {
    if (!isTauri() || performance.now() - lastMovedAtRef.current < 300) return;
    void invoke("show_main_window").catch(() => undefined);
  }

  const percent = Math.max(0, Math.min(100, progress.percent));
  return (
    <main className="download-progress-window">
    <Card
      size="sm"
      className="download-progress-overlay"
      data-compact={compact}
      data-tauri-drag-region
      title={labels.openProgressWindow}
      onClick={showMainWindow}
    >
      <CardContent className="download-progress-content">
      <div className="download-progress-heading" data-tauri-drag-region>
        {/* The whole card also opens PanoOne on click; this button is the same action for keyboards and screen readers. */}
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="download-progress-open"
          aria-label={labels.openProgressWindow}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            showMainWindow();
          }}
        >
          <img src={panoramaLogoUrl} alt="" aria-hidden="true" />
        </Button>
        <span data-tauri-drag-region><LiveCount value={Math.round(percent)} suffix="%" /></span>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="download-progress-size"
          title={compact ? labels.expandProgressWindow : labels.compactProgressWindow}
          aria-label={compact ? labels.expandProgressWindow : labels.compactProgressWindow}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            setCompact((current) => !current);
          }}
        >
          {compact ? <Maximize2 size={14} /> : <Minimize2 size={14} />}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="download-progress-dismiss"
          title={labels.closeWindow}
          aria-label={labels.closeWindow}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            if (isTauri()) void invoke("dismiss_progress_overlay").catch(() => undefined);
          }}
        >
          <X size={14} />
        </Button>
      </div>
      <div className="download-progress-count" data-tauri-drag-region>
        <LiveCountPair completed={progress.completed} total={progress.total} />
      </div>
      <Progress
        className="download-progress-track"
        value={percent}
        aria-label={labels.progressLabel}
        aria-valuenow={percent}
        data-tauri-drag-region
      />
      </CardContent>
    </Card>
    </main>
  );
}
