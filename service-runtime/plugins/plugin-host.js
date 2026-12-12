// The plugin host's process side (design §7.3, §7.6): runs plugin processes,
// routes PPP calls and record streams, answers kernel methods, and keeps the
// number of running plugins near the soft cap by stopping the least recently
// used idle plugin first (§18).
//
// Manifests, resolution, activation scopes and draining build on this in
// later M1 steps; here a plugin is described by a plain descriptor.
import { EventEmitter } from "node:events";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { PluginCallError, PPP_LIMITS } from "./ppp-connection.js";
import { PluginProcess } from "./plugin-process.js";

export const DEFAULT_SOFT_CAP = 6;

// Methods whose records arrive as `records.emit` notifications (schemas/ppp-1.catalog.json).
const STREAMING_METHODS = new Set(["source.discover", "source.import"]);

const LOG_LEVELS = new Set(["trace", "debug", "info", "warn", "error"]);

function safeSegment(value) {
  return String(value).replace(/[^A-Za-z0-9._-]/g, "_");
}

/** Scoped directories of one plugin: `<stateDir>/plugin-data/<id>/{scratch,cache,data}`. */
export function pluginPaths(stateDir, pluginId) {
  const root = join(stateDir, "plugin-data", safeSegment(pluginId));
  const paths = { scratch: join(root, "scratch"), cache: join(root, "cache"), data: join(root, "data") };
  for (const path of Object.values(paths)) mkdirSync(path, { recursive: true });
  return paths;
}

export class PluginHost extends EventEmitter {
  #options;
  #plugins = new Map();
  #sinks = new Map();
  #softCap;

  /**
   * @param options `{ stateDir, kernelVersion, locale, runtimes: { node, python }, log(level, event, fields),
   *   softCap, timing, maxLineBytes, validateMessages, extraEnv(descriptor), kernelMethods }`.
   *   `kernelMethods` maps kernel methods such as `kernel.secrets.read` to
   *   `(params, { pluginId }) => result`; the ones it leaves out answer `unsupported`.
   */
  constructor(options) {
    super();
    if (!options?.stateDir) throw new TypeError("PluginHost needs a stateDir");
    this.#options = options;
    this.#softCap = options.softCap ?? DEFAULT_SOFT_CAP;
  }

  /** Adds a plugin: `{ id, version, dir, runtime: { type, entry, args? }, permissions, config }`. */
  add(descriptor) {
    if (this.#plugins.has(descriptor.id)) throw new Error(`plugin ${descriptor.id} is already added`);
    const full = { ...descriptor, paths: descriptor.paths ?? pluginPaths(this.#options.stateDir, descriptor.id) };
    const supervisor = new PluginProcess(full, {
      kernelVersion: this.#options.kernelVersion,
      locale: this.#options.locale,
      runtimes: this.#options.runtimes,
      timing: this.#options.timing,
      maxLineBytes: this.#options.maxLineBytes,
      validateMessages: this.#options.validateMessages,
      extraEnv: this.#options.extraEnv,
      log: (level, event, fields) => this.#log(level, event, fields),
      bindKernel: (connection, owner) => this.#bindKernel(connection, owner),
    });
    for (const event of ["state", "crashed", "suspended"]) {
      supervisor.on(event, (detail) => this.emit(event, { pluginId: descriptor.id, ...detail }));
    }
    this.#plugins.set(descriptor.id, { descriptor: full, supervisor });
    return full;
  }

  async remove(id) {
    const entry = this.#plugins.get(id);
    if (!entry) return;
    await entry.supervisor.stop({ reason: "removed" });
    this.#plugins.delete(id);
  }

  has(id) {
    return this.#plugins.has(id);
  }

  /** `{ id, state, pid, inFlight, lastUsedAt }` for every plugin. */
  list() {
    return [...this.#plugins.values()].map(({ supervisor }) => ({
      id: supervisor.id, state: supervisor.state, pid: supervisor.pid, inFlight: supervisor.inFlight, lastUsedAt: supervisor.lastUsedAt,
    }));
  }

  state(id) {
    return this.#entry(id).supervisor.state;
  }

  supervisor(id) {
    return this.#entry(id).supervisor;
  }

  /**
   * Calls a plugin method, starting the plugin if needed.
   *
   * Streaming methods need `params.taskId` and `onRecords({ batch, records, cursor })`,
   * which may return `{ rejected: [{ index, reason }] }`. Batches arrive in
   * order; each is acknowledged when `onRecords` settles. If `onRecords`
   * throws, the call is cancelled and fails with that error. The call settles
   * only after every batch it emitted has been handled.
   */
  async call(id, method, params, { signal, timeoutMs, onProgress, onRecords, egressToken } = {}) {
    const { supervisor } = this.#entry(id);
    if (!supervisor.isRunning) await this.#makeRoom(supervisor);
    if (!STREAMING_METHODS.has(method)) return supervisor.call(method, params, { signal, timeoutMs, onProgress, egressToken });

    const taskId = params?.taskId;
    if (!taskId) throw new PluginCallError(`${method} needs a taskId`, { category: "invalid_data", code: "missing_task_id" });
    if (typeof onRecords !== "function") throw new TypeError(`${method} needs an onRecords handler`);
    const key = `${id}\u0000${taskId}`;
    if (this.#sinks.has(key)) throw new PluginCallError(`task ${taskId} is already streaming from ${id}`, { category: "invalid_data", code: "task_busy" });

    const controller = new AbortController();
    const forward = () => controller.abort();
    signal?.addEventListener("abort", forward, { once: true });
    if (signal?.aborted) controller.abort();
    const sink = { onRecords, chain: Promise.resolve(), unacked: 0, maxUnacked: 0, batches: 0, error: null, controller };
    this.#sinks.set(key, sink);
    try {
      const result = await supervisor.call(method, params, { signal: controller.signal, timeoutMs, onProgress, egressToken });
      await sink.chain;
      if (sink.error) throw sink.error;
      return result;
    } catch (error) {
      await sink.chain;
      throw sink.error ?? error;
    } finally {
      signal?.removeEventListener("abort", forward);
      this.#sinks.delete(key);
      this.emit("streamClosed", { pluginId: id, taskId, batches: sink.batches, maxUnacked: sink.maxUnacked });
    }
  }

  /** Starts a plugin without calling it, for activation events. The idle timeout applies as after a call. */
  async start(id, { signal } = {}) {
    const { supervisor } = this.#entry(id);
    if (!supervisor.isRunning) await this.#makeRoom(supervisor);
    await supervisor.ensureStarted(signal);
  }

  async stop(id, reason = "stopped") {
    await this.#entry(id).supervisor.stop({ reason });
  }

  async stopAll(reason = "shutdown") {
    await Promise.all([...this.#plugins.values()].map(({ supervisor }) => supervisor.stop({ reason })));
  }

  resume(id) {
    this.#entry(id).supervisor.resume();
  }

  #entry(id) {
    const entry = this.#plugins.get(id);
    if (!entry) throw new PluginCallError(`plugin ${id} is not installed`, { category: "not_found", code: "plugin_not_found" });
    return entry;
  }

  #log(level, event, fields) {
    this.#options.log?.(level, event, fields);
  }

  /** Stops least recently used idle plugins so that starting `target` stays within the soft cap. */
  async #makeRoom(target) {
    const running = [...this.#plugins.values()].map(({ supervisor }) => supervisor).filter((supervisor) => supervisor !== target && supervisor.isRunning);
    const excess = running.length + 1 - this.#softCap;
    if (excess <= 0) return;
    const idle = running.filter((supervisor) => supervisor.inFlight === 0 && supervisor.state === "ready").sort((a, b) => a.lastUse - b.lastUse);
    await Promise.all(idle.slice(0, excess).map((supervisor) => supervisor.stop({ reason: "soft_cap" })));
    if (idle.length < excess) {
      this.#log("warn", "plugin.soft_cap_exceeded", { pluginId: target.id, running: running.length + 1, softCap: this.#softCap });
    }
  }

  #bindKernel(connection, owner) {
    const pluginId = owner.id;

    connection.onNotification("records.emit", (params) => this.#records(owner, params));

    connection.onNotification("kernel.log", (params) => {
      const level = LOG_LEVELS.has(params?.level) ? params.level : "info";
      this.#log(level === "trace" ? "debug" : level, "plugin.log", {
        pluginId, pluginEvent: String(params?.event ?? "log"), message: params?.message, fields: params?.fields, taskId: params?.taskId,
      });
    });

    connection.onRequest("kernel.storage.path", (params) => {
      const scope = params?.scope;
      const base = this.#plugins.get(pluginId)?.descriptor.paths[scope];
      if (!base) throw new PluginCallError(`unknown storage scope ${scope}`, { category: "invalid_data", code: "unknown_scope" });
      if (!params.taskId) return { path: base };
      const path = join(base, "tasks", safeSegment(params.taskId));
      mkdirSync(path, { recursive: true });
      return { path };
    });

    // Task checkpoints come with the task engine, secret reads with the approval
    // broker, and services between plugins with resolution. Until then the
    // kernel answers that it does not offer them, unless the host was given them.
    const provided = this.#options.kernelMethods ?? {};
    for (const method of ["kernel.checkpoint.get", "kernel.checkpoint.put", "kernel.checkpoint.list", "kernel.checkpoint.append", "kernel.secrets.read", "kernel.services.call"]) {
      const handler = provided[method];
      connection.onRequest(method, handler ? (params) => handler(params, { pluginId }) : () => {
        throw new PluginCallError(`${method} is not available in this kernel`, { category: "unsupported", code: "kernel_method_unavailable" });
      });
    }
  }

  #records(owner, params) {
    const taskId = params?.taskId;
    const batch = params?.batch;
    const sink = this.#sinks.get(`${owner.id}\u0000${taskId}`);
    if (!sink) {
      // The call ended (cancelled or failed); acknowledge so the plugin is not left waiting.
      this.#log("debug", "plugin.records_after_end", { pluginId: owner.id, taskId, batch });
      owner.notify("records.ack", { taskId, batch });
      return;
    }
    sink.unacked += 1;
    sink.batches += 1;
    sink.maxUnacked = Math.max(sink.maxUnacked, sink.unacked);
    if (sink.unacked > PPP_LIMITS.maxUnacknowledgedBatches) {
      this.#log("warn", "plugin.backpressure_ignored", { pluginId: owner.id, taskId, unacknowledged: sink.unacked });
    }
    sink.chain = sink.chain.then(async () => {
      let rejected;
      if (!sink.error) {
        try {
          const outcome = await sink.onRecords({ batch, records: params.records ?? [], cursor: params.cursor ?? null });
          rejected = outcome?.rejected;
        } catch (error) {
          sink.error = error instanceof PluginCallError
            ? error
            : new PluginCallError(`the kernel could not store records from ${owner.id}: ${error.message}`, { category: "storage", code: "records_not_stored" });
          sink.controller.abort();
        }
      }
      sink.unacked -= 1;
      owner.notify("records.ack", { taskId, batch, ...(rejected?.length ? { rejected } : {}) });
    });
  }
}
