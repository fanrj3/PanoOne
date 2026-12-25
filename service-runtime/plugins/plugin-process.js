// One plugin process under supervision (design §7.3, K2): spawned on demand
// with a minimal environment, initialized over PPP, stopped when idle, and
// restarted with backoff after a crash, at most `maxRestarts` times within
// `restartWindowMs` before it is suspended.
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { isAbsolute, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { PluginCallError, PppConnection, PPP_LIMITS, PPP_MAX_LINE_BYTES, PPP_PROTOCOL_VERSION } from "./ppp-connection.js";

export const DEFAULT_TIMING = Object.freeze({
  initializeTimeoutMs: 10_000,
  shutdownTimeoutMs: 2_000,
  idleMs: 10 * 60_000,
  restartWindowMs: 5 * 60_000,
  maxRestarts: 3,
  backoffBaseMs: 1_000,
  backoffMaxMs: 30_000,
  cancelWithinMs: PPP_LIMITS.cancelWithinMs,
});

const OUTPUT_CLOSED_GRACE_MS = 500;
const STDERR_TAIL_LINES = 40;
const STDERR_LINE_BYTES = 2048;

// Variables a runtime needs to start at all. Nothing else is inherited: no
// tokens, credentials, proxy settings or NODE_OPTIONS (§7.3).
const INHERITED_ENV = process.platform === "win32"
  ? ["SystemRoot", "windir", "SystemDrive", "PATH", "PATHEXT", "COMSPEC", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS"]
  : ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ"];

/** The environment of a plugin process. `extra` holds kernel-provided values such as the gateway URL. */
export function pluginEnvironment({ pluginId, paths, extra = {}, source = process.env }) {
  const env = {};
  for (const name of INHERITED_ENV) {
    if (source[name] !== undefined) env[name] = source[name];
  }
  Object.assign(env, {
    PANOONE_PLUGIN_ID: pluginId,
    TEMP: paths.scratch,
    TMP: paths.scratch,
    TMPDIR: paths.scratch,
    HOME: paths.data,
    USERPROFILE: paths.data,
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8",
    // 读取 Python 环境中已有的字节码，同时保持插件目录与文件清单一致。
    PYTHONDONTWRITEBYTECODE: "1",
  }, extra);
  return env;
}

/** The command line for a plugin runtime (`node`, `python` or `exec`). */
export function pluginCommand(descriptor, runtimes = {}) {
  const { type, entry, args = [] } = descriptor.runtime;
  const entryPath = isAbsolute(entry) ? entry : resolve(descriptor.dir, entry);
  if (type === "node") return { command: runtimes.node ?? process.execPath, args: [entryPath, ...args] };
  if (type === "python") return { command: runtimes.python ?? "python", args: ["-s", "-u", entryPath, ...args] };
  if (type === "exec") return { command: entryPath, args };
  throw new PluginCallError(`unsupported plugin runtime ${type}`, { category: "unsupported", code: "unsupported_runtime" });
}

async function killTree(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    await new Promise((done) => {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      killer.on("exit", done);
      killer.on("error", () => { child.kill(); done(); });
    });
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

/**
 * States: `stopped`, `starting`, `ready`, `stopping`, `crashed` (waiting out
 * the backoff) and `suspended`.
 *
 * Events: `state` ({ state, reason }), `crashed` ({ reason, restartAt }),
 * `suspended` ({ reason }), `stderr` (line), `connection` (PppConnection).
 */
let useSequence = 0;

export class PluginProcess extends EventEmitter {
  #descriptor;
  #options;
  #timing;
  #state = "stopped";
  #child = null;
  #connection = null;
  #exited = null;
  #starting = null;
  #stopping = null;
  #killReason = null;
  #crashes = [];
  #notBefore = 0;
  #inFlight = 0;
  #lastUsedAt = 0;
  #lastUse = 0;
  #idleTimer = null;
  #stderrTail = [];
  #initializeResult = null;

  /**
   * @param descriptor `{ id, version, dir, runtime: { type, entry, args? }, permissions, config, paths }`
   * @param options `{ kernelVersion, locale, runtimes, extraEnv, log, bindKernel, validateMessages, maxLineBytes, timing }`
   */
  constructor(descriptor, options = {}) {
    super();
    this.#descriptor = descriptor;
    this.#options = options;
    this.#timing = {
      ...DEFAULT_TIMING,
      initializeTimeoutMs: process.platform === "win32" && descriptor.runtime.type === "python"
        ? 30_000 : DEFAULT_TIMING.initializeTimeoutMs,
      ...options.timing,
    };
  }

  get id() { return this.#descriptor.id; }
  get state() { return this.#state; }
  get inFlight() { return this.#inFlight; }
  get lastUsedAt() { return this.#lastUsedAt; }
  /** Increases with every use across all plugins; orders least-recently-used stops even within one millisecond. */
  get lastUse() { return this.#lastUse; }
  get pid() { return this.#child?.pid ?? null; }
  get isRunning() { return this.#state === "starting" || this.#state === "ready" || this.#state === "stopping"; }
  get initializeResult() { return this.#initializeResult; }
  get stderrTail() { return [...this.#stderrTail]; }

  /** Sends a request, starting the plugin first if needed. Options as `PppConnection.request`. */
  async call(method, params, options = {}) {
    await this.ensureStarted(options.signal);
    if (options.egressToken && this.#initializeResult?.capabilities?.scopedEgress !== true) {
      throw new PluginCallError(`${this.id} does not support per-call egress`, { category: "unsupported", code: "scoped_egress_unsupported" });
    }
    const connection = this.#connection;
    if (!connection) {
      throw new PluginCallError(`${this.id} exited before ${method} was sent`, { category: "plugin_error", code: "plugin_crashed" });
    }
    this.#inFlight += 1;
    this.#touch();
    try {
      return await connection.request(method, params, options);
    } finally {
      this.#inFlight -= 1;
      this.#touch();
    }
  }

  notify(method, params) {
    this.#connection?.notify(method, params);
  }

  async ensureStarted(signal) {
    for (;;) {
      switch (this.#state) {
        case "ready":
          // A faulty plugin is being killed: wait for the exit, then follow the restart rules.
          if (this.#killReason && this.#exited) {
            await this.#exited;
            continue;
          }
          return;
        case "starting":
          await this.#starting;
          continue;
        case "stopping":
          await this.#stopping;
          continue;
        case "suspended":
          throw new PluginCallError(`${this.id} is suspended after repeated crashes`, { category: "plugin_error", code: "plugin_suspended" });
        case "crashed": {
          const wait = this.#notBefore - Date.now();
          if (wait > 0) {
            try {
              await delay(wait, undefined, { signal });
            } catch {
              throw new PluginCallError(`starting ${this.id} was cancelled`, { category: "cancelled" });
            }
          }
          if (this.#state === "crashed") this.#setState("stopped", "restart");
          continue;
        }
        default:
          this.#starting = this.#start();
          try {
            await this.#starting;
          } finally {
            this.#starting = null;
          }
          return;
      }
    }
  }

  /** Stops the plugin: `shutdown`, `exit`, then the process tree is killed if it is still running. */
  async stop({ reason = "stopped" } = {}) {
    clearTimeout(this.#idleTimer);
    if (this.#state === "starting") await this.#starting?.catch(() => {});
    if (this.#state === "stopping") return this.#stopping;
    if (this.#state !== "ready") return;
    this.#setState("stopping", reason);
    this.#stopping = (async () => {
      const connection = this.#connection;
      try {
        await connection.request("shutdown", null, { timeoutMs: this.#timing.shutdownTimeoutMs });
        connection.notify("exit", null);
      } catch {
        // A plugin that cannot shut down cleanly is killed below.
      }
      const exited = await Promise.race([this.#exited.then(() => true), delay(this.#timing.shutdownTimeoutMs).then(() => false)]);
      if (!exited) {
        await killTree(this.#child);
        await this.#exited;
      }
    })();
    try {
      await this.#stopping;
    } finally {
      this.#stopping = null;
    }
  }

  /** Lets a suspended plugin start again, for example after the user re-enables it. */
  resume() {
    this.#crashes = [];
    if (this.#state === "suspended" || this.#state === "crashed") this.#setState("stopped", "resumed");
  }

  #setState(state, reason) {
    this.#state = state;
    this.emit("state", { state, reason });
  }

  #log(level, event, fields = {}) {
    this.#options.log?.(level, event, { pluginId: this.id, ...fields });
  }

  #touch() {
    this.#lastUsedAt = Date.now();
    this.#lastUse = ++useSequence;
    clearTimeout(this.#idleTimer);
    if (this.#inFlight === 0 && this.#state === "ready" && this.#timing.idleMs > 0) {
      this.#idleTimer = setTimeout(() => {
        if (this.#inFlight === 0) this.stop({ reason: "idle" }).catch(() => {});
      }, this.#timing.idleMs);
      this.#idleTimer.unref?.();
    }
  }

  async #start() {
    this.#setState("starting", "start");
    this.#killReason = null;
    this.#stderrTail = [];
    const { command, args } = pluginCommand(this.#descriptor, this.#options.runtimes);
    const paths = this.#descriptor.paths;
    let child;
    try {
      child = spawn(command, args, {
        cwd: paths.scratch,
        env: pluginEnvironment({ pluginId: this.id, paths, extra: this.#options.extraEnv?.(this.#descriptor) }),
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });
    } catch (error) {
      this.#crashed("spawn_failed", error.message);
      throw new PluginCallError(`could not start ${this.id}: ${error.message}`, { category: "plugin_error", code: "spawn_failed" });
    }
    this.#child = child;
    let spawnError = null;
    this.#exited = new Promise((done) => {
      child.on("error", (error) => {
        spawnError = error;
        done({ code: null, signal: null });
      });
      child.on("exit", (code, signal) => done({ code, signal }));
    });
    this.#captureStderr(child);

    const connection = new PppConnection({
      input: child.stdout,
      output: child.stdin,
      maxLineBytes: this.#options.maxLineBytes ?? PPP_MAX_LINE_BYTES,
      cancelWithinMs: this.#timing.cancelWithinMs,
      validate: this.#options.validateMessages ?? null,
      closeOnEnd: false,
    });
    this.#connection = connection;
    connection.on("protocolError", ({ reason, detail }) => {
      this.#log("error", "plugin.protocol_error", { reason, detail });
      this.#kill("protocol_error");
    });
    connection.on("cancelTimeout", ({ method }) => this.#log("warn", "plugin.cancel_timeout", { method }));
    connection.on("inputEnd", () => {
      // Output usually ends just before a crashing process exits. A plugin that
      // closes its output and keeps running cannot be talked to again.
      const grace = setTimeout(() => {
        if (this.#child === child && child.exitCode === null && child.signalCode === null) this.#kill("output_closed");
      }, OUTPUT_CLOSED_GRACE_MS);
      grace.unref?.();
    });
    this.#options.bindKernel?.(connection, this);
    this.emit("connection", connection);

    this.#exited.then(({ code, signal }) => {
      // A kill for a fault is a crash even when a stop was requested meanwhile.
      const expected = this.#state === "stopping" && !this.#killReason;
      const reason = spawnError ? "spawn_failed" : this.#killReason ?? `exit_${code ?? signal}`;
      connection.close(new PluginCallError(
        expected ? `${this.id} stopped` : `${this.id} exited unexpectedly (${reason})`,
        { category: "plugin_error", code: expected ? "plugin_stopped" : this.#killReason ?? "plugin_crashed" },
      ));
      this.#connection = null;
      this.#child = null;
      clearTimeout(this.#idleTimer);
      if (expected) {
        this.#setState("stopped", "stopped");
        this.#log("info", "plugin.stopped", { code, signal });
      } else {
        this.#crashed(reason, spawnError?.message ?? this.#stderrTail.slice(-5).join("\n"));
      }
    });

    const timer = setTimeout(() => this.#kill("initialize_timeout"), this.#timing.initializeTimeoutMs);
    try {
      const result = await connection.request("initialize", {
        protocolVersion: PPP_PROTOCOL_VERSION,
        kernelVersion: this.#options.kernelVersion ?? "0.0.0",
        permissions: this.#descriptor.permissions ?? {},
        locale: this.#options.locale ?? "en",
        paths,
        config: this.#descriptor.config ?? {},
      });
      const major = String(result?.protocolVersion ?? "").split(".")[0];
      if (major !== PPP_PROTOCOL_VERSION.split(".")[0]) {
        throw new PluginCallError(`${this.id} speaks PPP ${result?.protocolVersion ?? "(none)"}, the kernel speaks ${PPP_PROTOCOL_VERSION}`, { category: "unsupported", code: "protocol_version" });
      }
      this.#initializeResult = result;
      connection.notify("initialized", null);
      this.#setState("ready", "initialized");
      this.#log("info", "plugin.started", { pid: child.pid });
      this.#touch();
    } catch (error) {
      const versionMismatch = error instanceof PluginCallError && error.data.code === "protocol_version";
      // A plugin that refused initialize is still running; stop it before reporting.
      this.#kill(versionMismatch ? "protocol_version" : "initialize_failed");
      await this.#exited;
      if (versionMismatch) throw error;
      throw new PluginCallError(`${this.id} did not start: ${this.#killReason ?? error.message}`, {
        category: "plugin_error",
        code: spawnError ? "spawn_failed" : this.#killReason ?? "initialize_failed",
      });
    } finally {
      clearTimeout(timer);
    }
  }

  #kill(reason) {
    if (!this.#child) return;
    this.#killReason ??= reason;
    killTree(this.#child).catch(() => {});
  }

  #crashed(reason, detail) {
    const now = Date.now();
    this.#crashes = this.#crashes.filter((time) => now - time < this.#timing.restartWindowMs);
    this.#crashes.push(now);
    if (this.#crashes.length > this.#timing.maxRestarts) {
      this.#setState("suspended", reason);
      this.#log("error", "plugin.suspended", { reason, detail, crashes: this.#crashes.length });
      this.emit("suspended", { reason });
      return;
    }
    const backoff = Math.min(this.#timing.backoffMaxMs, this.#timing.backoffBaseMs * 2 ** (this.#crashes.length - 1));
    this.#notBefore = now + backoff;
    this.#setState("crashed", reason);
    this.#log("error", "plugin.crashed", { reason, detail, restartInMs: backoff });
    this.emit("crashed", { reason, restartAt: this.#notBefore });
  }

  #captureStderr(child) {
    let pending = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (text) => {
      pending += text;
      let newline = pending.indexOf("\n");
      while (newline !== -1) {
        this.#stderrLine(pending.slice(0, newline).replace(/\r$/, ""));
        pending = pending.slice(newline + 1);
        newline = pending.indexOf("\n");
      }
      if (pending.length > STDERR_LINE_BYTES) {
        this.#stderrLine(pending);
        pending = "";
      }
    });
    child.stderr.on("end", () => {
      if (pending) this.#stderrLine(pending);
    });
  }

  #stderrLine(line) {
    const text = line.length > STDERR_LINE_BYTES ? `${line.slice(0, STDERR_LINE_BYTES)}…` : line;
    this.#stderrTail.push(text);
    if (this.#stderrTail.length > STDERR_TAIL_LINES) this.#stderrTail.shift();
    this.emit("stderr", text);
    this.#log("info", "plugin.stderr", { line: text });
  }
}
