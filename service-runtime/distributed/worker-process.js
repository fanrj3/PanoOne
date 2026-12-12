import { statSync } from "node:fs";
import { execFile, spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

import { REPO_ROOT, SERVICE_RUNTIME_DIR } from "../util/paths.js";
import { getLogger } from "../observability/logger.js";
import { getContext } from "../observability/context.js";
import { observeStderr } from "../observability/stderr.js";
import { INTEGRATED_WORKER_NODE_ID } from "./workers.js";

export function integratedWorkerBinaryCandidates({ configuredPath = "", platform = process.platform,
  repoRoot = REPO_ROOT, serviceRuntimeDir = SERVICE_RUNTIME_DIR, execPath = process.execPath } = {}) {
  const executable = platform === "win32" ? "panoon-worker.exe" : "panoon-worker";
  const bundledName = platform === "win32"
    ? "panoon-worker-x86_64-pc-windows-msvc.exe"
    : "panoon-worker-x86_64-unknown-linux-gnu";
  return [...new Set([
    configuredPath,
    // externalBin is installed beside the desktop and Node executables, not
    // inside service-runtime or the development-only src-tauri directory.
    join(repoRoot, executable),
    join(dirname(execPath), executable),
    join(repoRoot, "src-tauri", "binaries", bundledName),
    join(repoRoot, "src-tauri", "target", "release", executable),
    join(serviceRuntimeDir, executable),
  ].filter(Boolean))];
}

export function resolveIntegratedWorkerBinary(configuredPath = "", layout = {}) {
  const candidates = integratedWorkerBinaryCandidates({ ...layout, configuredPath });
  const resolved = candidates.find((candidate) => {
    try { return statSync(candidate).isFile(); } catch { return false; }
  });
  if (!resolved) throw new Error("PanoOn Worker runtime is unavailable.");
  return resolved;
}

export function executeResolvedPlan({ workerBinary, input, signal }) {
  const plan = typeof input.plan === "string" ? input.plan : JSON.stringify(input.plan);
  return requestWorker(workerBinary, "execute-plan", { ...input, plan }, signal);
}

export async function withPlanWorker(workerBinary, signal, run) {
  const logger = getLogger();
  const child = spawn(workerBinary, ["execute-plan", "--stream"], {
    env: { ...process.env, ...logger.childEnvironment() }, signal, windowsHide: true,
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const replies = lines[Symbol.asyncIterator]();
  let failure;
  const recordFailure = (error) => { failure ??= error; };
  child.on("error", recordFailure);
  child.stdin.on("error", recordFailure);
  const finished = new Promise((resolve) => child.once("close", resolve));
  observeStderr(child.stderr, logger, child.pid, getContext());
  try {
    const ready = await replies.next();
    signal.throwIfAborted();
    // Older bundled Workers reject the new flag before receiving any input.
    if (ready.done && await finished === 2) return await run(executeResolvedPlan);
    if (ready.value !== '{"ready":true}') throw failure ?? new Error("Worker did not start the transfer stream");
    await run(async ({ input }) => {
      signal.throwIfAborted();
      if (failure) throw failure;
      const plan = typeof input.plan === "string" ? input.plan : JSON.stringify(input.plan);
      child.stdin.write(`${JSON.stringify({ ...input, plan })}\n`);
      const reply = await replies.next();
      signal.throwIfAborted();
      if (reply.done) throw failure ?? new Error("Worker ended the transfer stream before returning a result");
      if (Buffer.byteLength(reply.value) > 8 * 1024 * 1024) throw new Error("Worker transfer result exceeds its size limit");
      return JSON.parse(reply.value);
    });
  } finally {
    child.stdin.end();
    await finished;
    lines.close();
  }
  if (await finished !== 0) throw failure ?? new Error("Worker transfer stream failed to close");
}

export function importIndexedImages({ workerBinary, input, signal }) {
  return requestWorker(workerBinary, "import-indexed-images", input, signal);
}

function requestWorker(workerBinary, command, input, signal) {
  const payload = JSON.stringify(input);
  const logger = getLogger();
  const context = getContext();
  return new Promise((resolve, reject) => {
    const child = execFile(workerBinary, [command], {
      env: { ...process.env, ...logger.childEnvironment() },
      signal,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
    }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error("Worker returned an invalid transfer result"));
      }
    });
    observeStderr(child.stderr, logger, child.pid, context);
    child.stdin.on("error", (error) => {
      if (error.code !== "EPIPE") reject(error);
    });
    child.stdin.end(payload);
  });
}

export function startIntegratedWorkerProcess({ spawnImpl, workerBinary, serverUrl, pairingCode, nodeName, workers, tempDir, network }) {
  const safeName = String(nodeName ?? "PanoOn Local Worker").trim().slice(0, 80) || "PanoOn Local Worker";
  const workerCount = Math.max(1, Math.min(128, Math.floor(Number(workers ?? 8) || 8)));
  const args = [
    "run", "--server", serverUrl, "--pairing-code", pairingCode,
    "--name", safeName, "--workers", String(workerCount), "--node-id", INTEGRATED_WORKER_NODE_ID,
    "--interval-ms", "250", "--max-tasks", "0", "--real",
  ];
  const cacheDir = String(tempDir ?? "").trim();
  const proxyMode = network?.mode ?? "auto";
  if (!["auto", "manual", "direct"].includes(proxyMode)) throw new Error("代理模式无效");
  args.push("--proxy-mode", proxyMode);
  if (proxyMode === "manual") args.push("--proxy-url", String(network.url));
  if (cacheDir && cacheDir.length <= 1024 && !cacheDir.includes("\0")) args.push("--temp-dir", cacheDir);
  const logger = getLogger();
  const context = getContext();
  const child = spawnImpl(workerBinary, args, {
    env: { ...process.env, ...logger.childEnvironment(),
      PANOON_WORKER_PROXY_ROUTE: proxyMode === "direct" ? "direct" : proxyMode },
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  });
  observeStderr(child.stderr, logger, child.pid, context);
  child.on("exit", (code, signal) => { void logger.recordEvent("info", "process.child.finished", "Worker 进程结束", { childPid: child.pid, exitCode: code, signal }, context); });
  return child;
}
