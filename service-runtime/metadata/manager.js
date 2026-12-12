import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import split from "split2";
import { getContext } from "../observability/context.js";
import { getLogger } from "../observability/logger.js";
import { redactText } from "../observability/redaction.js";
import { dataEngineArgs, findBundledRuntime, withoutPythonOverrides } from "../python-runtime.js";

const MAX_RESULT_BYTES = 4 * 1024 * 1024;
const TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted"]);
const repository = fileURLToPath(new URL("../../", import.meta.url));
const taskFilePattern = /^[a-f0-9-]{36}\.json$/;
const interruptedError = { code: "controller_stopped", message: "控制器在任务完成前停止，可重新提交原采集范围。" };

/** [command, args, bundled]: an explicit runtime, a development Python, the bundled CPython, or the frozen fallback. */
export function runtimeCommand() {
  if (process.env.PANOON_MAPILLARY_RUNTIME) return [process.env.PANOON_MAPILLARY_RUNTIME, [], false];
  if (process.env.PANOON_MAPILLARY_PYTHON) {
    const script = join(repository, "mapillary-runtime", "fetch.py");
    if (!existsSync(script)) throw new Error("元信息 Python 程序不存在。");
    return [process.env.PANOON_MAPILLARY_PYTHON, ["-u", script], false];
  }
  const bundled = findBundledRuntime();
  if (bundled) return [bundled.python, dataEngineArgs(bundled.script), true];
  // A platform that cannot use the bundled CPython keeps the frozen data engine (design §7.3).
  const executable = process.platform === "win32" ? "panoon-mapillary.exe" : "panoon-mapillary";
  const directory = dirname(process.execPath);
  const candidates = [join(directory, "panoon-mapillary-runtime", executable),
    join(directory, "resources", "panoon-mapillary-runtime", executable),
    join(directory, "..", "Resources", "panoon-mapillary-runtime", executable),
    join(repository, "panoon-mapillary-runtime", executable), join(directory, executable)];
  const binary = candidates.find(existsSync);
  if (!binary) throw new Error("元信息处理需要安装包中的 python-runtime，或配置 PANOON_MAPILLARY_PYTHON。");
  return [binary, [], false];
}

async function terminateTree(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    await new Promise((resolve, reject) => {
      const killer = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
      killer.once("error", reject);
      killer.once("exit", code => code === 0 || child.exitCode !== null || child.signalCode !== null
        ? resolve() : reject(new Error("无法终止元信息进程及其子进程。")));
    });
  } else {
    try { process.kill(-child.pid, "SIGKILL"); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
  }
}

export function createMetadataManager({ taskStateDir } = {}) {
  const jobs = new Map();
  let closing = false;
  const snapshot = job => ({ jobId: job.id, state: job.state, action: job.action,
    createdAtMillis: job.createdAt, finishedAtMillis: job.finishedAt ?? null,
    progress: job.progress, ...(job.result === undefined ? {} : { result: job.result }),
    ...(job.error ? { error: job.error } : {}), ...(job.persistenceWarning ? { persistenceWarning: job.persistenceWarning } : {}) });
  const statePath = (id) => join(taskStateDir, `${id}.json`);
  function persist(job) {
    mkdirSync(taskStateDir, { recursive: true });
    const path = statePath(job.id);
    const temporary = `${path}.${randomUUID()}.part`;
    try {
      writeFileSync(temporary, JSON.stringify({ version: 1, job: snapshot(job) }), { flag: "wx", mode: 0o600 });
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
  function saveState(job) {
    job.persistenceWarning = undefined;
    try { persist(job); }
    catch { job.persistenceWarning = "metadata_task_state_unavailable"; }
  }
  let stateFiles = [];
  if (taskStateDir) {
    try { stateFiles = readdirSync(taskStateDir).filter((name) => taskFilePattern.test(name)); }
    catch { /* Submission reports an unavailable state directory if it cannot be created or written. */ }
  }
  if (stateFiles.length) {
    const restored = [];
    for (const file of stateFiles) {
      try {
        const { version, job } = JSON.parse(readFileSync(join(taskStateDir, file), "utf8"));
        if (version !== 1 || job?.jobId !== file.slice(0, -5) || job.action !== "source_discover"
          || !Number.isFinite(job.createdAtMillis)
          || (!TERMINAL.has(job.state) && !["running", "cancelling"].includes(job.state))) continue;
        const stopped = !TERMINAL.has(job.state);
        const restoredJob = {
          id: job.jobId, action: job.action, createdAt: job.createdAtMillis, persistent: true,
          state: stopped ? "interrupted" : job.state, finishedAt: stopped ? Date.now() : job.finishedAtMillis,
          progress: job.progress ?? null, result: job.result, error: stopped ? interruptedError : job.error,
        };
        if (stopped) saveState(restoredJob);
        restored.push(restoredJob);
      } catch { /* An unreadable job does not prevent the controller from opening the others. */ }
    }
    restored.sort((left, right) => left.createdAt - right.createdAt);
    for (const job of restored.slice(-32)) jobs.set(job.id, job);
  }
  const get = id => {
    const job = jobs.get(id);
    if (!job) throw Object.assign(new Error("元信息任务不存在或已经清理。"), { status: 404 });
    return job;
  };
  function createJob(action) {
    if (closing) throw Object.assign(new Error("元信息服务正在关闭。"), { status: 503 });
    if ([...jobs.values()].filter(job => !TERMINAL.has(job.state)).length >= 8) {
      throw Object.assign(new Error("元信息并发任务已达到 8 个，请等待正在执行的任务。"), { status: 429 });
    }
    while (jobs.size >= 32) {
      const previous = [...jobs.values()].find(job => TERMINAL.has(job.state));
      if (!previous) break;
      if (previous.persistent) {
        try { rmSync(statePath(previous.id), { force: true }); } catch { /* Retention does not prevent a new task. */ }
      }
      jobs.delete(previous.id);
    }
    const job = { id: randomUUID(), action, state: "running", createdAt: Date.now(), progress: null, cancelled: false };
    jobs.set(job.id, job);
    return job;
  }
  function submitTask(action, operation, { persistent = false } = {}) {
    const job = createJob(action);
    job.persistent = Boolean(persistent && taskStateDir);
    if (job.persistent) {
      try { persist(job); }
      catch {
        jobs.delete(job.id);
        throw Object.assign(new Error("无法保存后台任务状态。"), { status: 503, code: "metadata_task_state_unavailable" });
      }
    }
    const controller = new AbortController();
    let lastSave = job.createdAt;
    job.stop = () => controller.abort();
    job.done = (async () => {
      try {
        job.result = await operation({
          signal: controller.signal,
          onProgress: (value) => {
            if (job.cancelled) return;
            job.progress = value;
            const now = Date.now();
            if (job.persistent && now - lastSave >= 2_000) {
              saveState(job);
              lastSave = now;
            }
          },
        });
        job.state = "completed";
      } catch (error) {
        job.state = job.interrupted ? "interrupted" : job.cancelled ? "cancelled" : "failed";
        if (job.interrupted) job.error = interruptedError;
        else if (!job.cancelled) job.error = { code: error.data?.code ?? error.code ?? "metadata_operation_failed", message: redactText(error.message) };
      } finally {
        job.finishedAt = Date.now();
        if (job.persistent) saveState(job);
      }
    })();
    return snapshot(job);
  }
  function submit(action, body) {
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("元信息请求必须为对象。");
    if (Object.hasOwn(body, "action")) throw new Error("action 由接口地址确定。");
    const [command, args, bundled] = runtimeCommand();
    const job = createJob(action);
    const request = { ...body, action, operationId: job.id, diagnosticsContext: { ...getContext(), operationId: job.id } };
    job.done = (async () => {
      let result;
      let failure;
      let stderr = "";
      const child = spawn(command, args, { windowsHide: true, detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"], env: { ...(bundled ? withoutPythonOverrides(process.env) : process.env), ...getLogger().childEnvironment(), PYTHONIOENCODING: "utf-8" } });
      job.child = child;
      const stop = () => {
        job.termination ??= terminateTree(child);
        return job.termination;
      };
      job.stop = stop;
      const exited = new Promise(resolve => {
        child.once("error", error => { failure ??= error; });
        child.once("close", (code, signal) => resolve({ code, signal }));
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-16384); });
      child.stdin.on("error", error => { failure ??= error; });
      const frames = child.stdout.pipe(split(JSON.parse, { maxLength: MAX_RESULT_BYTES, skipOverflow: false }));
      frames.on("data", event => {
        if (!event || typeof event !== "object" || Array.isArray(event)) {
          failure ??= new Error("元信息程序输出必须为 JSON 对象。");
          void stop().catch(error => { failure ??= error; });
          return;
        }
        if (Buffer.byteLength(JSON.stringify(event)) > MAX_RESULT_BYTES) {
          failure ??= new Error("元信息结果超过 4 MiB，请通过导出文件读取完整数据。");
          void stop().catch(error => { failure ??= error; });
          return;
        }
        if (event.workspace !== undefined) result = event.workspace;
        else if (Buffer.byteLength(JSON.stringify(event)) <= 16384) job.progress = event;
      });
      frames.on("error", error => { failure ??= error; void stop().catch(error => { failure ??= error; }); });
      const timeout = setTimeout(() => {
        failure ??= new Error("元信息操作超过 30 分钟，请检查处理函数。");
        void stop().catch(error => { failure ??= error; });
      }, 30 * 60 * 1000);
      timeout.unref();
      child.stdin.end(JSON.stringify(request));
      const exit = await exited;
      clearTimeout(timeout);
      if (job.termination) await job.termination;
      if (job.cancelled) job.state = "cancelled";
      else if (failure || exit.code !== 0 || result === undefined) {
        job.state = "failed";
        job.error = { code: "metadata_operation_failed", message: redactText(failure?.message
          ?? (stderr.trim() || `元信息程序退出：${exit.code ?? exit.signal}；缺少结果。`)) };
      } else { job.state = "completed"; job.result = result; }
      job.finishedAt = Date.now();
      return snapshot(job);
    })().catch(error => {
      job.state = "failed"; job.finishedAt = Date.now();
      job.error = { code: "metadata_process_failed", message: redactText(error.message) };
      return snapshot(job);
    });
    return snapshot(job);
  }
  async function cancel(id) {
    const job = get(id);
    if (!TERMINAL.has(job.state)) {
      job.cancelled = true;
      job.state = "cancelling";
      await job.stop();
      await job.done;
    }
    return snapshot(job);
  }
  return { submit, submitTask, list: () => [...jobs.values()].map(snapshot), inspect: id => snapshot(get(id)), cancel,
    async result(id) {
      const job = get(id);
      await job.done;
      if (job.state !== "completed") throw Object.assign(new Error(job.error?.message ?? "元信息操作已经取消。"), { status: job.cancelled ? 409 : 422 });
      return job.result;
    },
    async shutdown() {
      closing = true;
      const active = [...jobs.values()].filter(job => !TERMINAL.has(job.state));
      for (const job of active) if (job.persistent && !job.cancelled) job.interrupted = true;
      await Promise.all(active.map(job => cancel(job.id)));
    } };
}
