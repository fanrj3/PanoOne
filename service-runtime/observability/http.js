import { timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { readJson } from "../http/io.js";
import { collectRemoteDiagnostics } from "./remote.js";
import { validateReportScope } from "./scope.js";

function authenticated(request, credential) {
  if (typeof credential !== "string" || credential.trim().length < 6) return false;
  const supplied = request.headers.authorization;
  if (typeof supplied !== "string" || !supplied.startsWith("Bearer ")) return false;
  const actual = Buffer.from(supplied.slice(7));
  const expected = Buffer.from(credential);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export async function handleDiagnosticsRequest(request, response, logger, pairingCode) {
  const url = new URL(request.url, "http://localhost");
  if (!url.pathname.startsWith("/v1/diagnostics")) return false;
  const origin = request.headers.origin;
  const allowedOrigins = (process.env.PANOON_DIAGNOSTICS_ORIGINS ?? "").split(",").filter(Boolean);
  const send = (status, value) => {
    response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store",
      ...(origin && allowedOrigins.includes(origin) ? { "access-control-allow-origin": origin, "vary": "Origin" } : {}) });
    response.end(JSON.stringify(value));
    return true;
  };
  if (origin && !allowedOrigins.includes(origin)) return send(403, { error: "diagnostics_origin_forbidden" });
  if (request.method === "OPTIONS") {
    if (!origin || !allowedOrigins.includes(origin)) return send(403, { error: "diagnostics_origin_forbidden" });
    response.writeHead(204, { "access-control-allow-origin": origin, "access-control-allow-methods": "GET, POST",
      "access-control-allow-headers": "Authorization, Content-Type, X-PanoOn-Trace-Id, X-PanoOn-Operation-Id, X-PanoOn-Origin-Run-Id, X-PanoOn-Request-Id",
      "cache-control": "no-store", "vary": "Origin" }); response.end(); return true;
  }
  if (!authenticated(request, pairingCode)) return send(401, { error: "diagnostics_authentication_required" });
  if (request.method === "GET" && url.pathname === "/v1/diagnostics/status") {
    const { directory, ...status } = await logger.getLoggingStatus();
    return send(200, status);
  }
  if (request.method === "GET" && url.pathname === "/v1/diagnostics/reports") {
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const limit = Number(url.searchParams.get("limit") ?? 25);
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) return send(400, { error: "invalid_pagination" });
    const list = await logger.listDiagnosticsReports(offset, limit);
    return send(200, { ...list, reports: list.reports.map(({ legacyRoot, ...record }) => record) });
  }
  if (request.method === "POST" && url.pathname === "/v1/diagnostics/export") {
    const body = await readJson(request);
    if (Object.keys(body).some((key) => !["scope", "runId", "incidentId", "operationId", "from", "to"].includes(key))) return send(400, { error: "invalid_diagnostics_scope" });
    try { validateReportScope(body); }
    catch (error) { if (error.code !== "DIAGNOSTICS_SCOPE_INVALID") throw error; return send(400, { error: "invalid_diagnostics_scope" }); }
    const remoteSources = await collectRemoteDiagnostics(body);
    const { path, ...report } = await logger.createDiagnosticsReport(body, {}, remoteSources);
    return send(201, report);
  }
  const match = /^\/v1\/diagnostics\/reports\/([0-9a-f-]+)$/.exec(url.pathname);
  if (request.method === "GET" && match) {
    const path = await logger.getReportPath(match[1]);
    response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store",
      "content-disposition": `attachment; filename="panoon-diagnostics-${match[1]}.json"`,
      ...(origin ? { "access-control-allow-origin": origin, "vary": "Origin" } : {}) });
    await pipeline(createReadStream(path), response);
    return true;
  }
  return send(404, { error: "diagnostics_not_found" });
}
