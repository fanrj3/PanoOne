import type { RuntimeError } from "./runtimeLogTypes";
import { v4 as randomUUID } from "uuid";

const secretKey = /authorization|cookie|token|api.?key|google.?key|password|secret|pairing.?code|license.?key|signature|credential/i;
const secrets = new Set<string>();
const normalizedErrors = new WeakMap<object, RuntimeError>();
const serviceAliases = new Map<string, string>();
const servicePrefix = randomUUID();
const identifierFields = new Set(["eventId", "hostId", "runId", "processInstanceId", "parentProcessInstanceId", "producerId", "errorId", "incidentId", "reportId", "originRunId", "traceId", "operationId", "parentOperationId", "requestId"]);
function privateService(origin: string) {
  if (origin.startsWith("address:") && /^service-[0-9a-f-]{36}-[1-9][0-9]*$/.test(origin.slice(8))) return origin.slice(8);
  if (origin.length > 1024) throw new Error("日志服务地址超过长度限制");
  let alias = serviceAliases.get(origin);
  if (!alias) {
    if (serviceAliases.size >= 1024) throw new Error("日志服务标识达到容量限制");
    alias = `service-${servicePrefix}-${serviceAliases.size + 1}`; serviceAliases.set(origin, alias);
  }
  return alias;
}
export function rememberLogSecrets(value: unknown, seen = new WeakSet<object>(), depth = 0) {
  if (!value || typeof value !== "object" || seen.has(value) || depth > 16) return;
  seen.add(value);
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (!("value" in descriptor)) continue;
    const item = descriptor.value;
    if (secretKey.test(key) && typeof item === "string" && item.length >= 4) secrets.add(item);
    else rememberLogSecrets(item, seen, depth + 1);
  }
}

export function redactLogText(value: string) {
  let text = value;
  for (const secret of secrets) text = text.split(secret).join("[REDACTED]");
  return text.replace(/Bearer\s+[^\s"'<>]+|OAuth\s+[^\s"'<>]+|AIza[\w-]{20,}/gi, "[REDACTED]")
    .replace(/((?:access[_-]?token|api[_-]?key|pairing[_-]?code|license[_-]?key|password|secret)\s*[=:]\s*)[^\s,;"'}]+/gi, "$1[REDACTED]")
    .replace(/https?:\/\/[^\s"'<>]+/gi, (value) => {
      let url: URL;
      try { url = new URL(value); } catch { return "<URL>"; }
      if (/^\/assets\/[A-Za-z0-9._-]+\.js(?::\d+(?::\d+)?)?\)?$/.test(url.pathname)) return `<APP>${url.pathname}`;
      return /(^|\.)(google\.com|googleapis\.com|mapillary\.com)$/.test(url.hostname) ? `${url.protocol}//${url.hostname}/<ENDPOINT>` : privateService(url.origin);
    })
    .replace(/(\b(?:hostname|host|address)[ \t]*[=:][ \t]*["']?)([^,\s;"')]+)/gi,
      (_, prefix: string, address: string) => prefix + privateService(`address:${address}`))
    .replace(/(\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH)[ \t]+)([^\s,;"')]+)/g,
      (_, prefix: string, address: string) => prefix + privateService(`address:${address}`))
    .replace(/[A-Za-z]:[\\/]Users[\\/][^\\/\s]+/g, "<USER_HOME>");
}

export function sanitizeLogValue(value: unknown, fields: string[], path = "", depth = 0, seen = new WeakSet<object>()): unknown {
  if (depth >= 32) { fields.push(path); return "<DEPTH_LIMIT>"; }
  if (typeof value === "string") {
    if (identifierFields.has(path.slice(path.lastIndexOf(".") + 1)) && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
      if (secrets.has(value)) throw new Error("诊断标识包含认证凭据");
      return value;
    }
    const result = redactLogText(value);
    const limit = path.endsWith(".stack") ? 65536 : 4096;
    if (result.length > limit) { fields.push(path); return result.slice(0, limit); }
    return result;
  }
  if (typeof value === "bigint") { fields.push(`${path}:bigInt`); return String(value); }
  if (value === undefined) return null;
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) { fields.push(`${path}:circular`); return "<CIRCULAR>"; }
  seen.add(value);
  const result: Record<string, unknown> | unknown[] = Array.isArray(value) ? [] : {};
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value)).slice(0, 128)) {
    if (Array.isArray(value) && key === "length") continue;
    (result as Record<string, unknown>)[key] = secretKey.test(key) ? "[REDACTED]" : "value" in descriptor
      ? ["hostname", "host", "address"].includes(key.toLowerCase()) && typeof descriptor.value === "string" && descriptor.value
        ? privateService(`address:${descriptor.value}`) : sanitizeLogValue(descriptor.value, fields, `${path}.${key}`, depth + 1, seen) : "<ACCESSOR>";
  }
  seen.delete(value);
  return result;
}

export function normalizeRuntimeError(reason: unknown, code: string, origin: string): RuntimeError {
  if (typeof reason === "string" && reason.length <= 256 * 1024) {
    try {
      const envelope: unknown = JSON.parse(reason);
      if (envelope && typeof envelope === "object" && "panoonDiagnostics" in envelope) reason = envelope;
    } catch { /* 普通错误文本继续使用统一标准化处理。 */ }
  }
  const details: Record<string, unknown> = {};
  const read = (value: unknown, key: string): unknown => {
    if (!value || typeof value !== "object") return undefined;
    try { return Reflect.get(value, key); }
    catch { details.fieldAccessErrors = [...(details.fieldAccessErrors as string[] ?? []), key]; return undefined; }
  };
  const cached = reason && typeof reason === "object" ? normalizedErrors.get(reason) : undefined;
  const identifiersFrom = (value: unknown): Partial<RuntimeError> => Object.fromEntries(["errorId", "incidentId", "name", "code", "message", "stack", "causes", "origin", "retryable", "details"].map((key) => [key, read(value, key)]));
  if (cached) {
    const supplied = identifiersFrom(read(reason, "panoonDiagnostics"));
    return { ...cached, errorId: supplied.errorId === cached.errorId ? supplied.errorId : cached.errorId,
      incidentId: typeof supplied.incidentId === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(supplied.incidentId) ? supplied.incidentId : cached.incidentId };
  }
  let identifiers = identifiersFrom(read(reason, "panoonDiagnostics") ?? reason);
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (uuid.test(identifiers.errorId ?? "") && uuid.test(identifiers.incidentId ?? "")
    && typeof identifiers.message === "string" && typeof identifiers.code === "string"
    && Array.isArray(identifiers.causes) && identifiers.details && typeof identifiers.details === "object") {
    return identifiers as RuntimeError;
  }
  const causes: Array<Record<string, unknown>> = [];
  const visited = new WeakSet<object>();
  const pending: Array<{ value: unknown; depth: number }> = [{ value: reason, depth: 0 }];
  while (pending.length && causes.length < 128) {
    const { value, depth } = pending.shift()!;
    if (!value || typeof value !== "object") { if (depth) causes.push({ name: typeof value, message: String(value), code: null, stack: null }); continue; }
    if (visited.has(value)) { details.circularCause = true; continue; }
    visited.add(value);
    if (!identifiers.errorId) {
      const nested = read(value, "panoonDiagnostics") ?? normalizedErrors.get(value);
      if (nested && typeof nested === "object") identifiers = identifiersFrom(nested);
    }
    if (depth) causes.push({ name: read(value, "name") ?? "Error", message: read(value, "message") ?? "异常原因对象", code: read(value, "code") ?? null, stack: read(value, "stack") ?? null });
    if (depth >= 32) { details.causeDepthLimit = true; continue; }
    const cause = read(value, "cause");
    const errors = read(value, "errors");
    if (cause !== undefined) pending.push({ value: cause, depth: depth + 1 });
    if (Array.isArray(errors)) for (const child of errors) pending.push({ value: child, depth: depth + 1 });
  }
  if (pending.length) details.causeCountLimit = true;
  const stack = read(reason, "stack");
  const name = read(reason, "name");
  const message = read(reason, "message");
  if (!stack) details.stackUnavailableReason = "拒绝值没有提供 stack";
  const result: RuntimeError = { errorId: uuid.test(identifiers.errorId ?? "") ? identifiers.errorId! : randomUUID(), incidentId: uuid.test(identifiers.incidentId ?? "") ? identifiers.incidentId! : randomUUID(),
    name: typeof name === "string" ? name.slice(0, 256) : reason instanceof Error ? "Error" : typeof reason,
    code: typeof identifiers.code === "string" && /^[A-Z][A-Z0-9_]{0,127}$/.test(identifiers.code) ? identifiers.code : code, message: typeof message === "string" ? message : typeof reason === "object" ? "异常拒绝值" : String(reason),
    stack: typeof stack === "string" ? stack : null, causes, origin, retryable: false, details };
  if (reason && typeof reason === "object") normalizedErrors.set(reason, result);
  return result;
}
