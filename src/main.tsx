import React from "react";
import ReactDOM, { type Root } from "react-dom/client";
import { AppThemeProvider } from "./components/AppThemeProvider";
import { fallbackLocale, loadI18nResource, readStoredLocaleSnapshot, syncDocumentLanguage } from "./i18n";
import { checkForUpdates } from "./controllers/updateController";
import { resolveDefaultWorkspaceRoot } from "./controllers/workspaceController";
import { ensureWebRuntimeSession, installWebRuntimeBridge, isWebRuntime } from "./lib/webRuntime";
import { TooltipProvider } from "@/components/ui/tooltip";
import "./styles.css";
import { flushRuntimeLogs, installRuntimeLogger, reportRuntimeError } from "./lib/runtimeLogger";
import { RuntimeErrorBoundary } from "./components/RuntimeErrorBoundary";
import { RuntimeDiagnosticsAccess } from "./components/RuntimeDiagnosticsAccess";
import { RuntimeFailureScreen } from "./components/RuntimeFailureScreen";
import { WebRuntimeDialogHost } from "./components/WebRuntimeDialogHost";
import { readUserSettingsFile } from "./lib/userSettings";

let root: Root | null = null;

function renderRoot(children: React.ReactNode) {
  if (!root) root = ReactDOM.createRoot(document.getElementById("root") as HTMLElement);
  root.render(children);
}

async function bootstrap() {
  installWebRuntimeBridge();
  installRuntimeLogger();
  const windowKind = new URLSearchParams(window.location.search).get("window");
  const userSettingsFile = windowKind ? null : await readUserSettingsFile();
  const sessionLocale = readStoredLocaleSnapshot().locale;
  const sessionLabels = await loadI18nResource(sessionLocale);
  syncDocumentLanguage(sessionLocale);
  if (isWebRuntime()) {
    renderRoot(<React.StrictMode><WebRuntimeDialogHost /></React.StrictMode>);
  }
  await ensureWebRuntimeSession(sessionLabels.runtimeDiagnostics);
  await flushRuntimeLogs();
  // 启动窗口的项目列表使用独立滚动区域，在挂载前设置窗口样式。
  if (windowKind === "start") {
    document.documentElement.dataset.window = "start";
  }
  if (new URLSearchParams(window.location.search).get("window") === "progress") {
    const { DownloadProgressOverlay } = await import("./views/DownloadProgressOverlay");
    renderRoot(
      <React.StrictMode>
        <>
          <AppThemeProvider>
            <RuntimeErrorBoundary>
              <DownloadProgressOverlay />
            </RuntimeErrorBoundary>
          </AppThemeProvider>
          <WebRuntimeDialogHost />
        </>
      </React.StrictMode>,
    );
    return;
  }
  if (new URLSearchParams(window.location.search).get("window") === "start") {
    const { StartWindow } = await import("./StartWindow");
    const snapshot = readStoredLocaleSnapshot();
    let startLanguage = snapshot.locale;
    try {
      await loadI18nResource(startLanguage);
    } catch {
      startLanguage = fallbackLocale;
    }
    syncDocumentLanguage(startLanguage);
    renderRoot(
      <React.StrictMode>
        <>
          <AppThemeProvider>
            <RuntimeErrorBoundary>
              <StartWindow initialLanguage={startLanguage} />
              <RuntimeDiagnosticsAccess />
            </RuntimeErrorBoundary>
          </AppThemeProvider>
          <WebRuntimeDialogHost />
        </>
      </React.StrictMode>,
    );
    return;
  }
  const storedLocaleSnapshot = readStoredLocaleSnapshot();
  const storedLocale = storedLocaleSnapshot.locale;
  let initialLanguage = storedLocale;
  try {
    await loadI18nResource(storedLocale);
  } catch {
    initialLanguage = fallbackLocale;
  }
  syncDocumentLanguage(initialLanguage);
  const [{ default: App }, defaultWorkspaceRoot] = await Promise.all([
    import("./App"),
    resolveDefaultWorkspaceRoot(),
  ]);

  renderRoot(
    <React.StrictMode>
      <>
        <AppThemeProvider>
          <RuntimeErrorBoundary>
            <TooltipProvider delayDuration={250}>
              <App
                initialLanguage={initialLanguage}
                initialLanguageStorageValue={storedLocaleSnapshot.serializedValue}
                defaultWorkspaceRoot={defaultWorkspaceRoot}
                userSettingsFile={userSettingsFile}
              />
            </TooltipProvider>
            <RuntimeDiagnosticsAccess />
          </RuntimeErrorBoundary>
        </AppThemeProvider>
        <WebRuntimeDialogHost />
      </>
    </React.StrictMode>,
  );
  void checkForUpdates("startup");
}

void bootstrap().catch((error: unknown) => {
  renderRoot(<><AppThemeProvider><RuntimeFailureScreen error={error} /></AppThemeProvider><WebRuntimeDialogHost /></>);
  reportRuntimeError(error, "FRONTEND_BOOTSTRAP_FAILED", "bootstrap");
});
