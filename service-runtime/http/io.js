import { MAX_BODY_BYTES } from "../util/env.js";
import { pipeline } from "node:stream/promises";

export function applyRequestOrigin(request, response, allowedOrigins) {
  const origin = request.headers.origin;
  if (!origin) return true;
  if (typeof origin !== "string" || !allowedOrigins.has(origin)) {
    sendJson(response, 403, { error: "service_origin_forbidden" });
    return false;
  }
  response.panoonCorsHeaders = {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, PUT, PATCH, OPTIONS",
    "access-control-allow-headers": "Content-Type, Authorization, X-PanoOn-Pairing-Code, X-PanoOn-Trace-Id, X-PanoOn-Operation-Id, X-PanoOn-Origin-Run-Id, X-PanoOn-Request-Id",
    "vary": "Origin",
  };
  return true;
}

export function serviceAllowedOrigins(configured = process.env.PANOON_ALLOWED_ORIGINS ?? "") {
  const values = ["http://127.0.0.1:1420", "http://localhost:1420", "http://127.0.0.1:4173", "http://localhost:4173",
    ...configured.split(",").map(value => value.trim()).filter(Boolean)];
  return new Set(values.map(value => {
    const parsed = new URL(value);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || value !== parsed.origin) {
      throw new Error("PANOON_ALLOWED_ORIGINS 必须包含以逗号分隔的完整 HTTP 或 HTTPS origin。");
    }
    return parsed.origin;
  }));
}

export async function readJson(request) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    request.panoonBytesRead = size;
    if (size > MAX_BODY_BYTES) {
      throw new Error("Request body is too large.");
    }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

export async function readBinary(request, maxBytes) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) {
      throw new Error("Artifact body is too large.");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function sendJson(response, status, data) {
  return sendJsonBytes(response, status, JSON.stringify(data));
}

export function sendJsonBytes(response, status, data) {
  response.panoonBytesWritten = Buffer.byteLength(data);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...response.panoonCorsHeaders,
  });
  response.end(data);
}

export async function sendJsonStream(response, source, headers = {}) {
  response.panoonBytesWritten = 0;
  source.on("data", (chunk) => { response.panoonBytesWritten += Buffer.byteLength(chunk); });
  response.writeHead(200, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...response.panoonCorsHeaders,
    ...headers,
  });
  await pipeline(source, response);
}

export function sendBinary(response, status, data) {
  response.panoonBytesWritten = data.length;
  response.writeHead(status, {
    "content-type": "application/octet-stream",
    "content-length": String(data.length),
    "cache-control": "no-store",
    ...response.panoonCorsHeaders,
    "access-control-expose-headers": "content-length",
  });
  response.end(data);
}

export function isLoopbackRequest(request) {
  const address = String(request.socket.remoteAddress ?? "");
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}
