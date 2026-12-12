// Plugin tools in the MCP server (design §11.1). The tools that installed
// plugins contribute come from the Kernel API's `/v2/tools`, read with the MCP
// principal's token, and stay current through `tools.changed` on `/v2/events`.
// A call goes to `POST /v2/tools/{name}/call`, which starts the plugin when it
// is not running.
//
// The token is the one the service writes for MCP clients when it listens:
// `<kernel dir>/tokens/<port>/mcp.token` (service-runtime/kernel-api). It is
// read again after a 401, since it rotates when the service restarts. Without
// it, or with a service that has no plugin host, the server simply lists no
// plugin tools.
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fromJsonSchema } from "@modelcontextprotocol/server";
import { isLoopbackUrl, serviceUrl } from "./config.mjs";
import { runTool } from "./tools/common.mjs";
import { AppError, isPlainObject } from "./util.mjs";

/** Tool names every client accepts. */
const CLIENT_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;
/** Kernel tool prefixes (design §11.1); a plugin tool never takes one. */
const KERNEL_PREFIXES = ["panoon_", "panoone_", "metadata_"];
const CALL_TIMEOUT_MS = 30 * 60 * 1000;
const RETRY_MIN_MS = 1000;
const RETRY_MAX_MS = 30_000;

/**
 * The MCP name of a plugin tool: `fake.echo` becomes `fake__echo`, the
 * `<namespace>__<tool>` form, since some clients refuse dots. Null when the
 * result is not a name every client accepts.
 */
export function mcpToolName(name) {
  if (typeof name !== "string") return null;
  const mapped = name.replaceAll(".", "__");
  return CLIENT_TOOL_NAME.test(mapped) ? mapped : null;
}

/** The user's kernel directory, as the service resolves it (service-runtime/kernel-api/kernel-api.js). */
export function kernelDir(env = process.env, platform = process.platform) {
  if (env.PANOONE_KERNEL_DIR) return env.PANOONE_KERNEL_DIR;
  if (platform === "win32") return join(env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "PanoOne", "kernel");
  if (platform === "darwin") return join(homedir(), "Library", "Application Support", "PanoOne", "kernel");
  return join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "panoone", "kernel");
}

/** The MCP token file of the service at `base`. */
export function mcpTokenPath(base, env = process.env, platform = process.platform) {
  const url = new URL(base);
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return join(kernelDir(env, platform), "tokens", port, "mcp.token");
}

const STATUS_CODES = { 400: "INVALID_INPUT", 401: "UNAUTHORIZED", 403: "UNAUTHORIZED", 404: "NOT_FOUND", 409: "CONFLICT", 429: "RATE_LIMITED", 499: "CANCELLED", 501: "UNSUPPORTED", 503: "SERVICE_UNAVAILABLE", 504: "TIMEOUT" };

function stderrLog(level, message) {
  if (level !== "debug") process.stderr.write(`[panoon-mcp] ${message}\n`);
}

function delay(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/**
 * The plugin tools of one service, shared by every MCP server instance of the
 * process. Emits `change` when the list changes.
 */
export class PluginToolCatalog extends EventEmitter {
  #base;
  #env;
  #fetch;
  #reserved;
  #log;
  #tools = new Map();
  #signature = "[]";
  #token = null;
  #started = null;
  #closed = false;
  #stream = null;
  #skipped = new Set();

  constructor({ base = serviceUrl, env = process.env, fetchImpl = globalThis.fetch, reserved = [], log = stderrLog } = {}) {
    super();
    this.#base = base.replace(/\/$/, "");
    this.#env = env;
    this.#fetch = fetchImpl;
    this.#reserved = new Set(reserved);
    this.#log = log;
  }

  /** `Map<mcpName, {name, mcpName, pluginId, origin, description, inputSchema, signature}>`. */
  get tools() {
    return this.#tools;
  }

  /**
   * Reads the tool list and keeps it current. Resolves after the first read,
   * whatever it found.
   */
  start() {
    this.#started ??= (async () => {
      const ok = await this.refresh();
      void this.#follow(ok);
    })();
    return this.#started;
  }

  close() {
    this.#closed = true;
    this.#stream?.abort();
    this.removeAllListeners();
  }

  /** Reads `/v2/tools` again. Returns false when the service or its token is not available. */
  async refresh() {
    let body;
    try {
      body = await this.#request("GET", "/v2/tools");
    } catch (error) {
      this.#log("debug", `plugin tools unavailable: ${error.message}`);
      this.#replace([]);
      return false;
    }
    this.#replace(Array.isArray(body?.tools) ? body.tools : []);
    return true;
  }

  /** Calls a plugin tool by its MCP name; returns the plugin's `CallToolResult`. */
  async call(mcpName, args, signal) {
    const tool = this.#tools.get(mcpName);
    if (!tool) throw new AppError(`${mcpName} is not a plugin tool.`, "NOT_FOUND", 404);
    const result = await this.#request("POST", `/v2/tools/${encodeURIComponent(tool.name)}/call`, { arguments: args ?? {} }, { signal, timeoutMs: CALL_TIMEOUT_MS });
    if (!isPlainObject(result)) throw new AppError(`${tool.name} returned no result.`, "UPSTREAM_ERROR", 502);
    if (Array.isArray(result.content)) return result;
    return { ...result, content: [{ type: "text", text: JSON.stringify(result.structuredContent ?? {}, null, 2) }] };
  }

  listSources(signal) {
    return this.#request("GET", "/v2/sources", undefined, { signal });
  }

  describeSource(namespace, signal) {
    return this.#request("GET", `/v2/sources/${encodeURIComponent(namespace)}`, undefined, { signal });
  }

  discoverSource(namespace, input, signal) {
    return this.#request("POST", `/v2/sources/${encodeURIComponent(namespace)}/discover`, input, { signal, timeoutMs: CALL_TIMEOUT_MS });
  }

  discoveryJobs(taskId, signal) {
    const path = taskId ? `/v2/discovery/jobs/${encodeURIComponent(taskId)}` : "/v2/discovery/jobs";
    return this.#request("GET", path, undefined, { signal });
  }

  lookupSource(namespace, input, signal) {
    return this.#request("POST", `/v2/sources/${encodeURIComponent(namespace)}/lookup`, input, { signal, timeoutMs: CALL_TIMEOUT_MS });
  }

  acquireProject(projectId, input, signal) {
    return this.#request("POST", `/v2/projects/${encodeURIComponent(projectId)}/acquisitions`, input, { signal });
  }

  acquisitionTasks(taskId, signal) {
    const path = taskId ? `/v2/tasks/${encodeURIComponent(taskId)}` : "/v2/tasks";
    return this.#request("GET", path, undefined, { signal });
  }

  #replace(list) {
    const next = new Map();
    for (const tool of list) {
      const mcpName = mcpToolName(tool?.name);
      const problem = !mcpName ? "its name cannot be an MCP tool name"
        : this.#reserved.has(mcpName) || KERNEL_PREFIXES.some((prefix) => mcpName.startsWith(prefix)) ? "its name is reserved for PanoOne's own tools"
          : next.has(mcpName) ? `another plugin tool is also named ${mcpName}`
            : !isPlainObject(tool.inputSchema ?? { type: "object" }) || (tool.inputSchema?.type ?? "object") !== "object" ? "its input schema is not an object schema"
              : null;
      if (problem) {
        const key = `${tool?.pluginId}:${tool?.name}`;
        if (!this.#skipped.has(key)) {
          this.#skipped.add(key);
          this.#log("warn", `plugin tool ${JSON.stringify(tool?.name)} of ${tool?.pluginId} is left out: ${problem}`);
        }
        continue;
      }
      const entry = {
        name: tool.name,
        mcpName,
        pluginId: String(tool.pluginId ?? ""),
        origin: tool.origin ?? "declared",
        description: typeof tool.description === "string" ? tool.description : "",
        inputSchema: tool.inputSchema ?? { type: "object" },
      };
      entry.signature = JSON.stringify([entry.name, entry.pluginId, entry.description, entry.inputSchema]);
      next.set(mcpName, entry);
    }
    const signature = JSON.stringify([...next.values()].map((tool) => tool.signature).sort());
    this.#tools = next;
    if (signature !== this.#signature) {
      this.#signature = signature;
      this.emit("change");
    }
  }

  /** Follows `/v2/events`, reading the list again on `tools.changed` and after every reconnect. */
  async #follow(connected) {
    let wait = RETRY_MIN_MS;
    while (!this.#closed) {
      if (!connected) {
        await delay(wait);
        wait = Math.min(wait * 2, RETRY_MAX_MS);
        if (this.#closed) return;
        connected = await this.refresh();
        if (!connected) continue;
      }
      wait = RETRY_MIN_MS;
      try {
        await this.#listen();
      } catch (error) {
        if (this.#closed) return;
        this.#log("debug", `plugin tool events stopped: ${error.message}`);
      }
      connected = false;
    }
  }

  async #listen() {
    const token = await this.#currentToken();
    if (!token) throw new Error("no MCP token");
    this.#stream = new AbortController();
    const response = await this.#fetch(`${this.#base}/v2/events`, {
      headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
      redirect: "error",
      signal: this.#stream.signal,
    });
    if (!response.ok || !response.body) {
      if (response.status === 401) this.#token = null;
      throw new Error(`HTTP ${response.status}`);
    }
    // Events sent while the stream was opening are covered by reading the list once more.
    await this.refresh();
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true }).replaceAll("\r\n", "\n");
      for (let end = buffer.indexOf("\n\n"); end !== -1; end = buffer.indexOf("\n\n")) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (/^event: tools\.changed$/m.test(frame)) await this.refresh();
      }
    }
  }

  async #currentToken({ reread = false } = {}) {
    if (!isLoopbackUrl(this.#base)) return null;
    if (this.#token && !reread) return this.#token;
    try {
      this.#token = (await readFile(mcpTokenPath(this.#base, this.#env), "utf8")).trim() || null;
    } catch {
      this.#token = null;
    }
    return this.#token;
  }

  async #request(method, path, body, { signal, timeoutMs = 15_000 } = {}) {
    for (let attempt = 0; ; attempt += 1) {
      const token = await this.#currentToken({ reread: attempt > 0 });
      if (!token) throw new AppError("PanoOne has not written an MCP token for this service; is it running?", "SERVICE_UNAVAILABLE", 503, { retryable: true });
      const abort = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
      let response;
      try {
        response = await this.#fetch(`${this.#base}${path}`, {
          method,
          headers: { authorization: `Bearer ${token}`, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
          body: body ? JSON.stringify(body) : undefined,
          redirect: "error",
          signal: abort,
        });
      } catch (error) {
        if (signal?.aborted) throw new AppError("请求已取消。", "CANCELLED", 499);
        if (abort.aborted) throw new AppError("服务请求超时。", "TIMEOUT", 504, { retryable: true });
        throw new AppError(`无法连接服务：${error?.message || error}`, "SERVICE_UNAVAILABLE", 502, { retryable: true });
      }
      const text = await response.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = { error: { message: text } }; }
      if (response.ok) return data;
      if (response.status === 401 && attempt === 0) continue;
      const error = data?.error ?? {};
      const code = STATUS_CODES[response.status] ?? "UPSTREAM_ERROR";
      throw new AppError(error.message || `HTTP ${response.status}`, code, response.status, {
        retryable: ["RATE_LIMITED", "SERVICE_UNAVAILABLE", "TIMEOUT"].includes(code),
        ...(error.retryAfterMs ? { retryAfterMs: error.retryAfterMs } : {}),
        data: { pluginError: { code: error.code ?? null, category: error.category ?? null } },
      });
    }
  }
}

/**
 * Registers the catalog's tools on one MCP server and keeps them in step; the
 * SDK sends `notifications/tools/list_changed` for each change.
 */
export function attachPluginTools(server, catalog) {
  const registered = new Map();
  const sync = () => {
    const current = catalog.tools;
    for (const [name, entry] of registered) {
      if (current.get(name)?.signature === entry.signature) continue;
      entry.handle.remove();
      registered.delete(name);
    }
    for (const [name, tool] of current) {
      if (registered.has(name)) continue;
      let inputSchema;
      try {
        inputSchema = fromJsonSchema(tool.inputSchema);
      } catch {
        continue;
      }
      const handle = server.registerTool(name, {
        description: tool.description ? `${tool.description} (PanoOne plugin ${tool.pluginId})` : `A tool of the PanoOne plugin ${tool.pluginId}.`,
        inputSchema,
        _meta: { "panoone/pluginId": tool.pluginId, "panoone/tool": tool.name },
      }, (args, ctx) => runTool(name, args, ctx, () => catalog.call(name, args, ctx?.mcpReq?.signal)));
      registered.set(name, { signature: tool.signature, handle });
    }
  };
  sync();
  catalog.on("change", sync);
  const close = server.close.bind(server);
  server.close = async () => {
    catalog.off("change", sync);
    return close();
  };
  return sync;
}
