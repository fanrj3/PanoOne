import { ChevronDown, X } from "lucide-react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getI18nResource, readStoredLocale } from "../i18n";
import { isTauri } from "../lib/invoke";
import { DesktopCloseDialog } from "./DesktopCloseDialog";
import { RuntimeDiagnosticsAccess } from "./RuntimeDiagnosticsAccess";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";

/**
 * Replaces a window whose interface failed. Both desktop windows are frameless, and the failure
 * removes their title bar, so this screen brings its own drag strip and close button, and the
 * close confirmation that the native close request waits for.
 */
export function RuntimeFailureScreen({ error }: { error: unknown }) {
  const language = readStoredLocale();
  const resource = getI18nResource(language);
  const labels = resource.runtimeDiagnostics;
  const message = error instanceof Error ? error.message : String(error);
  const windowLabel = typeof document !== "undefined" && document.documentElement.dataset.window === "start" ? "start" : "main";
  const customChrome = isTauri() && !/Mac/i.test(navigator.userAgent);
  return <section className="runtime-failure-screen" aria-labelledby="runtime-failure-title">
    {customChrome ? <div className="runtime-failure-titlebar" data-tauri-drag-region>
      <div className="desktop-window-controls">
        <Button type="button" variant="ghost" size="icon" className="desktop-window-close" title={resource.appShell.closeWindow} aria-label={resource.appShell.closeWindow}
          onClick={() => { void getCurrentWindow().close(); }}><X /></Button>
      </div>
    </div> : null}
    <div className="runtime-failure-body">
      <h1 id="runtime-failure-title">{labels.failureTitle}</h1>
      <p role="alert">{labels.failureHint}</p>
      <div className="control-row"><Button type="button" onClick={() => location.reload()}>{labels.reload}</Button></div>
      <Collapsible className="runtime-failure-details">
        <CollapsibleTrigger asChild>
          <Button type="button" variant="ghost" size="sm" className="details-trigger">{labels.failureDetails}<ChevronDown className="details-chevron" aria-hidden="true" /></Button>
        </CollapsibleTrigger>
        <CollapsibleContent>
          <pre className="runtime-failure-message" tabIndex={0} role="region" data-scroll-region aria-label={labels.failureDetails}>{message}</pre>
        </CollapsibleContent>
      </Collapsible>
    </div>
    <RuntimeDiagnosticsAccess />
    {isTauri() ? <DesktopCloseDialog language={language} windowLabel={windowLabel} /> : null}
  </section>;
}
