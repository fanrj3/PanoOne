import { invoke, isTauri } from "./invoke";
import { isWebRuntime } from "./webRuntime";
import { flushRuntimeLogs, runtimeLogSnapshot } from "./runtimeLogger";
import type { DiagnosticsReportList, LoggingStatus } from "./runtimeLogTypes";
import { runtimeBuildId } from "./buildInfo";
import { save } from "@tauri-apps/plugin-dialog";
import { v4 as randomUUID } from "uuid";
import { rememberLogSecrets, sanitizeLogValue } from "./runtimeLogRedaction";
import appPackage from "../../package.json";

export const loggingStatus = () => invoke<LoggingStatus>("get_logging_status");
export const diagnosticsReports = (offset = 0, limit = 25) => invoke<DiagnosticsReportList>("list_diagnostics_reports", { offset, limit });

export async function downloadDiagnosticsReport(reportId: string) {
  if (isWebRuntime()) {
    const response = await fetch(`/api/diagnostics/reports/${encodeURIComponent(reportId)}`, { credentials: "same-origin", cache: "no-store" });
    if (!response.ok) throw new Error(`诊断文件下载失败：HTTP ${response.status}`);
    downloadBlob(await response.blob(), `panoon-diagnostics-${reportId}.json`);
    return;
  }
  const destination = await save({ defaultPath: `panoon-diagnostics-${reportId}.json`, filters: [{ name: "JSON", extensions: ["json"] }] });
  if (destination) await invoke("save_diagnostics_report", { reportId, destination });
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url; link.download = filename; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function exportRuntimeDiagnostics(request: Record<string, unknown> = {}) {
  await flushRuntimeLogs();
  if (isTauri()) {
    const result = await invoke<{ path: string; reportId: string; completeForRequestedScope: boolean }>("export_diagnostics_bundle", {
      request: { service: null, jobs: [], recentErrors: [], files: { logs: [], manifests: [], checkpoints: [], runSummaries: [], failedLists: [] },
        hiddenServerUrls: [], uiContext: {}, scope: { scope: "run" }, ...request },
    });
    if (isWebRuntime()) {
      await downloadDiagnosticsReport(result.reportId);
      return { ...result, path: `panoon-diagnostics-${result.reportId}.json` };
    }
    return result;
  }
  const snapshot = runtimeLogSnapshot();
  const reportId = randomUUID();
  const now = new Date().toISOString();
  const bundle = { schemaVersion: 2, generatedAt: now, app: { name: "PanoOn", version: appPackage.version, buildId: runtimeBuildId },
    environment: { runtime: "browser" }, service: null, jobs: [], recentErrors: [], files: {},
    report: { reportId, revision: 1, createdAt: now, generatedAt: now, trigger: "manual", incidentId: null, durationMs: 0 },
    incident: null, runs: [], processes: [], effectiveConfig: {}, operations: [], events: snapshot.events,
    redaction: { applied: true, policyVersion: 1, rules: ["credentials", "url"], replacementCount: null, locationPolicy: "前端事件" },
    collection: { scope: "frontend", requestedRange: {}, includedRange: {}, sources: [{ status: "available", component: "frontend" }],
      omittedEventCount: null, omittedBytes: null, omissions: [{ reason: "unsupportedVersion", source: "host", message: "当前浏览器没有连接应用宿主" },
        { reason: "unacknowledgedFrontend", eventCount: snapshot.pendingEventCount }], completeForRequestedScope: false } };
  const filename = `panoon-diagnostics-${reportId}.json`;
  rememberLogSecrets(request.uiContext);
  const fields: string[] = [];
  const uiContext = sanitizeLogValue(request.uiContext ?? {}, fields, "uiContext");
  if (fields.length) bundle.collection.omissions.push({ reason: "sizeLimit", source: "frontend", message: fields.join(", ") });
  downloadBlob(new Blob([JSON.stringify({ bundle, uiContext })], { type: "application/json" }), filename);
  return { path: filename, reportId, completeForRequestedScope: false };
}
