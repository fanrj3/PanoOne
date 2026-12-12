import { homedir } from "node:os";
import { randomUUID } from "node:crypto";

export const POLICY_VERSION = 1;
export const isSensitiveKey = (key) => /authorization|cookie|token|api.?key|google.?key|password|secret|pairing.?code|license.?key|signature|credential/i.test(key);

const secrets = new Set();
const normalizedErrors = new WeakMap();
const serviceAliases = new Map();
const servicePrefix = randomUUID();
const identifierFields = new Set(["eventId", "hostId", "runId", "processInstanceId", "parentProcessInstanceId", "producerId", "errorId", "incidentId", "reportId", "originRunId", "traceId", "operationId", "parentOperationId", "requestId"]);
function privateService(origin) {
  if (origin.startsWith("address:") && /^service-[0-9a-f-]{36}-[1-9][0-9]*$/.test(origin.slice(8))) return origin.slice(8);
  if (origin.length > 1024) throw new Error("日志服务地址超过长度限制");
  let alias = serviceAliases.get(origin);
  if (!alias) {
    if (serviceAliases.size >= 1024) throw new Error("日志服务标识达到容量限制");
    alias = `service-${servicePrefix}-${serviceAliases.size + 1}`; serviceAliases.set(origin, alias);
  }
  return alias;
}
let nextEnvironmentRefresh = 0;
export function registerSecret(value) { if (typeof value === "string" && value.length >= 4) secrets.add(value); }

export function redactText(input) {
  let text = String(input);
  if (performance.now() >= nextEnvironmentRefresh) {
    for (const [key, value] of Object.entries(process.env)) if (isSensitiveKey(key) && value.length >= 6) secrets.add(value);
    nextEnvironmentRefresh = performance.now() + 1000;
  }
  for (const secret of secrets) text = text.split(secret).join("[REDACTED]");
  for (const [path, hint] of [[process.env.PANOON_DIAGNOSTICS_DIR, "<DIAGNOSTICS>"], [homedir(), "<USER_HOME>"], [process.cwd(), "<WORKSPACE>"]]) {
    if (path && path.length > 3) text = text.split(path).join(hint).split(path.replaceAll("\\", "/")).join(hint);
  }
  return text.replace(/Bearer\s+[^\s"'<>]+|OAuth\s+[^\s"'<>]+|AIza[\w-]{20,}/gi, "[REDACTED]")
    .replace(/((?:access[_-]?token|api[_-]?key|pairing[_-]?code|license[_-]?key|password|authorization|cookie|secret)\s*[=:]\s*)[^\s,;"'}]+/gi, "$1[REDACTED]")
    .replace(/https?:\/\/[^\s"'<>]+/gi, (address) => {
      let url;
      try { url = new URL(address); } catch { return "<URL>"; }
      if (/^\/assets\/[A-Za-z0-9._-]+\.js(?::\d+(?::\d+)?)?\)?$/.test(url.pathname)) return `<APP>${url.pathname}`;
      return /(^|\.)(google\.com|googleapis\.com|mapillary\.com)$/.test(url.hostname)
        ? `${url.protocol}//${url.hostname}/<ENDPOINT>` : privateService(url.origin);
    })
    .replace(/(\b(?:hostname|host|address)[ \t]*[=:][ \t]*["']?)([^,\s;"')]+)/gi,
      (_, prefix, address) => prefix + privateService(`address:${address}`))
    .replace(/(\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH)[ \t]+)([^\s,;"')]+)/g,
      (_, prefix, address) => prefix + privateService(`address:${address}`));
}

export function sanitize(value, limits = { truncated: false, fields: [] }, path = "", seen = new WeakSet(), depth = 0) {
  const mark = (reason) => { limits.truncated = true; limits.fields.push(`${path}:${reason}`); };
  if (depth >= 32) { mark("depthLimit"); return "<DEPTH_LIMIT>"; }
  if (value === null || typeof value === "boolean") return value;
  if (value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "bigint") { mark("bigInt"); return String(value); }
  if (typeof value === "string") {
    if (identifierFields.has(path.slice(path.lastIndexOf(".") + 1)) && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
      if (secrets.has(value)) throw new Error("诊断标识包含认证凭据");
      return value;
    }
    const result = redactText(value);
    const maximum = path.endsWith(".stack") ? 65536 : 8192;
    if (Buffer.byteLength(result) <= maximum) return result;
    mark("stringLimit");
    return Buffer.from(result).subarray(0, maximum - 3).toString("utf8") + "…";
  }
  if (typeof value !== "object") { mark(typeof value); return String(value); }
  if (seen.has(value)) { mark("circular"); return "<CIRCULAR>"; }
  seen.add(value);
  const result = Array.isArray(value) ? [] : {};
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Object.keys(descriptors).slice(0, 128);
  if (Object.keys(descriptors).length > 128) mark("fieldLimit");
  for (const key of keys) {
    if (Array.isArray(value) && key === "length") continue;
    if (isSensitiveKey(key)) { result[key] = "[REDACTED]"; continue; }
    const descriptor = descriptors[key];
    if (!Object.hasOwn(descriptor, "value")) { mark(`accessor:${key}`); result[key] = "<ACCESSOR>"; continue; }
    if (["hostname", "host", "address"].includes(key.toLowerCase()) && typeof descriptor.value === "string" && descriptor.value) {
      result[key] = privateService(`address:${descriptor.value}`); continue;
    }
    result[key] = sanitize(descriptor.value, limits, `${path}.${key}`, seen, depth + 1);
  }
  seen.delete(value);
  return result;
}

export function normalizeError(reason, code, origin, retryable = false) {
  const details = {};
  const read = (value, key) => {
    if (value === null || typeof value !== "object") return undefined;
    try { return Reflect.get(value, key); }
    catch (error) { (details.fieldAccessErrors ??= []).push({ field: key, message: redactText(error instanceof Error ? error.message : "属性读取失败") }); return undefined; }
  };
  const cached = reason && typeof reason === "object" ? normalizedErrors.get(reason) : null;
  if (cached) {
    const supplied = read(reason, "panoonDiagnostics");
    const identifier = (key) => { const value = read(supplied, key); return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ? value : cached[key]; };
    return { ...cached, code, origin, retryable, errorId: identifier("errorId"), incidentId: identifier("incidentId"),
      details: { ...cached.details, ...(cached.code === code ? {} : { previousCode: cached.code }), ...details } };
  }
  let existing = read(reason, "panoonDiagnostics");
  const message = read(reason, "message");
  const stack = read(reason, "stack");
  const systemCode = read(reason, "code");
  if (typeof systemCode === "string" || typeof systemCode === "number") details.systemCode = systemCode;
  const causes = [];
  const visited = new WeakSet();
  const pending = reason && typeof reason === "object" ? [{ value: reason, depth: 0 }] : [];
  while (pending.length && causes.length < 128) {
    const { value, depth } = pending.shift();
    if (visited.has(value)) { details.circularCause = true; continue; }
    visited.add(value);
    existing ??= read(value, "panoonDiagnostics") ?? normalizedErrors.get(value);
    if (depth > 0) causes.push({ name: read(value, "name") ?? "Error", message: read(value, "message") ?? "异常原因对象", code: read(value, "code") ?? null, stack: read(value, "stack") ?? null });
    if (depth >= 32) { details.causeDepthLimit = true; continue; }
    const nested = read(value, "errors");
    const children = [read(value, "cause"), ...(Array.isArray(nested) ? nested : [])];
    for (const child of children) {
      if (child && typeof child === "object") pending.push({ value: child, depth: depth + 1 });
      else if (child !== undefined) causes.push({ name: typeof child, message: String(child), code: null, stack: null });
    }
  }
  if (pending.length) details.causeCountLimit = true;
  if (!stack) details.stackUnavailableReason = "拒绝值没有提供 stack";
  const identifier = (key) => { const value = read(existing, key); return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ? value : randomUUID(); };
  const result = { errorId: identifier("errorId"), incidentId: identifier("incidentId"),
    name: typeof read(reason, "name") === "string" ? read(reason, "name") : reason instanceof Error ? "Error" : typeof reason,
    code,
    message: typeof message === "string" ? message : typeof reason === "object" ? "异常拒绝值" : String(reason),
    stack: typeof stack === "string" ? stack : null, causes, origin, retryable, details };
  if (reason && typeof reason === "object") normalizedErrors.set(reason, result);
  return result;
}
