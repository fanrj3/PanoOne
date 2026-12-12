import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

const storage = new AsyncLocalStorage();
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const getContext = () => ({ ...(storage.getStore() ?? {}) });
export const withContext = (context, callback) => storage.run(Object.freeze({ ...getContext(), ...context }), callback);
export function requestContext(request) {
  const context = {};
  for (const [header, key] of [["trace-id", "traceId"], ["operation-id", "operationId"], ["origin-run-id", "originRunId"], ["request-id", "requestId"]]) {
    const value = request.headers[`x-panoon-${header}`];
    if (value !== undefined && (typeof value !== "string" || !UUID.test(value))) throw Object.assign(new Error("诊断关联 Header 必须为 UUID"), { statusCode: 400 });
    if (value) context[key] = value;
  }
  context.traceId ??= randomUUID();
  context.operationId ??= randomUUID();
  context.requestId ??= randomUUID();
  return context;
}

export function contextHeaders(context = getContext()) {
  return Object.fromEntries([["traceId", "Trace-Id"], ["operationId", "Operation-Id"], ["originRunId", "Origin-Run-Id"], ["requestId", "Request-Id"]]
    .filter(([key]) => UUID.test(context[key] ?? "")).map(([key, header]) => [`X-PanoOn-${header}`, context[key]]));
}
