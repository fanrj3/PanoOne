import { isAbsolute, relative, resolve, sep } from "node:path";

export class AppError extends Error {
  constructor(message, code = "INTERNAL", status = 500, extra = {}) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.status = status;
    Object.assign(this, extra);
  }
}

export function asAppError(error) {
  if (error instanceof AppError) return error;
  if (error?.name === "AbortError") return new AppError("请求已取消。", "CANCELLED", 499);
  return new AppError(error?.message || String(error), "UPSTREAM_ERROR", 502);
}

export function fail(message, code, status = 400, extra = {}) {
  throw new AppError(message, code, status, extra);
}

export function requireString(value, name, { max = 4096 } = {}) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) fail(`${name} 不能为空。`, "INVALID_INPUT");
  if (text.length > max) fail(`${name} 过长（最大 ${max}）。`, "INVALID_INPUT");
  return text;
}

export function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function validateUserPath(value, { roots = [], mustBeAbsolute = false } = {}) {
  const text = requireString(value, "path", { max: 4096 });
  if (text.includes("\0")) fail("路径包含非法字符。", "OUTPUT_PATH_DENIED");
  if (process.platform === "win32") {
    if (/^\\\\[?.]\\/.test(text) || /^\\\\/.test(text) && !/^\\\\[^\\]/.test(text)) fail("不允许设备路径或 UNC 路径。", "OUTPUT_PATH_DENIED");
    if (/^[A-Za-z]:[^\\/]/.test(text)) fail("Windows 路径必须为绝对路径。", "OUTPUT_PATH_DENIED");
    if (/(^|[\\/])[^\\/]*:[^\\/]*$/.test(text.replace(/^[A-Za-z]:/, ""))) fail("路径包含非法 ADS 流。", "OUTPUT_PATH_DENIED");
  }
  const absolute = resolve(text);
  if (mustBeAbsolute && !isAbsolute(text)) fail("必须使用绝对路径。", "OUTPUT_PATH_DENIED");
  if (roots.length) {
    const ok = roots.some((root) => {
      const rel = relative(root, absolute);
      return rel === "" || (!rel.startsWith("..") && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
    });
    if (!ok) fail("路径不在允许的输出根内。", "OUTPUT_PATH_DENIED");
  }
  return absolute;
}

export function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
