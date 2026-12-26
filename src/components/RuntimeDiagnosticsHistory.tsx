import { useEffect, useId, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, Copy, Download, TriangleAlert } from "lucide-react";
import { invoke, isTauri } from "../lib/invoke";
import { documentLanguage, getI18nResource, readStoredLocale } from "../i18n";
import { diagnosticsReports, downloadDiagnosticsReport, loggingStatus } from "../lib/diagnosticInvoke";
import { isWebRuntime } from "../lib/webRuntime";
import { copyOrShowText } from "../lib/manualCopy";
import { formatTemplate } from "../lib/uiFormatters";
import { startVisiblePolling } from "../lib/visiblePolling";
import type { DiagnosticsReportList, LoggingStatus } from "../lib/runtimeLogTypes";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { Badge } from "./ui/badge";
import { Field, FieldContent, FieldDescription, FieldError, FieldLabel } from "./ui/field";
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "./ui/item";
import { Alert, AlertDescription, AlertTitle } from "./ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "./ui/alert-dialog";

export function RuntimeDiagnosticsHistory() {
  const resources = getI18nResource(readStoredLocale());
  const labels = resources.runtimeDiagnostics;
  const localeTag = documentLanguage(readStoredLocale());
  const dateFormat = new Intl.DateTimeFormat(localeTag, { dateStyle: "medium", timeStyle: "short" });
  const sizeFormat = new Intl.NumberFormat(localeTag, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const formatDate = (value: string | number) => { const date = new Date(value); return Number.isNaN(date.getTime()) ? String(value) : dateFormat.format(date); };
  const id = useId();
  const [reports, setReports] = useState<DiagnosticsReportList>({ total: 0, reports: [] });
  const [selected, setSelected] = useState<string[]>([]);
  const [storage, setStorage] = useState<LoggingStatus["storage"]>();
  const [selectedRuns, setSelectedRuns] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [readError, setReadError] = useState("");
  const [offset, setOffset] = useState(0);
  const [details, setDetails] = useState<unknown>(null);
  const detailsRef = useRef<HTMLPreElement>(null);
  const detailsOpener = useRef<HTMLButtonElement | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(isTauri());
  const [feedback, setFeedback] = useState("");
  const refreshRef = useRef<(() => Promise<void>) | null>(null);
  const actionLock = useRef(false);
  const mounted = useRef(true);
  async function run(action: () => Promise<unknown>, reloadAfter = true) {
    if (actionLock.current) return;
    actionLock.current = true; setBusy(true); setFeedback("");
    try { await action(); if (reloadAfter) await refreshRef.current?.(); if (mounted.current) setError(""); }
    catch (reason) { if (mounted.current) setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { actionLock.current = false; if (mounted.current) setBusy(false); }
  }
  useEffect(() => {
    mounted.current = true;
    let active = true, pending: Promise<void> | null = null;
    const read = () => pending ?? (pending = (async () => {
      if (!isTauri()) { if (active) setLoading(false); return; }
      try {
        const [nextReports, status] = await Promise.all([diagnosticsReports(offset), loggingStatus()]);
        if (!active) return;
        setReports(nextReports); setStorage(status.storage); setReadError("");
        setSelected((current) => current.filter((reportId) => nextReports.reports.some((report) => report.reportId === reportId && report.hasReport !== false)));
        setSelectedRuns((current) => current.filter((runId) => status.storage?.history.some((run) => run.runId === runId && !run.protected)));
        if (!nextReports.reports.length && offset > 0) setOffset(Math.max(0, offset - 25));
      } catch (reason) { if (active) setReadError(reason instanceof Error ? reason.message : String(reason)); throw reason; }
      finally { if (active) setLoading(false); }
    })().finally(() => { pending = null; }));
    refreshRef.current = read; setLoading(true);
    const stop = startVisiblePolling({ intervalMs: 5000, task: read, onError: () => undefined });
    return () => { active = false; mounted.current = false; refreshRef.current = null; stop(); };
  }, [offset]);
  useEffect(() => { if (details) detailsRef.current?.focus(); }, [details]);
  function closeDetails() {
    const opener = detailsOpener.current;
    setDetails(null);
    if (opener?.isConnected && !opener.disabled) opener.focus();
  }
  return <div className="runtime-diagnostics-history"><ItemTitle role="heading" aria-level={4}>{labels.history} ({reports.total})</ItemTitle>
    {loading ? <p role="status">{labels.loadingHistory}</p> : null}
    {error || readError ? <Alert variant="destructive"><TriangleAlert aria-hidden="true" /><AlertTitle>{error ? labels.operationFailed : labels.historyReadFailed}</AlertTitle><AlertDescription><p>{error || readError}</p><Button type="button" disabled={busy} variant="outline" onClick={() => { void run(async () => { await refreshRef.current?.(); }, false); }}>{labels.historyRetry}</Button></AlertDescription></Alert> : null}
    {reports.reports.length ? <ul className="runtime-diagnostics-list">{reports.reports.map((report) => <Item asChild key={report.reportId}>
      <li>
      <ItemContent>
        <Field orientation="horizontal">
          <Checkbox id={`${id}-report-${report.reportId}`} disabled={report.hasReport === false || busy} checked={selected.includes(report.reportId)} onCheckedChange={(checked) => setSelected((current) => checked ? [...current, report.reportId] : current.filter((id) => id !== report.reportId))} />
          <FieldLabel htmlFor={`${id}-report-${report.reportId}`}><time>{formatDate(report.generatedAt)}</time> · {report.revision}</FieldLabel>
        </Field>
        {report.incidentId ? <ItemDescription className="runtime-report-id"><code>{report.incidentId}</code></ItemDescription> : null}
        <div className="runtime-report-badges">
          <Badge variant={report.completeForRequestedScope ? "default" : "secondary"}>{report.completeForRequestedScope ? labels.complete : labels.incomplete}</Badge>
          {report.hasReport === false ? <Badge variant="outline">{labels.pending}</Badge> : null}
        </div>
        {report.exportError ? <FieldError>{report.exportError}</FieldError> : null}
      </ItemContent>
      <ItemActions className="runtime-report-actions">
      <Button variant="secondary" size="sm" disabled={report.hasReport === false || busy} onClick={(event) => { const opener = event.currentTarget; void run(async () => {
        const result = await invoke<{ details: unknown }>("get_diagnostics_report", { reportId: report.reportId });
        if (mounted.current) { detailsOpener.current = opener; setDetails(result.details); }
      }); }}>{labels.open}</Button>
      <Button variant="ghost" size="icon-sm" title={labels.export} aria-label={labels.export} disabled={report.hasReport === false || busy} onClick={() => { void run(() => downloadDiagnosticsReport(report.reportId)); }}><Download aria-hidden="true" /></Button>
      {!isWebRuntime() ? <Button variant="ghost" size="icon-sm" title={labels.copyPath} aria-label={labels.copyPath} disabled={report.hasReport === false || busy} onClick={() => { void run(async () => {
        const result = await invoke<{ path: string }>("get_diagnostics_report", { reportId: report.reportId });
        if (await copyOrShowText(result.path, labels.copyPath) && mounted.current) setFeedback(labels.copied);
      }); }}><Copy aria-hidden="true" /></Button> : null}
      </ItemActions>
    </li></Item>)}</ul> : !loading && !error && !readError ? <p className="runtime-diagnostics-hint">{labels.empty}</p> : null}
    {storage ? <section aria-label={labels.logHistory} className="runtime-log-history"><ItemTitle role="heading" aria-level={4}>{labels.logHistory} ({storage.totalHistory})</ItemTitle>
      <ItemDescription>{labels.logHistoryHint}</ItemDescription>
      <ul className="runtime-diagnostics-list">{storage.history.map((run) => <Item asChild key={run.runId}><li>
        <ItemContent>
          <Field orientation="horizontal">
            <Checkbox id={`${id}-run-${run.runId}`} disabled={run.protected || busy} checked={selectedRuns.includes(run.runId)} onCheckedChange={(checked) => setSelectedRuns((current) => checked ? [...current, run.runId] : current.filter((id) => id !== run.runId))} />
            <FieldContent>
              <FieldLabel htmlFor={`${id}-run-${run.runId}`}><time>{formatDate(run.startedAt)}</time></FieldLabel>
              <FieldDescription><code className="runtime-report-id">{run.runId}</code> · {sizeFormat.format(run.bytes / 1024 / 1024)} MiB</FieldDescription>
            </FieldContent>
          </Field>
        </ItemContent>
        {run.protected ? <Badge variant="secondary">{labels.logProtected}</Badge> : null}
      </li></Item>)}</ul>
      {!storage.history.length ? <p className="runtime-diagnostics-hint">{labels.historyEmptyLogs}</p> : null}
      {selectedRuns.length ? <Button variant="outline" disabled={busy} onClick={() => setConfirmDelete(true)}>{labels.clearLogs} ({selectedRuns.length})</Button> : null}
    </section> : null}
    <div className="runtime-diagnostics-actions">
      {offset > 0 ? <Button disabled={busy || loading} variant="outline" onClick={() => setOffset(Math.max(0, offset - 25))}><ArrowLeft aria-hidden="true" />{labels.previousPage}</Button> : null}
      {offset + 25 < reports.total ? <Button disabled={busy || loading} variant="outline" onClick={() => setOffset(offset + 25)}>{labels.nextPage}<ArrowRight aria-hidden="true" /></Button> : null}
      {selected.length ? <Button variant="outline" onClick={() => setConfirmDelete(true)}>{labels.clear} ({selected.length})</Button> : null}
    </div>
    <p role="status" className="runtime-diagnostics-feedback">{feedback}</p>
    {details ? <Item role="region" aria-label={labels.reportDetails} className="runtime-report-details" variant="muted">
      <ItemContent><ItemTitle role="heading" aria-level={4}>{labels.reportDetails}</ItemTitle><pre ref={detailsRef} tabIndex={0} role="region" data-scroll-region aria-label={labels.reportDetails}>{JSON.stringify(details, null, 2)}</pre></ItemContent>
      <ItemActions><Button variant="outline" onClick={closeDetails}>{resources.common.close}</Button></ItemActions>
    </Item> : null}
    <AlertDialog open={confirmDelete} onOpenChange={(open) => { if (!busy) setConfirmDelete(open); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{labels.confirmCleanup}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div className="runtime-cleanup-ids max-h-40 w-full min-w-0 overflow-y-auto overscroll-contain [overflow-wrap:anywhere]" tabIndex={0} role="region" data-scroll-region aria-label={labels.cleanupSelection}>
              <p>{formatTemplate(labels.cleanupHelp, { reports: selected.length, logs: selectedRuns.length })}</p>
              <ul>{selected.map((id) => <li key={id}><code>{id}</code></li>)}</ul>
              <ul>{selectedRuns.map((id) => <li key={id}><code>{id}</code></li>)}</ul>
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{resources.common.cancel}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={busy}
            onClick={(event) => {
              event.preventDefault();
              void run(async () => {
                await invoke("clear_diagnostics_history", { reportIds: selected, runIds: selectedRuns });
                if (mounted.current) {
                  setSelected([]); setSelectedRuns([]); setConfirmDelete(false);
                }
              });
            }}
          >
            {labels.cleanupConfirm}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </div>;
}
