import { request as httpRequest } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { readJson, sendJson } from "../http/io.js";

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const identifier = value => typeof value === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
const equalToken = (left, right) => typeof right === "string"
  && Buffer.byteLength(left) === Buffer.byteLength(right)
  && timingSafeEqual(Buffer.from(left), Buffer.from(right));

function callDesktop(context, request, timeoutMs) {
  return new Promise((resolve, reject) => {
    const connection = httpRequest(context.endpoint, {
      method: "POST", headers: { authorization: "Bearer " + context.token, "content-type": "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    }, response => {
      const chunks = [];
      let size = 0;
      response.on("data", chunk => {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) response.destroy(new Error("桌面方案超过 2 MiB。"));
        else chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => {
        let value;
        try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
        catch (error) { reject(error); return; }
        if (response.statusCode !== 200 || value.error) {
          reject(Object.assign(new Error(value.error?.message || value.message || "桌面请求失败。"),
            { status: value.error?.status || response.statusCode || 502 }));
        } else resolve(value.result);
      });
    });
    connection.on("error", reject);
    connection.end(JSON.stringify(request));
  });
}

export function createDesktopFlowRegistry() {
  const contexts = new Map();
  const requests = new Map();
  const key = value => {
    if (!identifier(value?.instanceId) || !identifier(value?.windowId)) fail(400, "需要明确的 instanceId 和 windowId。");
    return value.instanceId + "/" + value.windowId;
  };
  const prune = () => {
    for (const [id, context] of contexts) if (Date.now() - context.seenAt > 45000) contexts.delete(id);
    for (const [id, request] of requests) if (request.finishedAt && Date.now() - request.finishedAt > 600000) requests.delete(id);
  };
  const selected = target => {
    prune();
    const context = contexts.get(key(target));
    if (!context) fail(404, "目标桌面窗口未连接或已关闭。");
    return context;
  };
  const snapshot = request => ({
    requestId: request.requestId, state: request.state, target: request.target,
    createdAt: request.createdAt, expiresAt: request.expiresAt,
    ...(request.result === undefined ? {} : { result: request.result }),
    ...(request.error ? { error: request.error } : {}),
  });
  return {
    register(value) {
      prune();
      const id = key(value);
      const endpoint = new URL(value.endpoint);
      if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" || !endpoint.port
        || endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== "/flow") {
        fail(400, "桌面连接需要明确的本机 IPv4 HTTP 地址。");
      }
      if (!/^[a-f0-9]{64}$/.test(value.token || "")) fail(400, "桌面连接凭据无效。");
      const existing = contexts.get(id);
      if (existing && (!equalToken(existing.token, value.token) || existing.endpoint !== endpoint.href)) {
        fail(409, "同一桌面窗口已经登记了其他连接。");
      }
      if (!existing && contexts.size >= 32) fail(429, "已连接的桌面窗口达到上限。");
      contexts.set(id, { instanceId: value.instanceId, windowId: value.windowId,
        endpoint: endpoint.href, token: value.token, seenAt: Date.now() });
      return { instanceId: value.instanceId, windowId: value.windowId };
    },
    unregister(value) {
      const context = contexts.get(key(value));
      if (context && !equalToken(context.token, value.token)) fail(403, "桌面连接凭据不匹配。");
      contexts.delete(key(value));
      return { disconnected: true };
    },
    async list() {
      prune();
      const results = await Promise.all([...contexts.values()].map(async context => {
        const target = { instanceId: context.instanceId, windowId: context.windowId };
        try {
          const state = await callDesktop(context, { action: "get", expiresAt: Date.now() + 5000 }, 6000);
          return { ...target, workspaceDir: state.workspaceDir, revision: state.revision,
            provider: state.flow?.provider, draftRevision: state.draftRevision, busy: state.busy, dirty: state.dirty };
        } catch (error) {
          return { ...target, unavailable: true, message: error.message };
        }
      }));
      return { contexts: results };
    },
    async get(target) {
      return callDesktop(selected(target), { action: "get", expiresAt: Date.now() + 5000 }, 6000);
    },
    apply(value) {
      if (!identifier(value?.requestId)) fail(400, "需要唯一的 requestId。");
      if (typeof value.workspaceDir !== "string" || !value.workspaceDir || typeof value.revision !== "string"
        || !value.revision || typeof value.draftRevision !== "string" || !value.draftRevision) {
        fail(400, "需要读取时的项目路径、输入版本和 draftRevision。");
      }
      if (Boolean(value.flow) === Boolean(value.flowPath)) fail(400, "必须提供 flow 或 flowPath 中的一项。");
      if (value.flowPath !== undefined && (typeof value.flowPath !== "string" || !value.flowPath)) fail(400, "flowPath 无效。");
      if (value.flow !== undefined && (typeof value.flow !== "object" || Array.isArray(value.flow))) fail(400, "flow 必须为对象。");
      if (value.replaceExisting !== undefined && typeof value.replaceExisting !== "boolean") fail(400, "replaceExisting 必须为布尔值。");
      prune();
      const previous = requests.get(value.requestId);
      if (previous) {
        if (!isDeepStrictEqual(previous.input, value)) fail(409, "同一 requestId 的请求内容发生变化。");
        return snapshot(previous);
      }
      const context = selected(value);
      if (requests.size >= 256) fail(429, "桌面请求记录达到上限，请等待现有记录过期。");
      const request = { requestId: value.requestId, input: structuredClone(value), state: "running", createdAt: Date.now(),
        expiresAt: Date.now() + 120000, target: { instanceId: context.instanceId, windowId: context.windowId } };
      requests.set(request.requestId, request);
      void callDesktop(context, { ...value, action: "apply", expiresAt: request.expiresAt }, 125000).then(
        result => { request.state = "completed"; request.result = result; request.finishedAt = Date.now(); },
        error => { request.state = "failed"; request.error = { message: error.message, status: error.status || 502 }; request.finishedAt = Date.now(); },
      );
      return snapshot(request);
    },
    status(requestId) {
      prune();
      const request = requests.get(requestId);
      if (!request) fail(404, "桌面请求不存在或已经过期。");
      return snapshot(request);
    },
  };
}

export async function handleDesktopFlowRequest(request, response, url, registry) {
  const route = url.pathname.slice("/v1/metadata/desktop/".length);
  if (request.method === "GET" && route === "contexts") {
    sendJson(response, 200, await registry.list());
  } else if (request.method === "GET" && route.startsWith("requests/")) {
    sendJson(response, 200, registry.status(decodeURIComponent(route.slice(9))));
  } else if (request.method === "POST" && ["register", "unregister", "get", "apply"].includes(route)) {
    const result = await registry[route](await readJson(request));
    sendJson(response, route === "apply" ? 202 : 200, result);
  } else sendJson(response, 404, { error: "metadata_desktop_route_not_found" });
}
