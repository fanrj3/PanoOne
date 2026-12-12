import { timingSafeEqual } from "node:crypto";
import { isLoopbackRequest, readJson, sendJson } from "../http/io.js";
import { handleDesktopFlowRequest } from "./desktop.js";

const ACTIONS = { catalog: "operations", inspect: "session_inspect", validate: "session_validate",
  preview: "session_preview", process: "session_process", import: "session_import", export: "session_export",
  "extension-install": "extension_install", "extension-list": "extension_list", "extension-validate": "extension_validate",
  "mapillary-scan": "mapillary_scan", "flow-import": "flow_import", "flow-export": "flow_export",
  "workflow-validate": "workflow_validate" };

export async function handleMetadataRequest(request, response, url, manager, pairingCode, desktopRegistry, submitMapillaryScan) {
  if (!url.pathname.startsWith("/v1/metadata/")) return false;
  if (!isLoopbackRequest(request)) {
    sendJson(response, 403, { error: "metadata_requires_loopback" });
    return true;
  }
  const supplied = Buffer.from(String(request.headers["x-panoon-pairing-code"] ?? "").trim());
  if (!supplied.length) {
    sendJson(response, 401, { error: "pairing_code_required" });
    return true;
  }
  const expected = Buffer.from(pairingCode);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    sendJson(response, 403, { error: "invalid_pairing_code" });
    return true;
  }
  if (url.pathname.startsWith("/v1/metadata/desktop/")) {
    await handleDesktopFlowRequest(request, response, url, desktopRegistry);
    return true;
  }
  if (url.pathname === "/v1/metadata/jobs" && request.method === "GET") {
    sendJson(response, 200, { jobs: manager.list() });
    return true;
  }
  const job = url.pathname.match(/^\/v1\/metadata\/jobs\/([^/]+)(?:\/(cancel))?$/);
  if (job) {
    try {
      if (!job[2] && request.method === "GET") sendJson(response, 200, manager.inspect(job[1]));
      else if (job[2] && request.method === "POST") sendJson(response, 200, await manager.cancel(job[1]));
      else sendJson(response, 405, { error: "method_not_allowed" });
    } catch (error) {
      const status = Number(error?.status) || 404;
      sendJson(response, status, { error: status === 404 ? "metadata_job_not_found" : "metadata_job_failed",
        message: String(error?.message || error) });
    }
    return true;
  }
  const name = url.pathname.slice("/v1/metadata/".length);
  const action = ACTIONS[name];
  if (!action) { sendJson(response, 404, { error: "metadata_route_not_found" }); return true; }
  if (request.method !== "POST") { sendJson(response, 405, { error: "method_not_allowed" }); return true; }
  const body = await readJson(request);
  if (name === "mapillary-scan" && submitMapillaryScan) {
    try {
      sendJson(response, 202, await submitMapillaryScan(body));
    } catch (error) {
      if (!error.status) throw error;
      sendJson(response, error.status, { error: error.code ?? "metadata_job_failed", message: error.message });
    }
    return true;
  }
  const task = manager.submit(action, body);
  if (name === "process" || name === "mapillary-scan") { sendJson(response, 202, task); return true; }
  const disconnect = () => {
    if (!response.writableEnded) void manager.cancel(task.jobId).catch(error => response.destroy(error));
  };
  response.once("close", disconnect);
  try { sendJson(response, 200, await manager.result(task.jobId)); }
  finally { response.removeListener("close", disconnect); }
  return true;
}
