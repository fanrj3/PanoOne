// PanoOne Plugin Protocol (PPP), kernel side: JSON-RPC 2.0 with one UTF-8
// message per line (design §7.6, schemas/ppp-1.catalog.json).
//
// A connection never repairs a broken stream. A line that is not JSON-RPC, a
// line over the size limit, or a response to an unknown request is a protocol
// violation: the connection closes, every pending call fails with category
// `plugin_error`, and the supervisor stops the plugin.
import { EventEmitter } from "node:events";

export const PPP_PROTOCOL_VERSION = "1.0";

export const PPP_LIMITS = Object.freeze({
  recordsPerBatch: 1000,
  maxMessageBytes: 8 * 1024 * 1024,
  maxUnacknowledgedBatches: 4,
  cancelWithinMs: 2000,
});

// An 8 MiB records payload plus its envelope.
export const PPP_MAX_LINE_BYTES = PPP_LIMITS.maxMessageBytes + 64 * 1024;

export const JSONRPC_ERRORS = Object.freeze({
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  requestCancelled: -32800,
});

export const FAILURE_CATEGORIES = Object.freeze([
  "network", "timeout", "proxy", "auth", "forbidden", "rate_limited", "not_found", "expired",
  "invalid_data", "storage", "plugin_error", "plugin_disabled", "cancelled", "unsupported",
]);

/** A failed PPP call. `data` follows `#/$defs/errorData` in schemas/ppp-1.json. */
export class PluginCallError extends Error {
  constructor(message, data = {}, code = JSONRPC_ERRORS.internalError) {
    super(message);
    this.name = "PluginCallError";
    this.code = code;
    this.data = { category: "plugin_error", ...data };
  }

  get category() {
    return this.data.category;
  }

  /** Builds the error from a JSON-RPC error object, keeping only valid data. */
  static fromWire(error, method) {
    const data = error && typeof error.data === "object" && error.data !== null ? error.data : {};
    const category = FAILURE_CATEGORIES.includes(data.category) ? data.category : "plugin_error";
    const message = typeof error?.message === "string" && error.message ? error.message : `${method} failed`;
    return new PluginCallError(message, { ...data, category }, Number.isInteger(error?.code) ? error.code : JSONRPC_ERRORS.internalError);
  }
}

function isId(value) {
  return (typeof value === "string" && value.length > 0) || Number.isInteger(value);
}

function wireError(error) {
  if (error instanceof PluginCallError) {
    return { code: error.code, message: error.message, data: error.data };
  }
  return { code: JSONRPC_ERRORS.internalError, message: error?.message || "internal error", data: { category: "plugin_error" } };
}

/**
 * One PPP endpoint over a readable (messages in) and a writable (messages out).
 *
 * Events:
 * - `notification` (method, params) for notifications without a handler;
 * - `protocolError` ({ reason, detail }) just before the connection closes;
 * - `cancelTimeout` ({ id, method }) when a cancelled call was not answered in time;
 * - `close` (error) once, when the connection is closed for any reason.
 */
export class PppConnection extends EventEmitter {
  #input;
  #output;
  #maxLineBytes;
  #cancelWithinMs;
  #validate;
  #pending = new Map();
  #abandoned = new Set();
  #incoming = new Map();
  #requestHandlers = new Map();
  #notificationHandlers = new Map();
  #chunks = [];
  #bufferedBytes = 0;
  #nextId = 1;
  #closed = false;
  #onData;
  #onEnd;

  /**
   * `closeOnEnd: false` leaves the connection open when the input ends and
   * emits `inputEnd` instead, so a supervisor can tell a crash (the process
   * exits) from a plugin that closed its output and kept running.
   */
  constructor({ input, output, maxLineBytes = PPP_MAX_LINE_BYTES, cancelWithinMs = PPP_LIMITS.cancelWithinMs, validate = null, closeOnEnd = true }) {
    super();
    this.#input = input;
    this.#output = output;
    this.#maxLineBytes = maxLineBytes;
    this.#cancelWithinMs = cancelWithinMs;
    this.#validate = validate;
    this.#onData = (chunk) => this.#receive(chunk);
    let ended = false;
    this.#onEnd = () => {
      if (ended || this.#closed) return;
      ended = true;
      if (closeOnEnd) this.close(new PluginCallError("the plugin closed its output", { category: "plugin_error", code: "output_closed" }));
      else this.emit("inputEnd");
    };
    input.on("data", this.#onData);
    input.on("end", this.#onEnd);
    input.on("close", this.#onEnd);
    input.on("error", this.#onEnd);
    output.on?.("error", () => this.close(new PluginCallError("the plugin closed its input", { category: "plugin_error", code: "input_closed" })));
  }

  get closed() {
    return this.#closed;
  }

  get pendingCount() {
    return this.#pending.size;
  }

  /** Handles plugin → kernel requests: `handler(params, { id, signal })`, returning the result. */
  onRequest(method, handler) {
    this.#requestHandlers.set(method, handler);
    return () => this.#requestHandlers.delete(method);
  }

  /** Handles plugin → kernel notifications: `handler(params)`. */
  onNotification(method, handler) {
    this.#notificationHandlers.set(method, handler);
    return () => this.#notificationHandlers.delete(method);
  }

  /**
   * Sends a request and resolves with its result.
   *
   * - `signal` cancels: `$/cancelRequest` is sent, and the call fails with
   *   category `cancelled` when the plugin answers or after `cancelWithinMs`.
   * - `timeoutMs` fails the call with category `timeout` and cancels it.
   * - `onProgress(value)` receives `$/progress` notifications whose token is
   *   this request's ID.
   */
  request(method, params, { signal, timeoutMs, onProgress, egressToken } = {}) {
    if (this.#closed) {
      return Promise.reject(new PluginCallError("the plugin connection is closed", { category: "plugin_error", code: "connection_closed" }));
    }
    if (signal?.aborted) {
      return Promise.reject(new PluginCallError(`${method} was cancelled`, { category: "cancelled" }));
    }
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const entry = { method, resolve, reject, onProgress, timers: [], cleanup: [] };
      const finish = () => {
        for (const timer of entry.timers) clearTimeout(timer);
        for (const undo of entry.cleanup) undo();
        this.#pending.delete(id);
      };
      entry.settle = (error, result) => {
        finish();
        if (error) reject(error);
        else resolve(result);
      };
      const cancel = (data, message) => {
        if (!this.#pending.has(id) || entry.cancelled) return;
        entry.cancelled = data;
        this.notify("$/cancelRequest", { id });
        entry.timers.push(setTimeout(() => {
          if (!this.#pending.has(id)) return;
          this.#abandoned.add(id);
          this.emit("cancelTimeout", { id, method });
          entry.settle(new PluginCallError(message, data));
        }, this.#cancelWithinMs));
      };
      if (signal) {
        const onAbort = () => cancel({ category: "cancelled" }, `${method} was cancelled`);
        signal.addEventListener("abort", onAbort, { once: true });
        entry.cleanup.push(() => signal.removeEventListener("abort", onAbort));
      }
      if (timeoutMs > 0) {
        entry.timers.push(setTimeout(() => cancel({ category: "timeout", retryable: true }, `${method} timed out after ${timeoutMs} ms`), timeoutMs));
      }
      this.#pending.set(id, entry);
      try {
        this.#send({ jsonrpc: "2.0", id, method, params: params ?? null, ...(egressToken ? { egressToken } : {}) });
      } catch (error) {
        entry.settle(error);
      }
    });
  }

  notify(method, params) {
    if (this.#closed) return;
    this.#send({ jsonrpc: "2.0", method, params: params ?? null });
  }

  /** Closes the connection and fails every pending call with `error`. */
  close(error = new PluginCallError("the plugin connection is closed", { category: "plugin_error", code: "connection_closed" })) {
    if (this.#closed) return;
    this.#closed = true;
    this.#input.off("data", this.#onData);
    this.#input.off("end", this.#onEnd);
    this.#input.off("close", this.#onEnd);
    this.#input.off("error", this.#onEnd);
    for (const entry of [...this.#pending.values()]) entry.settle(error);
    for (const controller of this.#incoming.values()) controller.abort();
    this.#incoming.clear();
    this.emit("close", error);
  }

  #send(message) {
    this.#validate?.("out", message);
    const line = `${JSON.stringify(message)}\n`;
    if (Buffer.byteLength(line) > this.#maxLineBytes) {
      throw new PluginCallError(`a ${message.method ?? "response"} message is larger than the protocol limit`, { category: "invalid_data", code: "message_too_large" });
    }
    this.#output.write(line);
  }

  #violation(reason, detail) {
    if (this.#closed) return;
    this.emit("protocolError", { reason, detail });
    this.close(new PluginCallError(`the plugin broke the protocol: ${reason}`, { category: "plugin_error", code: "protocol_error" }));
  }

  #receive(chunk) {
    if (this.#closed) return;
    let start = 0;
    let newline = chunk.indexOf(10);
    while (newline !== -1) {
      const part = chunk.subarray(start, newline);
      const size = this.#bufferedBytes + part.length;
      if (size > this.#maxLineBytes) return this.#violation("message_too_large", `${size} bytes`);
      const line = this.#chunks.length ? Buffer.concat([...this.#chunks, part]) : part;
      this.#chunks = [];
      this.#bufferedBytes = 0;
      this.#line(line);
      if (this.#closed) return;
      start = newline + 1;
      newline = chunk.indexOf(10, start);
    }
    if (start < chunk.length) {
      const rest = chunk.subarray(start);
      this.#bufferedBytes += rest.length;
      if (this.#bufferedBytes > this.#maxLineBytes) return this.#violation("message_too_large", `${this.#bufferedBytes} bytes without a line end`);
      this.#chunks.push(rest);
    }
  }

  #line(buffer) {
    let text = buffer.toString("utf8");
    if (text.endsWith("\r")) text = text.slice(0, -1);
    if (!text.trim()) return;
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return this.#violation("malformed_json", text.slice(0, 200));
    }
    if (!message || typeof message !== "object" || Array.isArray(message) || message.jsonrpc !== "2.0") {
      return this.#violation("not_jsonrpc", text.slice(0, 200));
    }
    try {
      this.#validate?.("in", message);
    } catch (error) {
      return this.#violation("schema", error.message);
    }
    const hasId = Object.hasOwn(message, "id");
    if (typeof message.method === "string") {
      if (hasId) return this.#incomingRequest(message);
      return this.#incomingNotification(message.method, message.params);
    }
    if (hasId && (Object.hasOwn(message, "result") || Object.hasOwn(message, "error"))) {
      return this.#response(message);
    }
    return this.#violation("not_jsonrpc", text.slice(0, 200));
  }

  #response(message) {
    const entry = this.#pending.get(message.id);
    if (!entry) {
      if (this.#abandoned.delete(message.id)) return;
      return this.#violation("unknown_response", String(message.id));
    }
    if (Object.hasOwn(message, "error")) {
      const error = PluginCallError.fromWire(message.error, entry.method);
      // A cancelled or timed-out call fails the way it was ended, whatever the plugin reports.
      if (entry.cancelled && error.category === "cancelled") error.data = { ...error.data, ...entry.cancelled };
      return entry.settle(error);
    }
    // A result that arrives after a cancel is still a result: the plugin finished first.
    return entry.settle(null, message.result);
  }

  #incomingNotification(method, params) {
    if (method === "$/cancelRequest") {
      this.#incoming.get(params?.id)?.abort();
      return;
    }
    if (method === "$/progress") {
      const entry = this.#pending.get(params?.token);
      entry?.onProgress?.(params.value);
      return;
    }
    const handler = this.#notificationHandlers.get(method);
    if (handler) {
      try {
        handler(params);
      } catch (error) {
        this.emit("handlerError", { method, error });
      }
      return;
    }
    this.emit("notification", method, params);
  }

  async #incomingRequest(message) {
    const { id, method, params } = message;
    if (!isId(id)) return this.#violation("invalid_id", JSON.stringify(id));
    const handler = this.#requestHandlers.get(method);
    if (!handler) {
      return this.#reply({ jsonrpc: "2.0", id, error: { code: JSONRPC_ERRORS.methodNotFound, message: `the kernel does not offer ${method}`, data: { category: "unsupported" } } });
    }
    const controller = new AbortController();
    this.#incoming.set(id, controller);
    try {
      const result = await handler(params ?? null, { id, signal: controller.signal });
      this.#reply({ jsonrpc: "2.0", id, result: result === undefined ? null : result });
    } catch (error) {
      this.#reply({ jsonrpc: "2.0", id, error: wireError(error) });
    } finally {
      this.#incoming.delete(id);
    }
  }

  #reply(message) {
    if (this.#closed) return;
    try {
      this.#send(message);
    } catch (error) {
      this.#send({ jsonrpc: "2.0", id: message.id, error: wireError(error) });
    }
  }
}
