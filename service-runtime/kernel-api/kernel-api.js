// Kernel API v2 (design §5.4, §5.5): the routes M1 serves, with principals,
// scopes and the Host and Origin checks. /v1 routes are untouched.
//
//   GET  /v2/status                       no token
//   POST /v2/session {code}               browser one-time code → HttpOnly session cookie
//   POST /v2/tokens {kind}                tokens.issue: an MCP token, or a browser code
//   GET  /v2/credentials/{namespace}/{id} read: presence only
//   PUT  /v2/credentials/{namespace}/{id} credentials.write: set a value or clear it
//   POST /v2/credentials/{namespace}/{id}/check read: test the configured value using the source plugin
//   GET  /v2/approvals[?state=]           read
//   POST /v2/approvals                    approvals.request
//   GET  /v2/approvals/{id}               read
//   POST /v2/approvals/{id}/approve|deny  approve
//   GET  /v2/approvals/recorded           read: approvals kept across requests (module.load per SHA-256)
//   DELETE /v2/approvals/recorded/{action}/{sha256}  approve: withdraw one; the next request asks again
//   GET  /v2/policy                       read: approvals.yml against the policy in force, as a diff
//   POST /v2/policy/reload {digest}       policy.reload
//   GET  /v2/events                       read: server-sent approval, policy and plugin install events
//   GET  /v2/plugins                      read: bundled and separately installed plugins with their runtime state
//   POST /v2/plugins/installs {source, proxyUrl?}    plugins.manage or approvals.request; proxy override requires plugins.manage
//   GET  /v2/plugins/installs[/{id}]      read
//   POST /v2/plugins/installs/{id}/accept approve: a person accepted the install warning (§11.4, §16.2)
//   POST /v2/plugins/installs/{id}/reject plugins.manage or approvals.request
//   POST /v2/plugins/{id}/enable          plugins.manage
//   POST /v2/plugins/{id}/disable {mode}  plugins.manage: drains the plugin; mode "finish" (default) or "pause"
//   DELETE /v2/plugins/{id}[?version=]    plugins.manage: drains the plugin, then removes it
//   GET  /v2/tools                        read: the tools plugins contribute (§11.1)
//   POST /v2/tools/{name}/call {arguments} plugins.tools: `tool.call` on the plugin that provides it
//   GET  /v2/sources                       read: resolved sources and capabilities
//   GET  /v2/postprocessors                read: available post-processors and their plugins
//   GET  /v2/sources/{namespace}           read: fields, settings schemas, and terms
//   POST /v2/sources/{namespace}/parse-ids {text} (up to 4 MiB)
//                                         plugins.tools: extract source IDs from text
//   POST /v2/sources/{namespace}/estimate {region, settings}
//                                         plugins.tools: preview the source's collection plan
//   POST /v2/sources/{namespace}/discover {region, settings, project}
//                                         plugins.tools (for now): `source.discover` on the plugin that
//                                         provides the source, then imports its records into the project
//                                         (`{workspaceDir}` or `{parentDir, name}`) with the data engine
//                                         background: true starts a discovery job instead of waiting
//   GET  /v2/discovery/jobs[/{id}]         discovery: list or inspect background discovery
//   POST /v2/discovery/jobs/{id}/cancel   discovery: cancel background discovery
//   POST /v2/sources/{namespace}/lookup {ids, project}
//                                         plugins.tools: import records resolved from source IDs
import { createWriteStream, readFileSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { finished } from "node:stream/promises";

import { InstallError } from "../plugins/plugin-installer.js";
import { DRAIN_MODES } from "../plugins/plugin-service.js";
import { openDiscoveryCheckpoint } from "../plugins/discovery-checkpoint.js";
import { validateCollectionProxy } from "../network-proxy.js";
import { PluginCallError } from "../plugins/ppp-connection.js";
import { ApprovalBroker, ApprovalError } from "./approval-broker.js";
import { hasScope, PrincipalRegistry, writeTokenFile } from "./principals.js";

export const KERNEL_API_VERSION = 2;
const SESSION_COOKIE = "panoone_session";
const MAX_BODY_BYTES = 64 * 1024;
// A standalone acquisition lists its IDs in the body (up to 20,000, project-acquisition.js).
const MAX_ACQUISITION_BODY_BYTES = 4 * 1024 * 1024;
// ID text to parse: a JSON document goes to the plugin whole (PPP messages take 8 MiB).
const MAX_ID_TEXT_BODY_BYTES = 4 * 1024 * 1024;
const LOOPBACK_ADDRESSES = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);
// HTTP statuses for plugin call failures, by failure category (design §8.6); the rest are 502.
const PLUGIN_ERROR_STATUS = Object.freeze({
  not_found: 404,
  invalid_data: 400,
  plugin_disabled: 409,
  unsupported: 501,
  rate_limited: 429,
  timeout: 504,
  cancelled: 499,
});

/** The user's config directory, which holds approvals.yml. */
export function defaultConfigDir(env = process.env, platform = process.platform) {
  if (env.PANOONE_CONFIG_DIR) return env.PANOONE_CONFIG_DIR;
  if (platform === "win32") return join(env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "PanoOne");
  if (platform === "darwin") return join(homedir(), "Library", "Application Support", "PanoOne");
  return join(env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "panoone");
}

/**
 * The user's kernel directory: recorded approvals, and the token files of each
 * running service. It is per user, not per service, so every launcher (desktop,
 * standalone service, MCP host) shares the approvals and `panoone-tui` finds
 * the tokens. `panoone-tui` resolves the same path (src-tauri/src/kernel_api.rs).
 */
export function defaultKernelDir(env = process.env, platform = process.platform) {
  if (env.PANOONE_KERNEL_DIR) return env.PANOONE_KERNEL_DIR;
  if (platform === "win32") return join(env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "PanoOne", "kernel");
  if (platform === "darwin") return join(homedir(), "Library", "Application Support", "PanoOne", "kernel");
  return join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "panoone", "kernel");
}

/** The token files of the service listening on `port`. */
export function tokenFilePaths(kernelDir, port) {
  const dir = join(kernelDir, "tokens", String(port));
  return { cli: join(dir, "cli.token"), mcp: join(dir, "mcp.token") };
}

/**
 * The Kernel API's state for one service run: principals, the approval broker
 * and the token files. Tokens rotate at every start; the desktop shell's token
 * comes from its environment. Without `kernelDir` nothing is written: approvals
 * live in memory and there are no token files.
 */
export function createKernelService({ kernelDir = null, configDir = defaultConfigDir(), desktopToken, registerSecret, now } = {}) {
  const principals = new PrincipalRegistry({ registerSecret, now });
  const broker = new ApprovalBroker({ stateFile: kernelDir ? join(kernelDir, "approvals-state.json") : undefined, policyFile: join(configDir, "approvals.yml"), now });
  if (desktopToken) principals.issue("desktop", { token: desktopToken, label: "desktop" });
  const cli = principals.issue("cli", { label: "panoone-tui" });
  // A `panoone mcp` started by an agent host on its own reads this file, never the CLI one.
  const mcp = principals.issue("mcp", { label: "panoone mcp" });
  let written = null;
  return {
    principals,
    broker,
    kernelDir,
    configDir,
    tokens: { cli: cli.token, mcp: mcp.token },
    get tokenFiles() {
      return written;
    },
    /** Writes the CLI and MCP token files for the port the service listens on. */
    writeTokenFiles(port) {
      if (!kernelDir) return null;
      const paths = tokenFilePaths(kernelDir, port);
      writeTokenFile(paths.cli, cli.token);
      writeTokenFile(paths.mcp, mcp.token);
      written = paths;
      return paths;
    },
    /** Removes this run's token files, unless a newer service has replaced them. */
    removeTokenFiles() {
      if (!written) return;
      for (const [kind, path] of Object.entries(written)) {
        try {
          if (readFileSync(path, "utf8").trim() === (kind === "cli" ? cli.token : mcp.token)) rmSync(path, { force: true });
        } catch {
          // Already gone.
        }
      }
      written = null;
    },
  };
}

function cookieToken(header) {
  for (const part of String(header ?? "").split(";")) {
    const [name, ...value] = part.trim().split("=");
    if (name === SESSION_COOKIE) return value.join("=");
  }
  return null;
}

async function readBody(request, limit = MAX_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new ApprovalError("the request body is too large", "body_too_large", 413);
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new ApprovalError("the request body is not JSON", "invalid_json");
  }
}

/**
 * Builds the /v2 handler. `handle(request, response, url)` returns false for
 * paths outside /v2, so the caller can fall through to /v1.
 *
 * @param options.kernel `createKernelService()` result.
 * @param options.allowedOrigins The UI origins that may call with an Origin header.
 * @param options.version The service version string.
 * @param options.installer A PluginInstaller, or null when the service has no plugin directory.
 * @param options.plugins The service's PluginService, or null; it runs the installed plugins.
 * @param options.metadata The service's metadata manager, or null; it imports discovered records.
 * @param options.credentials Credential stores keyed by namespace and ID.
 */
export function createKernelApi({ kernel, autoRemote = null, installer = null, plugins = null, metadata = null, acquisitions = null, nodePairing = null, credentials = new Map(), allowedOrigins = new Set(), version = "dev", corsHeaders = () => ({}) }) {
  const { principals, broker } = kernel;
  const streams = new Set();

  const send = (response, status, body, headers = {}) => {
    const data = JSON.stringify(body);
    response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...corsHeaders(response), ...headers });
    response.end(data);
  };
  const fail = (response, status, code, message) => send(response, status, { error: { code, message } });

  const broadcast = (event, data) => {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const stream of streams) stream.write(frame);
  };
  broker.on("approval", (event) => broadcast(event.type, event.approval));
  broker.on("policy", (event) => broadcast(event.type, { policy: event.policy, diff: event.diff }));
  installer?.on("install", (event) => broadcast(event.type.startsWith("plugin.") ? event.type : `plugin.${event.type}`, event.install ?? event.plugin));
  plugins?.on("status", (status) => broadcast("plugin.status", status));
  // One event per change of the tool list, however many tools a plugin registers or releases at once.
  let toolsChanged = false;
  plugins?.on("contributions", ({ point }) => {
    if (point !== "tools" || toolsChanged) return;
    toolsChanged = true;
    setImmediate(() => {
      toolsChanged = false;
      broadcast("tools.changed", {});
    });
  });

  /** Loopback only, a loopback Host (DNS rebinding), and a known Origin when there is one. */
  const checkTransport = (request) => {
    if (!LOOPBACK_ADDRESSES.has(String(request.socket.remoteAddress ?? ""))) return ["lan_not_allowed", "the /v2 API answers loopback callers only"];
    const host = String(request.headers.host ?? "");
    const name = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0];
    const port = host.startsWith("[") ? host.slice(host.indexOf("]") + 2) : host.split(":")[1];
    if (!LOOPBACK_HOSTS.has(name.toLowerCase()) || (port && Number(port) !== request.socket.localPort)) return ["host_forbidden", "the Host header must name this loopback service"];
    const origin = request.headers.origin;
    if (origin !== undefined && !allowedOrigins.has(origin)) return ["origin_forbidden", "this Origin may not call the Kernel API"];
    return null;
  };

  const authenticate = (request) => {
    const header = String(request.headers.authorization ?? "");
    if (header.startsWith("Bearer ")) return principals.authenticate(header.slice(7).trim());
    const cookie = cookieToken(request.headers.cookie);
    // A session cookie counts only from the UI's own origin.
    if (cookie && allowedOrigins.has(request.headers.origin)) return principals.authenticate(cookie);
    return null;
  };

  const allowed = (response, principal, scope) => {
    if (!principal) {
      fail(response, 401, "unauthenticated", "this route needs a principal token");
      return false;
    }
    if (!hasScope(principal, scope)) {
      fail(response, 403, "scope_missing", `this route needs the ${scope} scope`);
      return false;
    }
    return true;
  };

  const events = (request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive", ...corsHeaders(response) });
    response.write(": panoone kernel events\n\n");
    streams.add(response);
    const heartbeat = setInterval(() => response.write(": heartbeat\n\n"), 25_000);
    heartbeat.unref?.();
    const close = () => {
      clearInterval(heartbeat);
      streams.delete(response);
    };
    request.on("close", close);
    response.on("close", close);
  };

  /** A principal that may ask for installs: people (plugins.manage) and MCP clients (approvals.request). */
  const requester = (response, principal) => {
    if (principal && (hasScope(principal, "plugins.manage") || hasScope(principal, "approvals.request"))) return true;
    return allowed(response, principal, "plugins.manage");
  };

  async function pluginRoutes(request, response, url, principal) {
    const { pathname } = url;
    const method = request.method;
    if (!installer) return fail(response, 503, "plugins_unavailable", "this service has no plugin directory");
    if (method === "GET" && pathname === "/v2/plugins") {
      if (!allowed(response, principal, "read")) return undefined;
      if (!plugins) return send(response, 200, { plugins: await installer.list() });
      await plugins.ready;
      return send(response, 200, { plugins: await plugins.list(), warnings: plugins.warnings });
    }
    if (method === "GET" && pathname === "/v2/plugins/installs") {
      if (!allowed(response, principal, "read")) return undefined;
      return send(response, 200, { installs: await installer.pendingInstalls({ state: url.searchParams.get("state") ?? undefined }) });
    }
    if (method === "POST" && pathname === "/v2/plugins/installs") {
      if (!requester(response, principal)) return undefined;
      const { source, proxyUrl } = await readBody(request);
      if (proxyUrl !== undefined && !allowed(response, principal, "plugins.manage")) return undefined;
      return send(response, 201, await installer.request(source, { kind: principal.kind, label: principal.label }, { proxyUrl }));
    }
    const install = /^\/v2\/plugins\/installs\/([0-9a-f-]{36})(?:\/(accept|reject))?$/.exec(pathname);
    if (install && method === "GET" && !install[2]) {
      if (!allowed(response, principal, "read")) return undefined;
      const view = await installer.get(install[1]);
      return view ? send(response, 200, view) : fail(response, 404, "not_found", "no such install");
    }
    if (install && method === "POST" && install[2] === "accept") {
      // Only a person accepts an install warning; MCP principals lack `approve`.
      if (!allowed(response, principal, "approve")) return undefined;
      const accepted = await installer.accept(install[1], { decidedBy: principal.kind });
      // The plugin resolves before the answer, so the next /v2/plugins shows its state.
      await plugins?.reload();
      return send(response, 200, accepted);
    }
    if (install && method === "POST" && install[2] === "reject") {
      if (!requester(response, principal)) return undefined;
      return send(response, 200, await installer.reject(install[1], { decidedBy: principal.kind }));
    }
    const plugin = /^\/v2\/plugins\/([a-z0-9][a-z0-9.-]*)$/.exec(pathname);
    if (plugin && method === "DELETE") {
      if (!allowed(response, principal, "plugins.manage")) return undefined;
      const version = url.searchParams.get("version") || null;
      return send(response, 200, await (plugins ? plugins.uninstall(plugin[1], version) : installer.uninstall(plugin[1], version)));
    }
    const toggle = /^\/v2\/plugins\/([a-z0-9][a-z0-9.-]*)\/(enable|disable)$/.exec(pathname);
    if (method === "GET" && pathname === "/v2/plugins/panoone.autoremote/transfers") {
      if (!allowed(response, principal, "plugins.manage")) return undefined;
      return send(response, 200, autoRemote?.status() ?? { pending: 0, completed: 0, error: null });
    }
    const settings = /^\/v2\/plugins\/([a-z0-9][a-z0-9.-]*)\/settings$/.exec(pathname);
    if (settings && (method === "GET" || method === "POST")) {
      if (!allowed(response, principal, "plugins.manage")) return undefined;
      if (!plugins) return fail(response, 503, "plugins_unavailable", "this service does not run plugins");
      const view = method === "GET" ? await plugins.settings(settings[1]) : await plugins.saveSettings(settings[1], await readBody(request));
      return send(response, 200, view);
    }
    if (toggle && method === "POST") {
      if (!allowed(response, principal, "plugins.manage")) return undefined;
      if (!plugins) return fail(response, 503, "plugins_unavailable", "this service does not run plugins");
      const { mode = "finish" } = await readBody(request);
      if (!DRAIN_MODES.includes(mode)) return fail(response, 400, "invalid_mode", `mode must be ${DRAIN_MODES.join(" or ")}`);
      return send(response, 200, { plugins: await plugins.setEnabled(toggle[1], toggle[2] === "enable", { mode }) });
    }
    return fail(response, 404, "not_found", `no route ${method} ${pathname}`);
  }

  async function tools(request, response, url, principal) {
    const { pathname } = url;
    const method = request.method;
    if (method === "GET" && pathname === "/v2/tools") {
      if (!allowed(response, principal, "read")) return undefined;
      if (!plugins) return fail(response, 503, "plugins_unavailable", "this service does not run plugins");
      await plugins.ready;
      return send(response, 200, { tools: plugins.tools() });
    }
    const call = /^\/v2\/tools\/([^/]+)\/call$/.exec(pathname);
    if (call && method === "POST") {
      if (!allowed(response, principal, "plugins.tools")) return undefined;
      if (!plugins) return fail(response, 503, "plugins_unavailable", "this service does not run plugins");
      let name;
      try {
        name = decodeURIComponent(call[1]);
      } catch {
        return fail(response, 400, "invalid_name", "the tool name is not valid percent-encoding");
      }
      const body = await readBody(request);
      const args = body.arguments ?? {};
      if (typeof args !== "object" || Array.isArray(args) || args === null) return fail(response, 400, "invalid_arguments", "arguments must be an object");
      // A caller that goes away cancels the call.
      const controller = new AbortController();
      const cancel = () => controller.abort();
      response.on("close", cancel);
      try {
        return send(response, 200, await plugins.callTool(name, args, { signal: controller.signal }));
      } finally {
        response.off("close", cancel);
      }
    }
    return fail(response, 404, "not_found", `no route ${method} ${pathname}`);
  }

  async function sources(request, response, url, principal) {
    const { pathname } = url;
    const method = request.method;
    if (method === "GET") {
      if (!allowed(response, principal, "read")) return undefined;
      if (pathname === "/v2/sources") return send(response, 200, { sources: await plugins?.listSources() ?? [] });
      const detail = /^\/v2\/sources\/([a-z][a-z0-9_-]{0,63})$/.exec(pathname);
      const source = detail ? await plugins?.describeSource(detail[1]) : null;
      return source
        ? send(response, 200, source)
        : fail(response, 404, "source_not_found", "no resolved source has that namespace");
    }
    const collect = /^\/v2\/sources\/([^/]+)\/(discover|lookup|estimate|parse-ids)$/.exec(pathname);
    if (!collect || method !== "POST") return fail(response, 404, "not_found", `no route ${method} ${pathname}`);
    if (!allowed(response, principal, "plugins.tools")) return undefined;
    const [, encodedNamespace, action] = collect;
    const readOnly = action === "estimate" || action === "parse-ids";
    if (!plugins || (!readOnly && !metadata)) return fail(response, 503, "plugins_unavailable", "this service does not run source plugins");
    let namespace;
    try {
      namespace = decodeURIComponent(encodedNamespace);
    } catch {
      return fail(response, 400, "invalid_name", "the source namespace is not valid percent-encoding");
    }
    const lookup = action === "lookup";
    const body = await readBody(request, action === "parse-ids" ? MAX_ID_TEXT_BODY_BYTES
      : action === "discover" || action === "estimate" ? MAX_ACQUISITION_BODY_BYTES : MAX_BODY_BYTES);
    if (readOnly) return readSource(action, namespace, body, response);
    const { project, background, ...params } = body ?? {};
    if (params.network !== undefined) {
      if (!["auto", "direct", "manual"].includes(params.network?.mode)) {
        return fail(response, 400, "invalid_network", "invalid network mode");
      }
      if (params.network.mode === "manual") {
        try {
          const proxy = new URL(validateCollectionProxy(params.network.url));
          if (proxy.username || proxy.password) throw new Error("proxy credentials are not supported");
        } catch (error) {
          return fail(response, 400, "invalid_network", error.message);
        }
      }
    }
    if (!project || typeof project !== "object" || !(project.workspaceDir || (project.parentDir && project.name))) {
      return fail(response, 400, "invalid_project", "project needs workspaceDir, or parentDir and name");
    }
    if (lookup && (!Array.isArray(params.ids) || params.ids.length < 1 || params.ids.length > 500
        || params.ids.some((id) => typeof id !== "string" || id.length > 96 || !/^\S+$/.test(id)))) {
      return fail(response, 400, "invalid_ids", "lookup needs one to 500 nonempty ID strings");
    }
    if (background !== undefined && (lookup || typeof background !== "boolean")) {
      return fail(response, 400, "invalid_discovery_mode", "background is a boolean for source discovery");
    }
    if (background) {
      if (!allowed(response, principal, "discovery")) return undefined;
      try {
        const task = metadata.submitTask("source_discover", ({ signal, onProgress }) =>
          collectIntoProject(namespace, params, project, { signal, onProgress, timeoutMs: 30 * 60 * 1000 }), { persistent: true });
        return send(response, 202, task);
      } catch (error) {
        if (error.status) return fail(response, error.status, "discovery_queue_unavailable", error.message);
        throw error;
      }
    }
    const controller = new AbortController();
    const cancel = () => controller.abort();
    response.on("close", cancel);
    try {
      if (response.destroyed) return;
      const result = await collectIntoProject(namespace, params, project, { lookup, signal: controller.signal });
      if (!controller.signal.aborted) return send(response, 200, result);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error.code === "import_failed") return fail(response, error.status, error.code, error.message);
      throw error;
    } finally {
      response.off("close", cancel);
    }
  }

  async function readSource(action, namespace, body, response) {
    const { region, settings = {}, text } = body ?? {};
    if (action === "parse-ids" && typeof text !== "string") {
      return fail(response, 400, "invalid_id_text", "ID parsing needs a text string");
    }
    if (action === "estimate" && (!region || typeof region !== "object" || Array.isArray(region)
        || !settings || typeof settings !== "object" || Array.isArray(settings))) {
      return fail(response, 400, "invalid_estimate", "estimate needs a GeoJSON region and optional settings object");
    }
    const controller = new AbortController();
    const cancel = () => controller.abort();
    response.on("close", cancel);
    try {
      if (response.destroyed) return;
      const options = { signal: controller.signal };
      const result = action === "estimate"
        ? await plugins.estimate(namespace, { region, settings }, options)
        : await plugins.parseIds(namespace, text, options);
      if (!controller.signal.aborted) return send(response, 200, result);
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      response.off("close", cancel);
    }
  }

  async function collectIntoProject(namespace, { network, ...params }, project, { signal, lookup, onProgress, timeoutMs }) {
    signal.throwIfAborted();
    // Records go to a JSON Lines file as they stream in; the data engine imports it afterwards.
    const dir = await mkdtemp(join(tmpdir(), "panoone-source-import-"));
    const file = join(dir, "records.jsonl");
    const out = createWriteStream(file);
    let count = 0;
    let checkpoint, complete = false;
    const controller = new AbortController();
    const operationSignal = AbortSignal.any([signal, controller.signal]);
    let writeError;
    const written = finished(out, { cleanup: true }).catch((error) => {
      writeError = error;
      controller.abort();
    });
    try {
      operationSignal.throwIfAborted();
      let source;
      const callbacks = {
        network,
        checkpointFor: !lookup && params.region && kernel.kernelDir ? (identity, settings) => {
          checkpoint = openDiscoveryCheckpoint(kernel.kernelDir, identity, project, { region: params.region, settings });
          return checkpoint;
        } : undefined,
        signal: operationSignal,
        onProgress: progress => onProgress?.(count > 0 && progress.records === undefined
          ? { ...progress, records: count } : progress),
        timeoutMs,
        onSource: (value) => { source = value; },
        onRecords: ({ records }) => {
          for (const record of records) out.write(`${JSON.stringify(record)}
`);
          count += records.length;
        },
      };
      const result = lookup
        ? await plugins.lookup(namespace, [...new Set(params.ids)], callbacks)
        : await plugins.discover(namespace, params, callbacks);
      if (writeError) throw writeError;
      operationSignal.throwIfAborted();
      out.end();
      await written;
      if (writeError) throw writeError;
      operationSignal.throwIfAborted();
      const finishedRegion = !lookup && (!result.summary?.completeness || result.summary.completeness === "complete");
      if (!count) {
        complete = finishedRegion;
        return { records: 0, result, workspace: null };
      }
      const { workspaceDir, parentDir, name, batchName } = project;
      onProgress?.({ stage: "importing", records: count });
      const job = metadata.submit("session_import", { workspaceDir, parentDir, name, batchName,
        ...(!lookup && params.region ? {
          regionGeometry: params.region, discoverySettings: source.settings,
          discoveryCompleteness: result.summary?.completeness, batchId: project.batchId,
          rangeSourceBatchId: project.rangeSourceBatchId,
        } : {}),
        provider: source.provider, sourcePlugin: source.identity,
        inputPaths: [file], pluginRecords: true });
      const cancelImport = () => { void metadata.cancel(job.jobId).catch(() => {}); };
      operationSignal.addEventListener("abort", cancelImport, { once: true });
      let workspace;
      try {
        workspace = await metadata.result(job.jobId);
      } catch (error) {
        operationSignal.throwIfAborted();
        throw Object.assign(new Error(error.message), { code: "import_failed", status: error.status ?? 500 });
      } finally {
        operationSignal.removeEventListener("abort", cancelImport);
      }
      complete = finishedRegion;
      return { records: workspace.summary?.count ?? count,
        rejectedRecords: workspace.source?.rejectedRecords ?? {}, result, workspace };
    } catch (error) {
      throw writeError ?? error;
    } finally {
      out.destroy();
      await written;
      try {
        await rm(dir, { recursive: true, force: true });
      } finally {
        checkpoint?.close(complete);
      }
    }
  }

  async function route(request, response, url, principal) {
    const { pathname } = url;
    const method = request.method;
    const discovery = /^\/v2\/discovery\/jobs(?:\/([a-f0-9-]{36})(\/cancel)?)?$/.exec(pathname);
    if (discovery) {
      if (!allowed(response, principal, "discovery")) return undefined;
      if (!metadata) return fail(response, 503, "discovery_unavailable", "this service does not run discovery jobs");
      const [, id, cancel] = discovery;
      if (!id && method === "GET") {
        const jobs = metadata.list().filter(({ action }) => action === "source_discover")
          .map(({ result, ...summary }) => summary);
        return send(response, 200, { jobs });
      }
      if (id && ((!cancel && method === "GET") || (cancel && method === "POST"))) {
        let job;
        try { job = metadata.inspect(id); } catch (error) { if (error.status !== 404) throw error; }
        if (job?.action !== "source_discover") return fail(response, 404, "discovery_job_not_found", "no discovery job has that ID");
        return send(response, 200, cancel ? await metadata.cancel(id) : job);
      }
      return fail(response, 405, "method_not_allowed", "unsupported discovery job operation");
    }
    if (pathname.startsWith("/v2/credentials/")) {
      if (!allowed(response, principal, method === "PUT" ? "credentials.write" : "read")) return undefined;
      const target = /^\/v2\/credentials\/([^/]+)\/([^/]+)(\/check)?$/.exec(pathname);
      if (!target) return fail(response, 404, "credential_not_found", "the credential is not configured on this service");
      const [, namespace, id, check] = target;
      const store = credentials.get(`${namespace}/${id}`);
      const declaredStatus = store ? null : await plugins?.credentialStatus(namespace, id);
      if (!store && !declaredStatus) {
        return fail(response, 404, "credential_not_found", "the credential is not configured on this service");
      }
      if (check) {
        if (method !== "POST") return fail(response, 405, "method_not_allowed", "use POST to check a credential");
        let status;
        try {
          status = declaredStatus ?? await store.status();
        } catch {
          return fail(response, 503, "credential_unavailable", "the credential store could not be read");
        }
        if (status === "absent") return send(response, 200, { status });
        if (response.destroyed) return undefined;
        const controller = new AbortController();
        const cancel = () => controller.abort();
        response.on("close", cancel);
        try {
          const checked = await plugins?.checkCredential(namespace, id, controller.signal);
          return checked
            ? send(response, 200, { status: checked })
            : fail(response, 501, "credential_check_unavailable", "the resolved source does not provide a credential check");
        } catch {
          if (!response.destroyed) return send(response, 200, { status: "unknown" });
          return undefined;
        } finally {
          response.off("close", cancel);
        }
      }
      if (method !== "GET" && method !== "PUT") {
        return fail(response, 405, "method_not_allowed", "credential routes support GET and PUT");
      }
      if (method === "PUT") {
        if (!store?.writable) return fail(response, 501, "credential_store_read_only", "the credential is configured by the service environment");
        const body = await readBody(request);
        const value = body?.value;
        if (value !== null && (typeof value !== "string" || !value.trim()
          || Buffer.byteLength(value) > 4096 || /[\u0000-\u001f\u007f-\u009f]/.test(value))) {
          return fail(response, 400, "invalid_credential_value", "use a nonempty token or null to clear the credential");
        }
        try {
          await store.write(value?.trim() ?? null);
          return send(response, 200, { written: true });
        } catch {
          return fail(response, 503, "credential_unavailable", "the desktop credential store could not be updated");
        }
      }
      try {
        return send(response, 200, { status: declaredStatus ?? await store.status() });
      } catch {
        return fail(response, 503, "credential_unavailable", "the desktop credential store could not be read");
      }
    }
    if (pathname === "/v2/nodes/pairing" || pathname === "/v2/nodes/pairing/open" || pathname === "/v2/nodes/pairing/close") {
      if (!allowed(response, principal, "nodes.pair")) return undefined;
      const status = pathname === "/v2/nodes/pairing";
      if (method !== (status ? "GET" : "POST")) return fail(response, 405, "method_not_allowed", "unsupported p4 pairing operation");
      if (!nodePairing) return fail(response, 503, "pairing_unavailable", "this service does not run p4 pairing");
      try {
        if (status) return send(response, 200, await nodePairing.status());
        if (pathname.endsWith("/open")) return send(response, 200, await nodePairing.open());
        await nodePairing.closeWindow();
        return send(response, 200, { open: false });
      } catch (error) {
        if (error.status) return fail(response, error.status, error.code, error.message);
        throw error;
      }
    }
    const acquisition = /^\/v2\/projects\/([^/]+)\/acquisitions$/.exec(pathname);
    const standaloneAcquisition = pathname === "/v2/acquisitions" || pathname === "/v2/acquisitions/find";
    const nodeDirective = /^\/v2\/nodes\/executors\/([A-Za-z0-9_-]{1,128})\/(pause|resume|drain|stop)$/.exec(pathname);
    if (pathname === "/v2/nodes/executors" || nodeDirective) {
      if (!allowed(response, principal, "nodes.pair")) return undefined;
      if (!nodePairing) return fail(response, 503, "pairing_unavailable", "this service does not run p4 pairing");
      if (!nodeDirective && method === "GET") return send(response, 200, { executors: await nodePairing.listExecutors() });
      if (nodeDirective && method === "POST") {
        const [, nodeId, directive] = nodeDirective;
        if (await nodePairing.setDirective(nodeId, directive)) return send(response, 200, { nodeId, directive });
        return fail(response, 404, "executor_not_registered", "the p4 executor is not registered");
      }
      return fail(response, 405, "method_not_allowed", "unsupported p4 executor operation");
    }
    const task = /^\/v2\/tasks(?:\/([^/]+)(?:\/(pause|resume|cancel|retry))?)?$/.exec(pathname);
    if (((acquisition || standaloneAcquisition) && method === "POST") || task) {
      const scope = acquisition || standaloneAcquisition ? "acquisition" : "tasks";
      if (!allowed(response, principal, scope)) return undefined;
      if (!acquisitions) return fail(response, 503, "acquisition_unavailable", "this service does not run acquisition tasks");
      try {
        if (acquisition) {
          return send(response, 202, acquisitions.submit(decodeURIComponent(acquisition[1]), await readBody(request)));
        }
        if (pathname === "/v2/acquisitions/find") return send(response, 200, { task: acquisitions.findIds(await readBody(request, MAX_ACQUISITION_BODY_BYTES)) });
        if (standaloneAcquisition) return send(response, 202, acquisitions.submitIds(await readBody(request, MAX_ACQUISITION_BODY_BYTES)));
        if (!task[1] && method === "GET") return send(response, 200, { tasks: acquisitions.list() });
        if (task[1] && !task[2] && method === "GET") return send(response, 200, acquisitions.inspect(decodeURIComponent(task[1])));
        if (task[2] && method === "POST") {
          const id = decodeURIComponent(task[1]);
          if (task[2] === "retry") return send(response, 200, acquisitions.retry(id, (await readBody(request))?.categories));
          return send(response, 200, await acquisitions[task[2]](id));
        }
        return fail(response, 405, "method_not_allowed", "unsupported acquisition task operation");
      } catch (error) {
        if (error instanceof URIError) return fail(response, 400, "invalid_id", "invalid project or task ID");
        if (error.status) return fail(response, error.status, error.code, error.message);
        throw error;
      }
    }
    if (pathname === "/v2/plugins" || pathname.startsWith("/v2/plugins/")) return pluginRoutes(request, response, url, principal);
    if (pathname === "/v2/tools" || pathname.startsWith("/v2/tools/")) return tools(request, response, url, principal);
    if (pathname === "/v2/sources" || pathname.startsWith("/v2/sources/")) return sources(request, response, url, principal);
    if (pathname === "/v2/postprocessors" && method === "GET") {
      if (!allowed(response, principal, "read")) return undefined;
      return send(response, 200, { postprocessors: await plugins?.listPostprocessors() ?? [] });
    }
    if (method === "GET" && pathname === "/v2/status") {
      return send(response, 200, { service: "panoone", apiVersion: KERNEL_API_VERSION, version, principal: principal ? { kind: principal.kind, scopes: [...principal.scopes] } : null });
    }
    if (method === "POST" && pathname === "/v2/session") {
      const session = principals.exchangeBrowserCode((await readBody(request)).code);
      if (!session) return fail(response, 401, "code_invalid", "the code is unknown, used or expired");
      return send(response, 200, { kind: "browser" }, { "set-cookie": `${SESSION_COOKIE}=${session.token}; HttpOnly; SameSite=Strict; Path=/v2` });
    }
    if (method === "POST" && pathname === "/v2/tokens") {
      if (!allowed(response, principal, "tokens.issue")) return undefined;
      const { kind } = await readBody(request);
      if (kind === "mcp") return send(response, 201, { kind, token: principals.issue("mcp", { label: `panoone mcp for ${principal.label}` }).token });
      if (kind === "browser-code") return send(response, 201, { kind, code: principals.issueBrowserCode() });
      return fail(response, 400, "unknown_kind", "kind must be mcp or browser-code");
    }
    if (method === "GET" && pathname === "/v2/approvals") {
      if (!allowed(response, principal, "read")) return undefined;
      return send(response, 200, { approvals: broker.list({ state: url.searchParams.get("state") ?? undefined }) });
    }
    if (method === "POST" && pathname === "/v2/approvals") {
      if (!allowed(response, principal, "approvals.request")) return undefined;
      return send(response, 201, broker.request(await readBody(request), principal));
    }
    if (method === "GET" && pathname === "/v2/approvals/recorded") {
      if (!allowed(response, principal, "read")) return undefined;
      return send(response, 200, { recorded: broker.recorded() });
    }
    const recorded = /^\/v2\/approvals\/recorded\/([a-z.]+)\/([0-9a-f]{64})$/.exec(pathname);
    if (recorded && method === "DELETE") {
      if (!allowed(response, principal, "approve")) return undefined;
      return send(response, 200, broker.withdraw({ action: recorded[1], sha256: recorded[2] }, principal));
    }
    const match = /^\/v2\/approvals\/([0-9a-f-]{36})(?:\/(approve|deny))?$/.exec(pathname);
    if (match && method === "GET" && !match[2]) {
      if (!allowed(response, principal, "read")) return undefined;
      const approval = broker.get(match[1]);
      return approval ? send(response, 200, approval) : fail(response, 404, "not_found", "no such approval");
    }
    if (match && method === "POST" && match[2]) {
      if (!allowed(response, principal, "approve")) return undefined;
      return send(response, 200, match[2] === "approve" ? broker.approve(match[1], principal) : broker.deny(match[1], principal));
    }
    if (method === "GET" && pathname === "/v2/policy") {
      if (!allowed(response, principal, "read")) return undefined;
      return send(response, 200, { active: broker.policy, file: broker.policyStatus() });
    }
    if (method === "POST" && pathname === "/v2/policy/reload") {
      if (!allowed(response, principal, "policy.reload")) return undefined;
      return send(response, 200, broker.reloadPolicy(principal, await readBody(request)));
    }
    if (method === "GET" && pathname === "/v2/events") {
      if (!allowed(response, principal, "read")) return undefined;
      return events(request, response);
    }
    return fail(response, 404, "not_found", `no route ${method} ${pathname}`);
  }

  return {
    async handle(request, response, url) {
      if (url.pathname !== "/v2" && !url.pathname.startsWith("/v2/")) return false;
      const refused = checkTransport(request);
      if (refused) {
        fail(response, 403, refused[0], refused[1]);
        return true;
      }
      try {
        await route(request, response, url, authenticate(request));
      } catch (error) {
        if (error instanceof ApprovalError) fail(response, error.status, error.code, error.message);
        else if (error instanceof InstallError) send(response, error.status, { error: { code: error.code, message: error.message, ...(error.problems ? { problems: error.problems } : {}) } });
        else if (error instanceof PluginCallError) {
          if (response.destroyed) return true;
          const { category, code, retryAfterMs } = error.data;
          send(response, PLUGIN_ERROR_STATUS[category] ?? 502, { error: { code: code ?? category, category, message: error.message, ...(retryAfterMs ? { retryAfterMs } : {}) } });
        } else fail(response, 500, "internal", "the Kernel API failed");
      }
      return true;
    },
    close() {
      for (const stream of streams) stream.end();
      streams.clear();
    },
  };
}
