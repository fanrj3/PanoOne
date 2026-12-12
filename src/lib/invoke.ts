import { invoke as tauriInvoke, type InvokeArgs, type InvokeOptions } from "@tauri-apps/api/core";
import { v4 as randomUUID } from "uuid";
import { rememberLogSecrets } from "./runtimeLogRedaction";

export { convertFileSrc, isTauri } from "@tauri-apps/api/core";

const internalCommands = new Set(["agent_request", "agent_import_attachment", "append_frontend_log_events", "get_logging_status", "list_diagnostics_reports", "get_diagnostics_report", "save_diagnostics_report", "export_diagnostics_bundle", "open_diagnostics_folder", "clear_diagnostics_history", "update_logging_settings"]);
const pollingCommands = new Set(["get_job_snapshot", "metadata_progress", "get_node_runtime_status", "get_distributed_workers", "get_distributed_jobs", "get_distributed_job", "get_area_metadata_job", "list_area_metadata_jobs", "runtime_maintenance_status"]);

export async function invoke<T>(command: string, args?: InvokeArgs, options?: InvokeOptions): Promise<T> {
  if (["desktop_flow_connect", "desktop_flow_reply", "desktop_flow_disconnect"].includes(command)) return tauriInvoke<T>(command, args, options);
  rememberLogSecrets(args);
  if (internalCommands.has(command) || ["get_app_close_state", "confirm_app_close", "cancel_app_close"].includes(command) || command.startsWith("plugin:")) return tauriInvoke<T>(command, args, options);
  const { recordRuntimeEvent, reportRuntimeError, runtimeLoggingFailure } = await import("./runtimeLogger");
  const failure = runtimeLoggingFailure();
  if (failure) {
    if (/^(?:get_|list_|cancel_|stop_)/.test(command)) return tauriInvoke<T>(command, args, options);
    throw new Error(`运行日志无法保存：${failure}`);
  }
  const payload = args && !Array.isArray(args) && !(args instanceof ArrayBuffer) && !(args instanceof Uint8Array) ? args : null;
  const polling = pollingCommands.has(command) || (command === "kernel_request" && payload?.method === "GET"
    && (payload.path === "/v2/nodes/pairing" || payload.path === "/v2/nodes/executors"));
  const request = payload?.request && typeof payload.request === "object" && !Array.isArray(payload.request) ? payload.request as Record<string, unknown> : null;
  const context = { traceId: randomUUID(), operationId: typeof request?.operationId === "string" ? request.operationId : randomUUID() };
  if (!polling) recordRuntimeEvent("info", "operation.started", "操作开始", { action: command }, context);
  try {
    let parameters: InvokeArgs | undefined = args;
    if (payload || args === undefined) {
      parameters = { ...payload, diagnosticsContext: context };
      if (request) parameters = { ...parameters, request: { ...request, diagnosticsContext: context } };
      const config = payload?.config;
      if (config && typeof config === "object" && !Array.isArray(config)) parameters = { ...parameters, config: { ...config, diagnosticsContext: context } };
    }
    const result = await tauriInvoke<T>(command, parameters, options);
    if (!polling) recordRuntimeEvent("info", "operation.finished", "操作完成", { action: command, outcome: "completed" }, context);
    return result;
  } catch (reason) {
    const error = reportRuntimeError(reason, "IPC_OPERATION_FAILED", command, context);
    throw Object.assign(new Error(error.message), { cause: reason, panoonDiagnostics: error });
  }
}
