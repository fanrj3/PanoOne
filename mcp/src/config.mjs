import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";
import { AppError } from "./util.mjs";

export { VERSION } from "./version.mjs";
export const DEFAULT_SERVICE_URL = "http://127.0.0.1:8787";
export const GRAPH_URL = "https://graph.mapillary.com/images";
export const MAX_PANOIDS = num(process.env.PANOON_MAX_PANOIDS, 250_000);
export const MAX_MAPILLARY_IMAGES = num(process.env.PANOON_MAX_MAPILLARY_IMAGES, 10_000);
export const MAX_WAIT_SECONDS = num(process.env.PANOON_MAX_WAIT_SECONDS, 600);
export const MAX_RESULT_BYTES = 512 * 1024 * 1024;
export const MAX_PREVIEW_IDS = 5000;

function num(value, fallback) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function list(value) {
  if (!value) return [];
  return String(value).split(/[\s,]+/).map((v) => v.trim()).filter(Boolean);
}

function pathList(value) {
  if (!value) return [];
  const text = String(value).trim();
  let paths;
  if (text.startsWith("[")) {
    try { paths = JSON.parse(text); } catch { /* Report the field without echoing local paths. */ }
    if (!Array.isArray(paths) || paths.some(path => typeof path !== "string" || !path.trim())) throw new Error("PANOON_ALLOWED_OUTPUT_ROOTS 必须为 JSON 路径字符串数组，或分号/逗号分隔的目录。");
  } else paths = text.split(/[;,]+/);
  return paths.map(path => path.trim()).filter(Boolean);
}

export const serviceUrl = normalizeBase(process.env.PANOON_SERVICE_URL || DEFAULT_SERVICE_URL);
export const controllerAllowlist = list(process.env.PANOON_CONTROLLER_ALLOWLIST);
export const pairingCode = String(process.env.PANOON_PAIRING_CODE || "").trim();
export const allowedRoots = pathList(process.env.PANOON_ALLOWED_OUTPUT_ROOTS).map((p) => resolve(p));
export const diagnosticsDir = process.env.PANOON_DIAGNOSTICS_DIR || resolve(tmpdir(), "panoon-mcp-diagnostics");
export const rateCreate = num(process.env.PANOON_RATE_LIMIT_CREATE_PER_MINUTE, 30);
export const rateRead = num(process.env.PANOON_RATE_LIMIT_READ_PER_MINUTE, 300);

export function normalizeBase(value) {
  const url = new URL(String(value));
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("服务地址只支持 http/https。");
  if (url.username || url.password) throw new Error("服务地址不能包含用户信息。");
  url.pathname = url.pathname.replace(/\/+$/, "");
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/$/, "");
}

export function isLoopbackUrl(value) {
  const url = new URL(value);
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || /^127\./.test(host);
}

export function assertAreaServiceUrl(value) {
  if (!isLoopbackUrl(value)) {
    throw Object.assign(new Error(`区域服务仅允许回环地址（当前 ${value}）。远程区域属 M2；下载 controller 请使用 serverUrl。`), {
      code: "CONFIG_INVALID",
      status: 400,
    });
  }
  return normalizeBase(value);
}

export function assertControllerUrl(value) {
  const base = normalizeBase(value);
  if (isLoopbackUrl(base)) return base;
  const url = new URL(base);
  const allowed = controllerAllowlist.some((entry) => {
    try {
      const candidate = new URL(entry.includes("://") ? entry : `http://${entry}`);
      return candidate.protocol === url.protocol && candidate.hostname === url.hostname && (candidate.port || (candidate.protocol === "https:" ? "443" : "80")) === (url.port || (url.protocol === "https:" ? "443" : "80"));
    } catch {
      return false;
    }
  });
  if (!allowed) {
    throw Object.assign(new Error(`controller 地址未在 PANOON_CONTROLLER_ALLOWLIST 中：${base}`), { code: "CONFIG_INVALID", status: 400 });
  }
  return base;
}

export function defaultOutputRoot() {
  return allowedRoots[0] || homedir();
}

export function validateProxyUrl(value) {
  if (value === null || value === "") return null;
  if (typeof value !== "string" || value.length > 2048) throw new AppError("proxyUrl 必须为 HTTP(S) 代理地址，或 null 表示直连。", "INVALID_INPUT", 400);
  const text = value.trim();
  if (!text) return null;
  let url;
  try { url = new URL(text); } catch { /* Do not echo credentials or an invalid URL. */ }
  if (!url || !["http:", "https:"].includes(url.protocol) || !url.hostname || url.username || url.password || url.search || url.hash || url.pathname !== "/" || /[\u0000-\u0020\u007f]/.test(text)) {
    throw new AppError("proxyUrl 需要为不含认证信息、路径或查询参数的 http://host:port 或 https://host:port。", "INVALID_INPUT", 400);
  }
  return url.href.replace(/\/$/, "");
}

/** Resolve for each tool call, including clients connected to an older service. */
export function proxyRequestOptions(args = {}, { inherit = true, env = process.env } = {}) {
  const options = {};
  let source = "service-default";
  if (Object.hasOwn(args, "proxyUrl") && args.proxyUrl !== undefined) {
    options.proxyUrl = validateProxyUrl(args.proxyUrl);
    source = "request";
  } else if (inherit) {
    for (const name of ["PANOON_PROXY", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]) {
      if (!String(env[name] ?? "").trim()) continue;
      try { options.proxyUrl = validateProxyUrl(env[name]); } catch {
        throw new AppError(`${name} 不是受支持的 HTTP(S) 代理地址，请修正配置或显式传 proxyUrl:null 使用直连。`, "CONFIG_INVALID", 400);
      }
      source = name === "PANOON_PROXY" && env.PANOON_PROXY_SOURCE === "system" ? "system" : name;
      break;
    }
  }
  const noProxy = args.noProxy !== undefined ? args.noProxy : inherit ? env.NO_PROXY ?? env.no_proxy : undefined;
  if (noProxy !== undefined) {
    if (typeof noProxy !== "string" || noProxy.length > 8192 || /[\u0000-\u001f\u007f]/.test(noProxy)) throw new AppError("noProxy 必须为逗号分隔的主机列表，最长 8192 字符。", "INVALID_INPUT", 400);
    options.noProxy = noProxy;
  }
  return { options, source, route: Object.hasOwn(options, "proxyUrl") ? options.proxyUrl ? "proxy" : "direct" : "service-default" };
}
