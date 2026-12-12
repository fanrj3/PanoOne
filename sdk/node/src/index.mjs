// @panoone/sdk: the plugin side of the PanoOne Plugin Protocol (PPP).
//
//   import { runPlugin, PluginError } from "@panoone/sdk";
//   runPlugin({
//     methods: {
//       async "source.discover"(params, ctx) {
//         await ctx.emitRecords(records, { cursor: "page-2" });
//         return { summary: { records: records.length, completeness: "complete" } };
//       },
//     },
//   });
//
// PPP is JSON-RPC 2.0 with one message per line on stdin and stdout (design
// §7.6). stdout belongs to the protocol, so the SDK sends console output and
// any other stdout writes to stderr, which the kernel keeps in the plugin log.

export const PROTOCOL_VERSION = "1.0";

export const LIMITS = Object.freeze({
  recordsPerBatch: 1000,
  maxMessageBytes: 8 * 1024 * 1024,
  maxUnacknowledgedBatches: 4,
});

const ERRORS = Object.freeze({ methodNotFound: -32601, invalidParams: -32602, internalError: -32603, requestCancelled: -32800, pluginError: -32000 });

export const CATEGORIES = Object.freeze([
  "network", "timeout", "proxy", "auth", "forbidden", "rate_limited", "not_found", "expired",
  "invalid_data", "storage", "plugin_error", "plugin_disabled", "cancelled", "unsupported",
]);

/**
 * An error with a failure category from the kernel's taxonomy (design §8.6).
 * `code` is the plugin's own error code, written to manifests; `messageKey`
 * and `args` let the UI translate the message.
 */
export class PluginError extends Error {
  constructor(category, message, { code, retryable, retryAfterMs, messageKey, args } = {}) {
    super(message);
    this.name = "PluginError";
    this.category = CATEGORIES.includes(category) ? category : "plugin_error";
    this.details = Object.fromEntries(Object.entries({ code, retryable, retryAfterMs, messageKey, args }).filter(([, value]) => value !== undefined));
  }
}

/** An error returned by the kernel to a plugin → kernel request. */
export class KernelError extends Error {
  constructor(error) {
    super(error?.message ?? "kernel request failed");
    this.name = "KernelError";
    this.code = error?.code;
    this.data = error?.data ?? {};
    this.category = this.data.category ?? "plugin_error";
  }
}

/**
 * Sends an HTTP request through the kernel's egress gateway (design §7.7) and
 * returns the target's response unchanged, as a standard Response.
 *
 *   const response = await egressFetch("https://graph.mapillary.com/images?...", {
 *     inject: { Authorization: "OAuth {{accessToken}}" },
 *   });
 *
 * The target must be an https URL on a host in the manifest's
 * `permissions.network.hosts`. `inject` names headers whose `{{credentialId}}`
 * placeholders the gateway fills from `permissions.secrets.inject`, so the
 * plugin never sees the secret. Failures the gateway detects (a host that is
 * not allowed, a missing credential, an unreachable target) throw a
 * PluginError with their category; HTTP errors from the target are returned.
 * `token` replaces the process's gateway token; `ctx.fetch` passes the one the
 * kernel gave the call, which selects that call's proxy route.
 */
let nextGateway = 0;

export async function egressFetch(url, { inject, injectQuery, headers, token: callToken, ...init } = {}) {
  // The gateway runs several threads; requests rotate across their URLs.
  const gateways = (process.env.PANOONE_EGRESS_URLS || process.env.PANOONE_EGRESS_URL || "").split(",").filter(Boolean);
  const gateway = gateways[nextGateway++ % (gateways.length || 1)];
  const token = callToken || process.env.PANOONE_EGRESS_TOKEN;
  if (!gateway || !token) {
    throw new PluginError("unsupported", "this plugin has no egress gateway; it needs permissions.network.mode \"gateway\"", { code: "no_gateway" });
  }
  const sent = new Headers(headers);
  sent.set("x-panoone-target", String(url));
  sent.set("x-panoone-token", token);
  for (const [name, template] of Object.entries(inject ?? {})) sent.append("x-panoone-inject", `${name}=${template}`);
  // Query parameters filled the same way, for services that only take a token there.
  for (const [name, template] of Object.entries(injectQuery ?? {})) sent.append("x-panoone-inject-query", `${name}=${template}`);
  let response;
  try {
    response = await fetch(gateway, { ...init, headers: sent, redirect: "manual" });
  } catch (error) {
    if (init.signal?.aborted) throw new PluginError("cancelled", "cancelled");
    throw new PluginError("network", `the egress gateway is unreachable: ${error.message}`, { code: "gateway_unreachable", retryable: true });
  }
  const category = response.headers.get("x-panoone-error");
  if (category) {
    const body = await response.json().catch(() => ({}));
    throw new PluginError(category, body.error?.message ?? `the egress gateway answered ${response.status}`, { code: body.error?.code, retryable: ["network", "timeout", "proxy"].includes(category) });
  }
  return response;
}

/**
 * The failure category for a target's HTTP status, or null below 400:
 * 401 `auth`, 403 `forbidden`, 404 and 410 `not_found`, 408 `timeout`,
 * 429 `rate_limited`, other 4xx `invalid_data`, 5xx `network`.
 */
export function categoryForStatus(status) {
  if (status < 400) return null;
  if (status === 401) return "auth";
  if (status === 403) return "forbidden";
  if (status === 404 || status === 410) return "not_found";
  if (status === 408) return "timeout";
  if (status === 429) return "rate_limited";
  return status >= 500 ? "network" : "invalid_data";
}

/** Milliseconds to wait for a `Retry-After` value (seconds or an HTTP date), or undefined. */
export function retryAfterMs(value, now = Date.now()) {
  if (value == null || value === "") return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/**
 * Throws a PluginError for a response with an error status, and returns the
 * response otherwise. The error has the category from categoryForStatus, the
 * code `http_<status>` unless `code` is given, `retryable` for 408, 429 and
 * 5xx, and `retryAfterMs` from `Retry-After`.
 */
export function throwForStatus(response, { code, message } = {}) {
  const category = categoryForStatus(response.status);
  if (!category) return response;
  const status = response.status;
  throw new PluginError(category, message ?? `the server answered ${status}`, {
    code: code ?? `http_${status}`,
    retryable: status === 408 || status === 429 || status >= 500,
    retryAfterMs: retryAfterMs(response.headers.get("retry-after")),
  });
}

function wireError(error, signal) {
  if (error instanceof PluginError) {
    return { code: ERRORS.pluginError, message: error.message, data: { category: error.category, ...error.details } };
  }
  if (signal?.aborted || error?.name === "AbortError") {
    return { code: ERRORS.requestCancelled, message: "cancelled", data: { category: "cancelled" } };
  }
  return { code: ERRORS.internalError, message: error?.message || String(error), data: { category: "plugin_error" } };
}

function lineReader(stream, onLine, onEnd) {
  const chunks = [];
  stream.on("data", (chunk) => {
    let start = 0;
    let newline = chunk.indexOf(10);
    while (newline !== -1) {
      chunks.push(chunk.subarray(start, newline));
      const line = Buffer.concat(chunks).toString("utf8").replace(/\r$/, "");
      chunks.length = 0;
      if (line.trim()) onLine(line);
      start = newline + 1;
      newline = chunk.indexOf(10, start);
    }
    if (start < chunk.length) chunks.push(chunk.subarray(start));
  });
  stream.on("end", onEnd);
  stream.on("close", onEnd);
}

/**
 * Runs the plugin until the kernel sends `exit` or closes stdin.
 *
 * @param definition.methods `{ [method]: async (params, ctx) => result }`. `ctx` has
 *   `signal` (aborted on `$/cancelRequest`), `progress(value)`,
 *   `emitRecords(records, { cursor })` for streaming methods, `log(level, event, message?, fields?)`,
 *   `request(method, params)` for kernel methods, `fetch(url, init)` (egressFetch,
 *   cancelled with the call and using its gateway token), and `plugin` (config, paths, permissions, locale,
 *   kernelVersion from `initialize`).
 * @param definition.contributions Runtime-registered contributions returned from `initialize`.
 * @param definition.capabilities Optional capabilities returned from `initialize`.
 * @param definition.onInitialize `(plugin) => void | { contributions, capabilities }`, after `initialize` arrives.
 * @param definition.onShutdown `() => void`, before the plugin answers `shutdown`.
 * @param definition.input / output Streams to use instead of stdin/stdout (tests).
 * @returns `{ done }`, a promise that settles when the plugin stops.
 */
export function runPlugin(definition) {
  const input = definition.input ?? process.stdin;
  const output = definition.output ?? process.stdout;
  const usingStdio = !definition.input && !definition.output;
  const write = usingStdio ? process.stdout.write.bind(process.stdout) : output.write.bind(output);
  if (usingStdio) protectStdout();

  const methods = { ...definition.methods };
  const incoming = new Map();
  const outgoing = new Map();
  const streams = new Map();
  let nextId = 1;
  let plugin = null;
  let finished = false;
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });

  const send = (message) => {
    if (finished) return;
    write(`${JSON.stringify(message)}\n`);
  };
  const notify = (method, params) => send({ jsonrpc: "2.0", method, params: params ?? null });

  const request = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    outgoing.set(id, { resolve, reject });
    send({ jsonrpc: "2.0", id, method, params: params ?? null });
  });

  const finish = (code = 0) => {
    if (finished) return;
    finished = true;
    for (const controller of incoming.values()) controller.abort();
    for (const state of streams.values()) wake(state);
    for (const { reject } of outgoing.values()) reject(new KernelError({ message: "the kernel connection closed", data: { category: "plugin_error" } }));
    resolveDone(code);
    if (usingStdio) write("", () => process.exit(code));
  };

  const streamState = (taskId) => {
    let state = streams.get(taskId);
    if (!state) {
      state = { nextBatch: 1, unacked: new Set(), waiters: [], cursor: null };
      streams.set(taskId, state);
    }
    return state;
  };
  const wake = (state) => {
    const waiters = state.waiters.splice(0);
    for (const wakeUp of waiters) wakeUp();
  };
  const waitFor = (state, condition, signal) => new Promise((resolve, reject) => {
    const onAbort = () => wake(state);
    // One listener per wait, removed when it settles: a long stream waits once per batch.
    const settle = (settler, value) => {
      signal?.removeEventListener("abort", onAbort);
      settler(value);
    };
    const check = () => {
      if (finished) return settle(reject, new PluginError("plugin_error", "the kernel connection closed"));
      if (signal?.aborted) return settle(reject, new PluginError("cancelled", "cancelled"));
      if (condition()) return settle(resolve);
      state.waiters.push(check);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    check();
  });

  /** Sends records in batches within the protocol limits, waiting while too many are unacknowledged. */
  const emitRecords = async (taskId, records, cursor, signal) => {
    if (!taskId) throw new PluginError("invalid_data", "emitRecords needs the call's taskId");
    const state = streamState(taskId);
    const batches = [];
    let current = [];
    let currentBytes = 0;
    for (const record of records) {
      const size = Buffer.byteLength(JSON.stringify(record)) + 1;
      if (size > LIMITS.maxMessageBytes - 1024) throw new PluginError("invalid_data", "a record is larger than the protocol limit", { code: "record_too_large" });
      if (current.length && (current.length >= LIMITS.recordsPerBatch || currentBytes + size > LIMITS.maxMessageBytes - 1024)) {
        batches.push(current);
        current = [];
        currentBytes = 0;
      }
      current.push(record);
      currentBytes += size;
    }
    if (current.length || !batches.length) batches.push(current);
    for (let index = 0; index < batches.length; index += 1) {
      await waitFor(state, () => state.unacked.size < LIMITS.maxUnacknowledgedBatches, signal);
      const batch = state.nextBatch++;
      state.unacked.add(batch);
      // Only the last batch carries the new cursor. Earlier batches carry the
      // previous one, so a resume after any of them repeats records instead of
      // skipping them; the kernel de-duplicates by record key.
      const last = index === batches.length - 1;
      notify("records.emit", { taskId, batch, records: batches[index], cursor: last ? cursor ?? null : state.cursor });
      if (last) state.cursor = cursor ?? null;
    }
  };

  const flushRecords = async (taskId) => {
    const state = streams.get(taskId);
    if (state) await waitFor(state, () => state.unacked.size === 0);
  };

  const handleRequest = async ({ id, method, params, egressToken }) => {
    if (method === "initialize") {
      plugin = {
        config: params?.config ?? {},
        paths: params?.paths ?? {},
        permissions: params?.permissions ?? {},
        locale: params?.locale ?? "en",
        kernelVersion: params?.kernelVersion ?? "",
      };
      const extra = (await definition.onInitialize?.(plugin)) ?? {};
      const result = { protocolVersion: PROTOCOL_VERSION };
      const contributions = extra.contributions ?? definition.contributions;
      // ctx.fetch uses a per-call gateway token when the kernel sends one (scopedEgress).
      const capabilities = { ...(extra.capabilities ?? definition.capabilities), scopedEgress: true };
      if (contributions) result.contributions = contributions;
      result.capabilities = capabilities;
      return send({ jsonrpc: "2.0", id, result });
    }
    if (method === "shutdown") {
      await definition.onShutdown?.();
      return send({ jsonrpc: "2.0", id, result: null });
    }
    const handler = methods[method];
    if (!handler) {
      return send({ jsonrpc: "2.0", id, error: { code: ERRORS.methodNotFound, message: `this plugin does not offer ${method}`, data: { category: "unsupported" } } });
    }
    const controller = new AbortController();
    incoming.set(id, controller);
    const signal = controller.signal;
    const taskId = params?.taskId;
    if (taskId) streamState(taskId).cursor = params?.resume?.cursor ?? null;
    const ctx = {
      id,
      signal,
      plugin,
      progress: (value) => notify("$/progress", { token: id, value }),
      emitRecords: (records, { cursor } = {}) => emitRecords(taskId, records, cursor, signal),
      flushRecords: () => flushRecords(taskId),
      log: (level, event, message, fields) => notify("kernel.log", { level, event, ...(message ? { message } : {}), ...(fields ? { fields } : {}), ...(taskId ? { taskId } : {}) }),
      request,
      fetch: (url, options = {}) => egressFetch(url, { signal, ...(egressToken ? { token: egressToken } : {}), ...options }),
    };
    try {
      const result = await handler(params, ctx);
      if (taskId) await flushRecords(taskId);
      send({ jsonrpc: "2.0", id, result: result === undefined ? null : result });
    } catch (error) {
      send({ jsonrpc: "2.0", id, error: wireError(error, signal) });
    } finally {
      incoming.delete(id);
      if (taskId) streams.delete(taskId);
    }
  };

  const handleMessage = (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      process.stderr.write(`ignored a line that is not JSON: ${line.slice(0, 200)}\n`);
      return;
    }
    if (typeof message.method === "string" && Object.hasOwn(message, "id")) {
      handleRequest(message).catch((error) => process.stderr.write(`${error?.stack ?? error}\n`));
      return;
    }
    if (typeof message.method === "string") {
      const params = message.params ?? {};
      if (message.method === "$/cancelRequest") incoming.get(params.id)?.abort();
      else if (message.method === "records.ack") {
        const state = streams.get(params.taskId);
        if (state) {
          state.unacked.delete(params.batch);
          wake(state);
        }
      } else if (message.method === "exit") finish(0);
      return;
    }
    const pending = outgoing.get(message.id);
    if (!pending) return;
    outgoing.delete(message.id);
    if (Object.hasOwn(message, "error")) pending.reject(new KernelError(message.error));
    else pending.resolve(message.result);
  };

  lineReader(input, handleMessage, () => finish(0));
  return { done };
}

function protectStdout() {
  const toStderr = (...args) => console.error(...args);
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
  const redirected = (chunk, encoding, callback) => process.stderr.write(chunk, encoding, callback);
  // The SDK keeps its own reference to the real stdout; everything else goes to stderr.
  Object.defineProperty(process.stdout, "write", { value: redirected, writable: true, configurable: true });
}
