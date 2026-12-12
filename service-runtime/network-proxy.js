import { Agent, ProxyAgent, fetch } from "undici";

import { fixtureInput } from "./test-fixture-origin.js";

const proxyNames = ["PANOON_PROXY", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];

export function validateCollectionProxy(value) {
  if (typeof value !== "string") throw Object.assign(new Error("proxyUrl 必须是 HTTP/HTTPS 代理地址，null 或空字符串表示直连。"), { status: 400, code: "INVALID_PROXY" });
  let url;
  try { url = new URL(value.trim()); } catch {
    throw Object.assign(new Error("代理地址无效，请使用 http://host:port 或 https://host:port。"), { status: 400, code: "INVALID_PROXY" });
  }
  if (!["http:", "https:"].includes(url.protocol) || !url.hostname || url.pathname !== "/" || url.search || url.hash
    || /[\u0000-\u001f\u007f]/.test(value)) {
    throw Object.assign(new Error("代理地址只支持 HTTP/HTTPS，不允许路径、查询参数或片段。"), { status: 400, code: "INVALID_PROXY" });
  }
  return url.toString().replace(/\/$/, "");
}

function host(value) { return value.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase(); }

export function isLoopbackNetworkHost(value) {
  const name = host(value);
  return name === "localhost" || name.endsWith(".localhost") || name === "::1" || /^127(?:\.\d{1,3}){3}$/.test(name);
}

function ipv4(value) {
  const parts = value.split(".");
  if (parts.length !== 4 || parts.some(part => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return null;
  return parts.reduce((result, part) => (result * 256 + Number(part)) >>> 0, 0);
}

export function matchesNoProxy(target, noProxy = "") {
  const url = target instanceof URL ? target : new URL(target);
  const hostname = host(url.hostname);
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return String(noProxy).split(/[\s,]+/).filter(Boolean).some(entry => {
    if (entry === "*") return true;
    const cidr = entry.match(/^([\d.]+)\/(\d{1,2})$/);
    if (cidr) {
      const address = ipv4(hostname), base = ipv4(cidr[1]), bits = Number(cidr[2]);
      if (address === null || base === null || bits > 32) return false;
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      return (address & mask) === (base & mask);
    }
    let name = entry, expectedPort = null;
    if (entry.startsWith("[")) {
      const match = entry.match(/^\[([^\]]+)\](?::(\d+))?$/);
      if (!match) return false;
      name = match[1]; expectedPort = match[2];
    } else if ((entry.match(/:/g) ?? []).length === 1) {
      const separator = entry.lastIndexOf(":");
      name = entry.slice(0, separator); expectedPort = entry.slice(separator + 1);
    }
    if (expectedPort && expectedPort !== port) return false;
    name = host(name.replace(/^\*?\./, ""));
    return name !== "" && (hostname === name || hostname.endsWith(`.${name}`));
  });
}

function resolveConfiguration(proxyUrl, { env = process.env, noProxy } = {}) {
  let source = "explicit", selected = proxyUrl;
  if (selected === undefined) {
    source = proxyNames.find(name => typeof env[name] === "string" && env[name].trim()) ?? "none";
    selected = source === "none" ? null : env[source];
  }
  const bypass = noProxy === undefined ? env.NO_PROXY ?? env.no_proxy ?? "" : noProxy;
  if (typeof bypass !== "string" || bypass.length > 65536 || /[\u0000-\u001f\u007f]/.test(bypass)) {
    throw Object.assign(new Error("noProxy 必须为以逗号或空格分隔的主机列表。"), { status: 400, code: "INVALID_PROXY" });
  }
  return { proxyUrl: selected === null || selected === "" ? null : validateCollectionProxy(selected), source, noProxy: bypass };
}

export function resolveCollectionProxy(proxyUrl, { targetUrl, ...options } = {}) {
  const configuration = resolveConfiguration(proxyUrl, options);
  let bypass = null;
  if (targetUrl) {
    const target = targetUrl instanceof URL ? targetUrl : new URL(targetUrl);
    if (isLoopbackNetworkHost(target.hostname)) bypass = "loopback";
    else if (matchesNoProxy(target, configuration.noProxy)) bypass = "no-proxy";
  }
  return { ...configuration, route: configuration.proxyUrl && !bypass ? "proxy" : "direct", bypass,
    proxyConfigured: Boolean(configuration.proxyUrl) };
}

export function redactProxyAddress(value) {
  if (!value) return null;
  const url = new URL(value);
  url.username = ""; url.password = "";
  return url.toString().replace(/\/$/, "");
}

export function describeCollectionNetwork(proxyUrl, options = {}) {
  const resolved = resolveCollectionProxy(proxyUrl, options);
  return { ...resolved, proxyUrl: redactProxyAddress(resolved.proxyUrl) };
}

export function collectionNetworkRoute(proxyUrl, options = {}) {
  const resolved = describeCollectionNetwork(proxyUrl, options);
  return resolved.route === "proxy" ? `proxy ${resolved.proxyUrl}` : `direct${resolved.bypass ? ` (${resolved.bypass})` : ""}`;
}

export function createCollectionNetwork(proxyUrl, options = {}) {
  const configuration = resolveConfiguration(proxyUrl, options);
  const direct = new Agent();
  const proxy = configuration.proxyUrl ? new ProxyAgent(configuration.proxyUrl) : null;
  const dispatchers = [direct, proxy].filter(Boolean);
  return {
    describe: (targetUrl) => ({ ...describeCollectionNetwork(configuration.proxyUrl, { noProxy: configuration.noProxy, targetUrl, env: {} }), source: configuration.source }),
    fetch: (original, init = {}) => {
      const input = fixtureInput(original);
      const url = input instanceof Request ? input.url : input;
      const route = resolveCollectionProxy(configuration.proxyUrl, { noProxy: configuration.noProxy, targetUrl: url, env: {} });
      return fetch(input, { ...init, dispatcher: route.route === "proxy" ? proxy : direct });
    },
    close: () => Promise.all(dispatchers.map(dispatcher => dispatcher.close())),
    destroy: (error) => Promise.all(dispatchers.map(dispatcher => dispatcher.destroy(error))),
  };
}

export async function checkCollectionNetwork(options = {}) {
  if (![undefined, "all", "google", "mapillary"].includes(options.provider)) {
    throw Object.assign(new Error("provider 需要为 google、mapillary 或 all。"), { status: 400 });
  }
  const configuration = describeCollectionNetwork(options.proxyUrl, { noProxy: options.noProxy });
  const network = createCollectionNetwork(options.proxyUrl, { noProxy: options.noProxy });
  const targets = [
    { provider: "google", endpoint: "connectivity", url: "https://www.google.com/generate_204" },
    { provider: "mapillary", endpoint: "api", url: "https://graph.mapillary.com/images?limit=1" },
    // Actual imagery is served from scontent-*.fbcdn.net, not the Graph API.
    // A Graph failure alone must not be reported as "downloads unavailable".
    { provider: "mapillary", endpoint: "cdn", url: "https://scontent.xx.fbcdn.net/" },
  ].filter(target => !options.provider || options.provider === "all" || target.provider === options.provider);
  try {
    const results = await Promise.all(targets.map(async ({ provider, endpoint, url }) => {
      const route = describeCollectionNetwork(options.proxyUrl, { noProxy: options.noProxy, targetUrl: url });
      const started = performance.now();
      try {
        const response = await network.fetch(url, { signal: AbortSignal.timeout(6000), redirect: "manual" });
        await response.body?.cancel();
        const ok = endpoint === "cdn"
          ? response.status < 500
          : response.ok || provider === "mapillary" && [400, 401].includes(response.status);
        return { provider, endpoint, ok, status: response.status, route: route.route, source: route.source,
          elapsedMillis: Math.round(performance.now() - started), ...(ok ? {} : { failureKind: response.status === 407 ? "proxy-authentication" : "upstream-http" }) };
      } catch (error) {
        const causeCode = error?.cause?.code ?? error?.code ?? "";
        return { provider, endpoint, ok: false, route: route.route, source: route.source,
          elapsedMillis: Math.round(performance.now() - started), error: `${error?.name ?? "Error"}${causeCode ? ` (${causeCode})` : ""}`,
          failureKind: route.route === "proxy" ? "proxy-route-unavailable" : "direct-route-unavailable" };
      }
    }));
    return { ...configuration, results };
  } finally {
    await network.destroy();
  }
}
