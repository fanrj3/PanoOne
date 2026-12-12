import { AppError, asAppError, fail } from "./util.mjs";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { GRAPH_URL, MAX_PANOIDS, assertControllerUrl, assertAreaServiceUrl, pairingCode, serviceUrl } from "./config.mjs";

const STATUS_CODES = {
  400: "INVALID_INPUT",
  401: "UNAUTHORIZED",
  403: "UNAUTHORIZED",
  404: "NOT_FOUND",
  409: "CONFLICT",
  410: "REQUEST_EXPIRED",
  413: "PAYLOAD_TOO_LARGE",
  429: "RATE_LIMITED",
};

export function areaBase() {
  return assertAreaServiceUrl(serviceUrl);
}

export function controllerBase(value) {
  return value ? assertControllerUrl(value) : assertAreaServiceUrl(serviceUrl);
}


function credentialsCandidates() {
  const local = process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local");
  const roaming = process.env.APPDATA ?? join(homedir(), "AppData", "Roaming");
  return [
    process.env.PANOON_CONTROLLER_CREDENTIALS_FILE,
    process.env.PANOON_AREA_JOB_STATE_FILE ? join(dirname(process.env.PANOON_AREA_JOB_STATE_FILE), "controller-credentials.json") : null,
    join(roaming, "com.panoon.desktop", "area-jobs", "controller-credentials.json"),
    join(local, "com.panoon.desktop", "area-jobs", "controller-credentials.json"),
    join(local, "PanoOn", "service", "controller-credentials.json"),
    join(roaming, "PanoOn", "service", "controller-credentials.json"),
  ].filter(Boolean);
}

export async function metadataRequest(serverUrlValue, path, options = {}) {
  const url = new URL(serverUrlValue || serviceUrl);
  if (!["http:", "https:"].includes(url.protocol)
    || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    fail("元信息接口要求本机 loopback 服务地址。", "CONFIG_INVALID");
  }
  let code = process.env.PANOON_SERVICE_PAIRING_CODE || pairingCode;
  if (!code) {
    const candidates = credentialsCandidates();
    const credentials = candidates.find((candidate) => existsSync(candidate));
    if (!credentials) {
      fail("找不到本机控制服务凭据 controller-credentials.json。已尝试：" + candidates.join("；")
        + "。请启动 PanoOne 桌面应用以生成本机凭据，或设置 PANOON_CONTROLLER_CREDENTIALS_FILE 指向该文件。", "CONFIG_INVALID");
    }
    try {
      code = JSON.parse(await readFile(credentials, "utf8")).pairingCode;
    } catch (error) {
      fail("控制服务凭据文件无效：" + credentials + "（" + (error?.message || error) + "）。", "CONFIG_INVALID");
    }
    if (typeof code !== "string" || !code.trim()) fail("控制服务凭据缺少 pairingCode：" + credentials + "。", "CONFIG_INVALID");
  }
  return request(url.toString().replace(/\/$/, ""), `/v1/metadata/${path}`, {
    ...options, timeoutMs: 30 * 60 * 1000, headers: { "x-panoon-pairing-code": code },
  });
}

async function request(base, path, { method = "GET", body, signal, timeoutMs = 120_000, headers = {} } = {}) {
  const url = `${base}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
  const onAbort = () => controller.abort(signal.reason);
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await fetch(url, {
      method,
      headers: { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: controller.signal,
    });
    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { message: text };
      }
    }
    if (!response.ok) {
      const serviceError = String(data?.error || "");
      let code = STATUS_CODES[response.status] || (response.status >= 500 ? "SERVICE_UNAVAILABLE" : "UPSTREAM_ERROR");
      let retryable = code === "RATE_LIMITED" || code === "SERVICE_UNAVAILABLE";
      if (serviceError.includes("result_not_ready") || serviceError.includes("journal_checking")) {
        code = "JOB_NOT_TERMINAL";
        retryable = true;
      } else if (serviceError.includes("journal_failed")) {
        code = "OUTPUT_NOT_AVAILABLE";
        retryable = false;
      } else if (serviceError.includes("version_changed") || serviceError.includes("execution_changed") || serviceError.includes("range_changed")) {
        code = "INVALID_INPUT";
        retryable = false;
      } else if (serviceError.includes("distributed_job_terminal")) {
        code = "CONFLICT";
        retryable = false;
      } else if (serviceError === "CONFIG_INVALID") {
        code = "CONFIG_INVALID";
        retryable = false;
      }
      const message = data?.message || data?.error || `HTTP ${response.status}`;
      throw new AppError(message, code, response.status, {
        retryable,
        ...(code === "JOB_NOT_TERMINAL" ? { retryAfterMs: 1000 } : {}),
        serviceError,
      });
    }
    return data;
  } catch (error) {
    if (signal?.aborted) throw new AppError("请求已取消。", "CANCELLED", 499);
    if (error?.name === "AbortError" || /timeout/i.test(error?.message || "")) {
      throw new AppError("服务请求超时。", "TIMEOUT", 504, { retryable: true });
    }
    if (error instanceof AppError) throw error;
    throw new AppError(`无法连接服务：${error?.message || error}`, "SERVICE_UNAVAILABLE", 502, { retryable: true });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export async function getHealth(base = areaBase(), signal) {
  return request(base, "/health", { signal, timeoutMs: 15_000 });
}

export async function getVersion(base = areaBase(), signal) {
  return request(base, "/version", { signal, timeoutMs: 15_000 });
}

export async function createAreaJob(body, signal) {
  return request(areaBase(), "/v1/area/jobs", { method: "POST", body, signal, timeoutMs: 60_000 });
}

export async function getAreaSnapshot(jobId, signal) {
  return request(areaBase(), `/v1/area/jobs/${encodeURIComponent(jobId)}`, { signal });
}

export async function getAreaResult(jobId, { view = "full", signal } = {}) {
  const suffix = view === "preview" ? "?view=preview" : "";
  return request(areaBase(), `/v1/area/jobs/${encodeURIComponent(jobId)}/result${suffix}`, { signal, timeoutMs: 120_000 });
}

export async function cancelAreaJob(jobId, signal) {
  return request(areaBase(), `/v1/area/jobs/${encodeURIComponent(jobId)}/cancel`, { method: "POST", signal });
}

export async function listAreaJobs(signal) {
  return request(areaBase(), "/v1/area/jobs", { signal });
}

export async function createDistributedJob(body, serverUrlValue, signal) {
  const base = controllerBase(serverUrlValue);
  return request(base, "/v1/distributed/jobs", {
    method: "POST",
    body,
    signal,
    timeoutMs: 60_000,
    headers: pairingCode ? { "x-panoon-pairing-code": pairingCode } : {},
  });
}

export async function getMetadataJob(jobId, signal) {
  return metadataRequest(undefined, `jobs/${encodeURIComponent(jobId)}`, { signal });
}

export async function listMetadataJobs(signal) {
  return metadataRequest(undefined, "jobs", { signal });
}

export async function stopControllerWorker(serverUrlValue, signal) {
  return request(controllerBase(serverUrlValue), "/v1/distributed/local-worker/stop", {
    method: "POST", body: {}, signal, timeoutMs: 30_000,
    headers: pairingCode ? { "x-panoon-pairing-code": pairingCode } : {},
  });
}

export async function getDistributedJob(jobId, serverUrlValue, signal) {
  return request(controllerBase(serverUrlValue), `/v1/distributed/jobs/${encodeURIComponent(jobId)}`, { signal });
}

export async function listDistributedJobs(serverUrlValue, limit, signal) {
  const query = limit ? `?limit=${encodeURIComponent(limit)}` : "";
  return request(controllerBase(serverUrlValue), `/v1/distributed/jobs${query}`, { signal });
}

export async function listWorkers(serverUrlValue, signal) {
  const data = await request(controllerBase(serverUrlValue), "/v1/distributed/workers", { signal });
  return data;
}

export async function startLocalWorker(serverUrlValue, signal, network) {
  return startControllerWorker(serverUrlValue, signal, { network });
}

export async function startControllerWorker(serverUrlValue, signal, { network, nodeName, workers, tempDir } = {}) {
  return request(controllerBase(serverUrlValue), "/v1/distributed/local-worker/start", {
    method: "POST",
    body: { ...(nodeName ? { nodeName } : {}), ...(workers ? { workers } : {}), ...(tempDir ? { tempDir } : {}), ...(network ? { network } : {}) },
    signal,
    timeoutMs: 30_000,
    headers: pairingCode ? { "x-panoon-pairing-code": pairingCode } : {},
  });
}

export async function getNetworkStatus(options = {}, { check = false, signal } = {}) {
  try {
    return await request(areaBase(), check ? "/v1/network/check" : "/v1/network/proxy", {
      method: check ? "POST" : "GET", ...(check ? { body: options } : {}), signal, timeoutMs: check ? 30_000 : 15_000,
    });
  } catch (error) {
    if (error.status === 404) throw new AppError("当前本地服务不支持网络诊断，请更新并重启 PanoOne 服务后重试。", "CONFIG_INVALID", 400);
    throw error;
  }
}

export async function fetchLocalMapillaryMetadata(panoids, token, network = {}, signal) {
  let data;
  try {
    data = await request(areaBase(), "/v1/network/mapillary-metadata", {
      method: "POST", body: { panoids, accessToken: token, ...network }, signal, timeoutMs: 120_000,
    });
  } catch (error) {
    if (error.status === 404) throw new AppError("当前本地服务不支持经代理获取 Mapillary 元信息，请更新并重启 PanoOne 服务后重试。", "CONFIG_INVALID", 400);
    throw error;
  }
  if (!Array.isArray(data?.records)) throw new AppError("本地服务未返回 Mapillary 元信息，请更新 PanoOne 服务后重试。", "UPSTREAM_ERROR", 502);
  return data.records;
}

export async function cancelDistributedJob(jobId, serverUrlValue, signal) {
  return request(controllerBase(serverUrlValue), `/v1/distributed/jobs/${encodeURIComponent(jobId)}/cancel`, {
    method: "POST",
    signal,
    headers: pairingCode ? { "x-panoon-pairing-code": pairingCode } : {},
  });
}

export async function setDistributedJobPaused(jobId, paused, serverUrlValue, signal) {
  return request(controllerBase(serverUrlValue), `/v1/distributed/jobs/${encodeURIComponent(jobId)}/${paused ? "pause" : "resume"}`, {
    method: "POST", signal,
    headers: pairingCode ? { "x-panoon-pairing-code": pairingCode } : {},
  });
}

export async function fetchMapillaryMetadata(panoids, token, { fetchImpl = fetch, graphUrl = GRAPH_URL, signal } = {}) {
  const unique = [...new Set(panoids.map(String).filter(Boolean))];
  if (unique.length > MAX_PANOIDS) fail(`PanoID 数量超过上限 ${MAX_PANOIDS}。`, "PAYLOAD_TOO_LARGE");
  const out = new Map();
  const batchSize = 50;
  let index = 0;
  const workers = Array.from({ length: Math.min(4, Math.ceil(unique.length / batchSize)) }, async () => {
    while (index < unique.length) {
      const batch = unique.slice(index, index + batchSize);
      index += batchSize;
      const url = `${graphUrl}?image_ids=${encodeURIComponent(batch.join(","))}&fields=id,geometry,computed_geometry,captured_at,compass_angle,computed_compass_angle,is_pano,camera_type,width,height,sequence,creator,thumb_256_url,thumb_1024_url,thumb_2048_url,thumb_original_url`;
      const response = await fetchImpl(url, {
        headers: { authorization: `OAuth ${token}` },
        redirect: "error",
        signal,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        const code = response.status === 429 ? "RATE_LIMITED" : "UPSTREAM_ERROR";
        throw new AppError(`Mapillary Graph 请求失败（${response.status}）${text ? `: ${text.slice(0, 200)}` : ""}`, code, response.status, {
          retryable: response.status === 429 || response.status >= 500,
        });
      }
      const data = await response.json();
      for (const item of data?.data || []) out.set(String(item.id), item);
    }
  });
  await Promise.all(workers);
  return unique.map((id) => out.get(id)).filter(Boolean);
}
