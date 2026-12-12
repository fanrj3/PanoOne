// The egress gateway's worker thread (design §7.7). It serves HTTP/1.1 on
// loopback and forwards each plugin request to its target:
//
//   X-PanoOne-Token   the plugin process's token (required)
//   X-PanoOne-Target  the absolute https URL to request (required)
//   X-PanoOne-Inject  Header-Name=template with {{credentialId}} placeholders (repeatable)
//   X-PanoOne-Inject-Query  param=template, the same for a query parameter (repeatable;
//                     for services whose endpoints only take a token there)
//
// It checks the target against the plugin's network.hosts, substitutes the
// plugin's declared secrets, routes through the user's proxy settings,
// applies politeness limits and Retry-After, and streams the response back
// unchanged. Failures the gateway itself detects answer with status 4xx/5xx,
// the header X-PanoOne-Error: <category>, and a JSON body
// { error: { category, code, message } }.
import { createServer } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { parentPort, workerData } from "node:worker_threads";

import { Agent, ProxyAgent, request } from "undici";

import { isLoopbackNetworkHost, resolveCollectionProxy } from "../network-proxy.js";
import { fixtureUrl } from "../test-fixture-origin.js";

const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "host"]);
const MAX_HOLD_MS = 10 * 60_000;

const settings = { fixtureOrigin: null, defaultMaxConcurrency: 512, headersTimeoutMs: 30_000, bodyTimeoutMs: 60_000, ...workerData };
const tokens = new Map(); // token → { pluginId, network? }
const plugins = new Map(); // pluginId → { policy, secrets, active, queue, hosts: Map<host, { nextAt, holdUntil }> }
const brokerAgent = settings.desktopCredentialBroker ? new Agent({ connections: 2 }) : null;
let network = null;

function makeNetwork({ proxyUrl: configuredProxy, noProxy: configuredBypass, inheritEnvironment = false } = {}) {
  const { proxyUrl, noProxy } = resolveCollectionProxy(configuredProxy, {
    noProxy: configuredBypass, env: inheritEnvironment ? process.env : {},
  });
  const direct = new Agent({ keepAliveTimeout: 30_000, connections: 1024 });
  const proxy = proxyUrl ? new ProxyAgent({ uri: proxyUrl, keepAliveTimeout: 30_000, connections: 1024 }) : null;
  // The route depends only on the host, so it is resolved once per host.
  const routes = new Map();
  return {
    proxyUrl,
    noProxy,
    dispatcher(target) {
      let dispatcher = routes.get(target.host);
      if (!dispatcher) {
        const route = resolveCollectionProxy(proxyUrl, { noProxy, targetUrl: target, env: {} });
        dispatcher = route.route === "proxy" ? proxy : direct;
        if (routes.size < 10_000) routes.set(target.host, dispatcher);
      }
      return dispatcher;
    },
    close: () => Promise.all([direct, proxy].filter(Boolean).map((dispatcher) => dispatcher.close().catch(() => {}))),
    destroy: () => Promise.all([direct, proxy].filter(Boolean).map((dispatcher) => dispatcher.destroy().catch(() => {}))),
  };
}

function revokeToken(token) {
  const route = tokens.get(token);
  tokens.delete(token);
  return route?.network?.destroy();
}

function hostAllowed(target, patterns) {
  const hostname = target.hostname.toLowerCase().replace(/\.$/, "");
  const port = target.port || "443";
  return patterns.some((pattern) => {
    const [name, patternPort] = pattern.toLowerCase().split(":");
    if ((patternPort ?? "443") !== port) return false;
    if (name.startsWith("*.")) return hostname.endsWith(name.slice(1)) && hostname.length > name.length - 1;
    return hostname === name;
  });
}

class GatewayError extends Error {
  constructor(status, category, code, message) {
    super(message);
    this.status = status;
    this.category = category;
    this.code = code;
  }
}

function sendError(res, error) {
  if (res.headersSent) {
    res.destroy(error);
    return;
  }
  const body = JSON.stringify({ error: { category: error.category, code: error.code, message: error.message } });
  res.writeHead(error.status, { "content-type": "application/json", "content-length": Buffer.byteLength(body), "x-panoone-error": error.category });
  res.end(body);
}

function upstreamError(error) {
  const code = error?.code ?? error?.cause?.code ?? "";
  if (code === "UND_ERR_HEADERS_TIMEOUT" || code === "UND_ERR_BODY_TIMEOUT" || code === "UND_ERR_CONNECT_TIMEOUT" || code === "ETIMEDOUT") {
    return new GatewayError(504, "timeout", "upstream_timeout", `the target did not answer in time (${code})`);
  }
  if (/proxy/i.test(code) || /proxy/i.test(error?.message ?? "")) return new GatewayError(502, "proxy", "proxy_failed", error.message);
  return new GatewayError(502, "network", "upstream_failed", `${code || "error"}: ${error?.message ?? error}`);
}

// Fills a template's {{credentialId}} placeholders with the plugin's declared secrets.
function fill(template, plugin) {
  return template.trim().replace(/\{\{\s*([A-Za-z0-9_-]+)\s*\}\}/g, (_, id) => {
    if (!plugin.policy.inject.includes(id)) throw new GatewayError(403, "forbidden", "secret_not_declared", `${id} is not in permissions.secrets.inject`);
    const secret = plugin.secrets[id];
    if (typeof secret !== "string" || !secret) throw new GatewayError(401, "auth", "credential_missing", `no value is stored for ${id}`);
    return secret;
  });
}

function inject(values, plugin) {
  const headers = {};
  for (const value of values ?? []) {
    const separator = value.indexOf("=");
    if (separator <= 0) throw new GatewayError(400, "invalid_data", "bad_inject", "X-PanoOne-Inject takes Header-Name=template");
    const name = value.slice(0, separator).trim().toLowerCase();
    if (!/^[a-z0-9-]+$/.test(name) || HOP_BY_HOP.has(name) || name.startsWith("x-panoone-")) {
      throw new GatewayError(400, "invalid_data", "bad_inject", `cannot inject header ${name}`);
    }
    headers[name] = fill(value.slice(separator + 1), plugin);
  }
  return headers;
}

// The target URL with X-PanoOne-Inject-Query parameters set; the logged target keeps them out.
function injectQuery(values, plugin, target) {
  const url = new URL(target.href);
  for (const value of values ?? []) {
    const separator = value.indexOf("=");
    if (separator <= 0) throw new GatewayError(400, "invalid_data", "bad_inject", "X-PanoOne-Inject-Query takes param=template");
    url.searchParams.set(value.slice(0, separator).trim(), fill(value.slice(separator + 1), plugin));
  }
  return url;
}

async function withDesktopCredential(plugin, target, headerInjections, queryInjections, signal) {
  const broker = settings.desktopCredentialBroker;
  if (!broker || !plugin.policy.desktopMapillary || !plugin.policy.inject.includes("accessToken")) return plugin;
  const graph = target.origin === "https://graph.mapillary.com"
    && [...headerInjections, ...queryInjections].some((value) => /\{\{\s*accessToken\s*\}\}/.test(value));
  const tiles = target.origin === "https://tiles.mapillary.com"
    && /^\/maps\/vtp\/mly1_public\/2\/\d+\/\d+\/\d+$/.test(target.pathname)
    && queryInjections.includes("access_token={{accessToken}}");
  if (!graph && !tiles) return plugin;
  try {
    const reply = await request(`http://127.0.0.1:${broker.port}/mapillary/accessToken`, {
      dispatcher: brokerAgent,
      headers: { authorization: `Bearer ${broker.token}` },
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
      maxRedirections: 0,
    });
    if (reply.statusCode === 200) {
      const accessToken = await reply.body.text();
      return { ...plugin, secrets: { ...plugin.secrets, accessToken } };
    }
    await reply.body.dump();
    if (reply.statusCode === 204) return plugin;
  } catch {
    signal.throwIfAborted();
  }
  throw new GatewayError(503, "auth", "credential_unavailable", "the desktop credential store could not be read");
}

// Waits for one of the plugin's concurrency slots. The caller releases it.
async function acquire(plugin, signal) {
  if (plugin.active >= plugin.policy.maxConcurrency) {
    await new Promise((resolve, reject) => {
      const waiter = { resolve, reject };
      plugin.queue.push(waiter);
      signal.addEventListener("abort", () => {
        plugin.queue = plugin.queue.filter((item) => item !== waiter);
        reject(signal.reason);
      }, { once: true });
    });
  }
  plugin.active += 1;
}

// Waits for the host's rate slot and any Retry-After hold.
async function pace(plugin, host, signal) {
  const state = plugin.hosts.get(host) ?? { nextAt: 0, holdUntil: 0 };
  plugin.hosts.set(host, state);
  const rate = plugin.policy.rates[host];
  const now = Date.now();
  let wait = Math.max(0, state.holdUntil - now);
  if (rate) {
    const slot = Math.max(now + wait, state.nextAt);
    state.nextAt = slot + 1000 / rate;
    wait = slot - now;
  }
  if (wait > 0) await sleep(wait, undefined, { signal });
}

function release(plugin) {
  plugin.active -= 1;
  const next = plugin.queue.shift();
  if (next) next.resolve();
}

function retryAfterMs(value) {
  if (!value) return 0;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), MAX_HOLD_MS) : 0;
}

// Request lines go to the main thread in batches, at most every 100 ms.
let pendingLines = [];
let flushTimer = null;
function flushLines() {
  flushTimer = null;
  if (!pendingLines.length) return;
  parentPort.postMessage({ type: "log", lines: pendingLines });
  pendingLines = [];
}
function log(line) {
  pendingLines.push(line);
  if (pendingLines.length >= 1000) flushLines();
  else flushTimer ??= setTimeout(flushLines, 100);
}

async function handle(req, res) {
  const started = performance.now();
  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) controller.abort(new Error("the plugin closed the request"));
  });
  const token = req.headers["x-panoone-token"];
  const route = tokens.get(token);
  const pluginId = route?.pluginId;
  const plugin = pluginId && plugins.get(pluginId);
  let target;
  let status = 0;
  let bytes = 0;
  let admitted = false;
  let gatewayError = null;
  try {
    if (!plugin) throw new GatewayError(401, "auth", "bad_token", "unknown or missing X-PanoOne-Token");
    try {
      target = new URL(req.headers["x-panoone-target"]);
    } catch {
      throw new GatewayError(400, "invalid_data", "bad_target", "X-PanoOne-Target must be an absolute URL");
    }
    if (target.protocol !== "https:") throw new GatewayError(400, "invalid_data", "bad_target", "the gateway only requests https URLs");
    if (target.username || target.password) throw new GatewayError(400, "invalid_data", "bad_target", "credentials in the URL are not allowed");
    if (isLoopbackNetworkHost(target.hostname) || !hostAllowed(target, plugin.policy.hosts)) {
      throw new GatewayError(403, "forbidden", "host_not_allowed", `${target.host} is not in permissions.network.hosts`);
    }
    const headers = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (!HOP_BY_HOP.has(name) && !name.startsWith("x-panoone-")) headers[name] = value;
    }
    const headerInjections = req.headersDistinct["x-panoone-inject"] ?? [];
    const queryInjections = req.headersDistinct["x-panoone-inject-query"] ?? [];
    // Some services redirect requests without a User-Agent (an image-tile service answers 302); the
    // SDKs' HTTP clients send none, so the gateway names the plugin when the plugin does not.
    headers["user-agent"] ??= `PanoOne (plugin ${pluginId})`;

    await acquire(plugin, controller.signal);
    admitted = true;
    await pace(plugin, target.host, controller.signal);
    const credentials = await withDesktopCredential(plugin, target, headerInjections, queryInjections, controller.signal);
    Object.assign(headers, inject(headerInjections, credentials));
    const sent = injectQuery(queryInjections, credentials, target).href;
    const url = settings.fixtureOrigin ? fixtureUrl(sent, settings.fixtureOrigin) : sent;
    if (route.network && tokens.get(token) !== route) {
      throw new GatewayError(401, "auth", "bad_token", "the request's egress token has expired");
    }
    const dispatcher = (route.network ?? network).dispatcher(settings.fixtureOrigin ? new URL(url) : target);
    const hasBody = !["GET", "HEAD"].includes(req.method) && (req.headers["content-length"] !== "0" || req.headers["transfer-encoding"]);
    let upstream;
    try {
      upstream = await request(url, {
        method: req.method,
        headers,
        body: hasBody ? req : undefined,
        dispatcher,
        signal: controller.signal,
        headersTimeout: settings.headersTimeoutMs,
        bodyTimeout: settings.bodyTimeoutMs,
        maxRedirections: 0,
      });
    } catch (error) {
      if (controller.signal.aborted) throw new GatewayError(499, "cancelled", "cancelled", "the plugin closed the request");
      throw upstreamError(error);
    }
    status = upstream.statusCode;
    if (status === 429 || status === 503) {
      const hold = retryAfterMs(upstream.headers["retry-after"]);
      if (hold) {
        const state = plugin.hosts.get(target.host);
        state.holdUntil = Math.max(state.holdUntil, Date.now() + hold);
        // The plugin's other gateway threads hold the host too.
        parentPort.postMessage({ type: "hold", pluginId, host: target.host, until: state.holdUntil });
      }
    }
    const responseHeaders = {};
    for (const [name, value] of Object.entries(upstream.headers)) {
      if (!HOP_BY_HOP.has(name)) responseHeaders[name] = value;
    }
    res.writeHead(status, responseHeaders);
    for await (const chunk of upstream.body) {
      bytes += chunk.length;
      if (!res.write(chunk)) await new Promise((resolve) => res.once("drain", resolve));
    }
    res.end();
  } catch (error) {
    const failure = error instanceof GatewayError ? error : controller.signal.aborted
      ? new GatewayError(499, "cancelled", "cancelled", "the plugin closed the request")
      : upstreamError(error);
    status = failure.status;
    gatewayError = failure.code;
    if (!res.destroyed) sendError(res, failure);
  } finally {
    if (admitted) release(plugin);
    const line = { pluginId: pluginId ?? null, method: req.method, host: target?.host ?? null, status, durationMs: Math.round((performance.now() - started) * 10) / 10, bytes };
    // The gateway's own failures (a refused host, a timeout) carry their code; upstream statuses do not.
    if (gatewayError) line.error = gatewayError;
    log(line);
  }
}

const server = createServer({ keepAlive: true, requestTimeout: 0 }, (req, res) => {
  handle(req, res).catch((error) => {
    if (!res.destroyed) sendError(res, upstreamError(error));
  });
});
// Longer than any client pool keeps idle connections (F-027: a server that
// closes idle connections first makes clients reuse dead sockets).
server.keepAliveTimeout = 120_000;
server.headersTimeout = 125_000;
server.maxRequestsPerSocket = 0;

parentPort.on("message", async (message) => {
  switch (message.type) {
    case "network":
      await network?.close();
      network = makeNetwork(message.network);
      break;
    case "register":
      plugins.set(message.pluginId, { policy: message.policy, secrets: message.secrets ?? {}, active: 0, queue: [], hosts: plugins.get(message.pluginId)?.hosts ?? new Map() });
      break;
    case "hold": {
      const plugin = plugins.get(message.pluginId);
      if (plugin) {
        const state = plugin.hosts.get(message.host) ?? { nextAt: 0, holdUntil: 0 };
        state.holdUntil = Math.max(state.holdUntil, message.until);
        plugin.hosts.set(message.host, state);
      }
      break;
    }
    case "secrets": {
      const plugin = plugins.get(message.pluginId);
      if (plugin) plugin.secrets = message.secrets ?? {};
      break;
    }
    case "unregister": {
      plugins.delete(message.pluginId);
      const revocations = [];
      for (const [token, route] of tokens) {
        if (route.pluginId === message.pluginId) revocations.push(revokeToken(token));
      }
      await Promise.all(revocations);
      break;
    }
    case "token":
      for (const [token, route] of tokens) {
        if (route.pluginId === message.pluginId && !route.network) tokens.delete(token);
      }
      tokens.set(message.token, { pluginId: message.pluginId });
      break;
    case "scopedToken":
      if (plugins.has(message.pluginId)) {
        const network = makeNetwork({ proxyUrl: message.proxyUrl, inheritEnvironment: true });
        tokens.set(message.token, { pluginId: message.pluginId, network });
      }
      break;
    case "revokeToken":
      await revokeToken(message.token);
      break;
    case "flush":
      clearTimeout(flushTimer);
      flushLines();
      break;
    case "stop":
      clearTimeout(flushTimer);
      flushLines();
      server.close();
      server.closeAllConnections();
      await Promise.all([...tokens.keys()].map(revokeToken));
      await network?.close();
      parentPort.postMessage({ type: "stopped" });
      break;
    default:
      break;
  }
  if (message.ack) parentPort.postMessage({ type: "ack", ack: message.ack });
});

network = makeNetwork(settings.network);
server.listen(0, "127.0.0.1", () => {
  parentPort.postMessage({ type: "listening", port: server.address().port });
});
