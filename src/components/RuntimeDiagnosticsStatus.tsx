import { useEffect, useId, useRef, useState } from "react";
import { ChevronDown, CircleCheck, TriangleAlert } from "lucide-react";
import { invoke, isTauri } from "../lib/invoke";
import { documentLanguage, getI18nResource, readStoredLocale } from "../i18n";
import { exportRuntimeDiagnostics, loggingStatus } from "../lib/diagnosticInvoke";
import { isWebRuntime, webRuntimeAuthenticated } from "../lib/webRuntime";
import { runtimeLogSnapshot } from "../lib/runtimeLogger";
import { startVisiblePolling } from "../lib/visiblePolling";
import type { LoggingStatus } from "../lib/runtimeLogTypes";
import { Button } from "./ui/button";
import { Badge } from "./ui/badge";
import { Progress } from "./ui/progress";
import { Input } from "./ui/input";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "./ui/collapsible";
import { Field, FieldDescription, FieldLabel } from "./ui/field";

export function RuntimeDiagnosticsStatus({ reload }: { reload: boolean }) {
  const resources = getI18nResource(readStoredLocale());
  const labels = resources.runtimeDiagnostics;
  const sizeFormat = new Intl.NumberFormat(documentLanguage(readStoredLocale()), { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const mib = (bytes: number) => sizeFormat.format(bytes / 1024 / 1024);
  const [status, setStatus] = useState<LoggingStatus | null>(null);
  const [error, setError] = useState("");
  const [frontend, setFrontend] = useState(runtimeLogSnapshot);
  const [readError, setReadError] = useState("");
  const [loading, setLoading] = useState(isTauri());
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [token, setToken] = useState("");
  const refreshRef = useRef<(() => Promise<void>) | null>(null);
  const actionLock = useRef(false);
  const mounted = useRef(true);
  const tokenId = useId();

  async function run(action: () => Promise<unknown>, success = "", reloadAfter = true) {
    if (actionLock.current) return;
    actionLock.current = true;
    setBusy(true); setFeedback("");
    try {
      await action();
      if (isTauri() && reloadAfter) await refreshRef.current?.();
      if (mounted.current) { setError(""); if (success) setFeedback(success); }
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : String(reason));
    } finally { actionLock.current = false; if (mounted.current) setBusy(false); }
  }

  useEffect(() => {
    mounted.current = true;
    let active = true, pending: Promise<void> | null = null;
    const changed = () => setFrontend(runtimeLogSnapshot());
    const refresh = () => pending ?? (pending = (async () => {
      if (!isTauri()) return;
      try {
        const value = await loggingStatus();
        if (active) { setStatus(value); setReadError(""); }
      } catch (reason) {
        if (active) setReadError(reason instanceof Error ? reason.message : String(reason));
        throw reason;
      } finally { if (active) setLoading(false); }
    })().finally(() => { pending = null; }));
    refreshRef.current = refresh;
    window.addEventListener("panoon-logging-status", changed);
    const stop = startVisiblePolling({ intervalMs: 5000, task: refresh, onError: () => undefined });
    return () => { active = false; mounted.current = false; refreshRef.current = null; stop(); window.removeEventListener("panoon-logging-status", changed); };
  }, []);

  const loggingFailure = status?.failure || frontend.failure;
  const readFailure = readError || frontend.probeFailure || frontend.deliveryFailure;
  const failure = error || readFailure || loggingFailure;
  return <section className="runtime-diagnostics-status" aria-label={labels.status}>
    {isWebRuntime() && !webRuntimeAuthenticated() && !status ? <form onSubmit={(event) => { event.preventDefault(); void run(async () => {
      const response = await fetch("/api/diagnostics/session", { method: "POST", credentials: "same-origin", headers: { Authorization: "Bearer " + token } });
      if (!response.ok) throw new Error("HTTP " + response.status); setToken("");
    }, labels.connected); }}><Field><FieldLabel htmlFor={tokenId}>{labels.accessToken}</FieldLabel><Input id={tokenId} type="password" value={token} onChange={(event) => setToken(event.target.value)} autoComplete="off" />
      <FieldDescription>{labels.authenticationHint}</FieldDescription></Field><Button type="submit" disabled={busy || !token}>{labels.authenticate}</Button></form> : null}
    <div className="runtime-status-heading"><h3>{labels.status}</h3><Badge variant={loggingFailure || readFailure ? "destructive" : status ? "secondary" : "outline"}>{loggingFailure || readFailure ? <TriangleAlert aria-hidden="true" /> : status ? <CircleCheck aria-hidden="true" /> : null}{loggingFailure ? labels.failed : readFailure ? labels.readFailed : status ? labels.healthy : loading ? resources.common.loading : labels.browserOnly}</Badge></div>
    {status ? <>
      <dl className="runtime-status-summary">
        <div><dt>{labels.runId}</dt><dd><code>{status.runId}</code></dd></div>
        <div><dt>{labels.pending}</dt><dd>{status.pendingReports}</dd></div>
        <div><dt>{labels.totalUsage}</dt><dd>{mib(status.usageBytes)} MiB</dd></div>
      </dl>
      {status.storage ? <>
        <dl className="runtime-storage-summary">
          {[
            { label: labels.logUsage, bytes: status.storage.logBytes, budget: status.storage.logBudgetBytes },
            { label: labels.reportUsage, bytes: status.storage.reportBytes, budget: status.storage.reportBudgetBytes },
          ].map(({ label, bytes, budget }) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>
                {mib(bytes)} / {mib(budget)} MiB
                {budget > 0 && <Progress aria-label={label} value={Math.min(100, 100 * bytes / budget)} />}
              </dd>
            </div>
          ))}
        </dl>
        <Collapsible className="runtime-storage-details"><CollapsibleTrigger asChild><Button variant="ghost" size="sm" className="group">{labels.storageDetails}<ChevronDown data-icon="inline-end" className="group-data-[state=open]:rotate-180" /></Button></CollapsibleTrigger>
          <CollapsibleContent><dl>{Object.entries(status.storage.categories).map(([category, bytes]) => <div key={category}><dt>{labels.storageCategories[category as keyof typeof labels.storageCategories] ?? category}</dt><dd>{mib(bytes)} MiB</dd></div>)}</dl></CollapsibleContent>
        </Collapsible>
        {status.storage.overBudget ? <Alert><TriangleAlert aria-hidden="true" /><AlertTitle>{labels.capacityTitle}</AlertTitle><AlertDescription>{labels.capacityWarning}</AlertDescription></Alert> : null}
      </> : null}
    </> : loading ? <p className="runtime-status-message" role="status">{resources.common.loading}</p> : null}
    {failure ? <Alert variant="destructive"><TriangleAlert aria-hidden="true" /><AlertTitle>{error ? labels.operationFailed : loggingFailure ? labels.failed : labels.readFailed}</AlertTitle><AlertDescription><p>{failure}</p><p>{labels.retryHint}</p></AlertDescription></Alert> : null}
    {/* A live region that stays mounted (visually hidden while empty), so a cleanup failure is announced when it appears. */}
    <div role="status" className="empty:sr-only">{status?.maintenanceFailure ? <Alert role="none"><AlertDescription>{status.maintenanceFailure}</AlertDescription></Alert> : null}</div>
    <div className="runtime-diagnostics-actions">
      {isTauri() && !isWebRuntime() ? <Button disabled={busy} variant="ghost" onClick={() => { void run(() => invoke("open_diagnostics_folder"), labels.folderOpened); }}>{labels.folder}</Button> : null}
      <Button disabled={busy || loading} variant="ghost" onClick={() => { void run(async () => { await refreshRef.current?.(); }, labels.refreshed, false); }}>{labels.refresh}</Button>
      {reload ? <Button variant="ghost" onClick={() => location.reload()}>{labels.reload}</Button> : null}
      <Button disabled={busy} aria-busy={busy} onClick={() => { void run(async () => {
        const result = await exportRuntimeDiagnostics();
        if (mounted.current && result.path) setFeedback(labels.exportReady + " " + result.path);
      }); }}>{labels.export}</Button>
    </div>
    <p className="runtime-diagnostics-feedback" role="status" aria-live="polite">{feedback}</p>
  </section>;
}
