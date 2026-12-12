import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute } from "node:path";
import { AppError } from "./util.mjs";
import { getLogger } from "./logging.mjs";

const ACTIONS = new Set(["operations", "session_create", "session_inspect", "session_import", "session_process", "session_prepare_download"]);
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_BYTES = 16 * 1024;
const MAX_INPUT_BYTES = 256 * 1024;

/** Reuse the packaged metadata engine; no shell, Python installation or GUI. */
export async function runMetadataRequest(request, { signal, timeoutMs = 120_000 } = {}) {
  if (!ACTIONS.has(request?.action) || Object.hasOwn(request, "operationModules")) {
    throw new AppError("不支持的项目操作。", "INVALID_INPUT", 400);
  }
  if (signal?.aborted) throw new AppError("项目操作已取消。", "CANCELLED", 499);
  const configured = process.env.PANOON_METADATA_RUNTIME_BIN || process.env.PANOON_MAPILLARY_RUNTIME || "";
  // The launcher gives the bundled CPython and the data engine's fetch.py; a frozen runtime has no script.
  const configuredScript = process.env.PANOON_METADATA_RUNTIME_BIN ? process.env.PANOON_METADATA_RUNTIME_SCRIPT || "" : "";
  if (!isAbsolute(configured) || (configuredScript && !isAbsolute(configuredScript))) {
    throw new AppError("项目功能需要桌面应用内置的元信息运行时。请使用已安装的 panoon.exe mcp。", "CONFIG_INVALID", 400);
  }
  let runtime;
  let script = null;
  try {
    runtime = await realpath(configured);
    await access(runtime, constants.X_OK);
    if (configuredScript) {
      script = await realpath(configuredScript);
      await access(script, constants.R_OK);
    }
  } catch {
    throw new AppError("找不到内置元信息运行时，请修复或重新安装 PanoOne。", "CONFIG_INVALID", 400);
  }
  const input = JSON.stringify(request);
  if (Buffer.byteLength(input) > MAX_INPUT_BYTES) throw new AppError("项目操作参数过大。", "PAYLOAD_TOO_LARGE", 413);
  // The launcher gives MCP its own process identity. A native engine must not
  // inherit that identity and try to reopen the MCP process's log lease.
  const logger = getLogger();
  await logger.ready.catch(() => {});
  const childLogging = logger.childEnvironment?.() ?? {
    PANOON_LOG_PROCESS_ID: randomUUID(),
    PANOON_LOG_PARENT_PROCESS_ID: process.env.PANOON_LOG_PROCESS_ID || "",
  };

  return new Promise((resolve, reject) => {
    // -B: no bytecode written into the installed app; -s: no user site-packages.
    // PYTHONHOME and PYTHONPATH would point the bundled interpreter at another Python.
    const environment = { ...process.env, ...childLogging, PYTHONIOENCODING: "utf-8" };
    if (script) for (const key of Object.keys(environment)) if (/^PYTHON(HOME|PATH)$/i.test(key)) delete environment[key];
    const child = spawn(runtime, script ? ["-B", "-s", "-u", script] : [], {
      windowsHide: true, shell: false, stdio: ["pipe", "pipe", "pipe"],
      env: environment,
    });
    let workspace, pending = "", outputBytes = 0, errorText = "", failure;
    const stop = error => { failure ??= error; child.kill(); };
    const abort = () => stop(new AppError("项目操作已取消。", "CANCELLED", 499));
    const timer = setTimeout(() => stop(new AppError("项目操作超时；请检查项目状态后再重试。", "TIMEOUT", 504)), Math.min(300_000, Math.max(100, timeoutMs)));
    signal?.addEventListener("abort", abort, { once: true });
    const line = value => {
      if (!value.trim()) return;
      let event;
      try { event = JSON.parse(value); }
      catch { stop(new AppError("元信息运行时返回了无效的 JSON 事件。", "UPSTREAM_ERROR", 502)); return; }
      if (event.workspace && typeof event.workspace === "object" && !Array.isArray(event.workspace)) workspace = event.workspace;
      if (event.error) failure ??= new AppError(String(event.error?.message || event.error).slice(0, 1000), "INVALID_INPUT", 400);
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      outputBytes += Buffer.byteLength(chunk);
      if (outputBytes > MAX_OUTPUT_BYTES) { stop(new AppError("项目结果过大，请分批查看或减少处理范围。", "PAYLOAD_TOO_LARGE", 413)); return; }
      pending += chunk;
      let boundary;
      while ((boundary = pending.indexOf("\n")) >= 0) {
        line(pending.slice(0, boundary));
        pending = pending.slice(boundary + 1);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", chunk => { errorText = (errorText + chunk).slice(-MAX_ERROR_BYTES); });
    child.stdin.on("error", () => {}); // A rejected request may close stdin early.
    child.once("error", error => { failure ??= new AppError(`无法启动元信息运行时：${error.code || "spawn failed"}`, "SERVICE_UNAVAILABLE", 503); });
    child.once("close", code => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (pending && !failure) line(pending);
      if (!failure && code !== 0) {
        const message = errorText.trim().split(/\r?\n/).filter(Boolean).at(-1) || `exit ${code}`;
        failure = new AppError(`项目操作失败：${message.slice(0, 1000)}`, /占用|lock|Timeout/.test(message) ? "CONFLICT" : "INVALID_INPUT", 400);
      }
      if (failure) reject(failure);
      else if (!workspace) reject(new AppError("元信息运行时没有返回项目结果。", "UPSTREAM_ERROR", 502));
      else resolve(workspace);
    });
    child.stdin.end(input);
    if (signal?.aborted) abort();
  });
}
