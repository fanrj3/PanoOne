import { rmdir, open, readdir, stat, lstat, unlink, readFile, rm } from "node:fs/promises";
import { mkdirSync, readFileSync, writeFileSync, openSync, fsyncSync, closeSync } from "node:fs";
import { join, isAbsolute, dirname, basename, resolve } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { writeFile as writeFileAtomic, writeFileSync as writeFileAtomicSync } from "atomically";
import { execFileSync } from "node:child_process";
import { loggingSettings } from "./settings.js";
import { UUID } from "./context.js";
import native from "fs-native-extensions";

export function diagnosticsDirectory() {
  if (process.env.PANOON_DIAGNOSTICS_DIR) {
    if (!isAbsolute(process.env.PANOON_DIAGNOSTICS_DIR)) throw new Error("PANOON_DIAGNOSTICS_DIR 必须为绝对路径");
    return process.env.PANOON_DIAGNOSTICS_DIR;
  }
  const base = process.platform === "win32" ? process.env.LOCALAPPDATA
    : process.platform === "darwin" ? join(homedir(), "Library", "Application Support")
      : process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share");
  if (!base) throw new Error("无法确定用户数据目录");
  return join(base, "PanoOn", "diagnostics");
}

export const STORAGE_WAIT_TIMEOUT_MS = 30_000;

const maintenanceIssues = new Map();
export function noteMaintenanceIssue(root, operation, error, path = root) {
  let issues = maintenanceIssues.get(root);
  if (!issues) { issues = new Map(); maintenanceIssues.set(root, issues); }
  const key = `${operation}:${path}`;
  const code = String(error.code ?? "DIAGNOSTICS_MAINTENANCE_FAILED");
  if (issues.get(key)?.code !== code) process.stderr.write(`PanoOn DIAGNOSTICS_MAINTENANCE_FAILED ${operation} ${code}\n`);
  issues.set(key, { operation, code, file: basename(path), timestamp: new Date().toISOString() });
  if (issues.size > 16) issues.delete(issues.keys().next().value);
}
export function maintenanceWarnings(root) {
  return [...(maintenanceIssues.get(root)?.values() ?? [])];
}
export function clearMaintenanceIssue(root, operation, path = root) {
  maintenanceIssues.get(root)?.delete(`${operation}:${path}`);
}
export async function removeRetainedPath(root, path, { recursive = false } = {}) {
  try {
    if (recursive) await rm(path, { recursive: true });
    else await unlink(path);
    clearMaintenanceIssue(root, "retention", path);
    return "removed";
  } catch (error) {
    if (error.code === "ENOENT") { clearMaintenanceIssue(root, "retention", path); return "missing"; }
    if (!["EPERM", "EACCES", "EBUSY", "ENOTEMPTY"].includes(error.code)) throw error;
    noteMaintenanceIssue(root, "retention", error, path);
    return "blocked";
  }
}

const localLocks = new Map();
export async function tryLockDirectory(path) {
  const file = await open(`${path}.lock`, "a+", 0o600);
  try {
    if (native.tryLock(file.fd)) return () => file.close();
  } catch (error) { await file.close(); throw error; }
  await file.close();
  return null;
}
export async function lockDirectory(path) {
  const previous = localLocks.get(path) ?? Promise.resolve();
  let releaseLocal;
  const current = new Promise((resolve) => { releaseLocal = resolve; });
  localLocks.set(path, current);
  await previous;
  try {
    const release = await acquireDirectory(path);
    return async () => {
      try { await release(); }
      finally { releaseLocal(); if (localLocks.get(path) === current) localLocks.delete(path); }
    };
  } catch (error) { releaseLocal(); if (localLocks.get(path) === current) localLocks.delete(path); throw error; }
}

async function acquireDirectory(path, timeout = STORAGE_WAIT_TIMEOUT_MS) {
  const deadline = performance.now() + timeout;
  const file = await open(`${path}.lock`, "a+", 0o600);
  try {
    while (!native.tryLock(file.fd)) {
      if (performance.now() >= deadline) throw Object.assign(new Error(`诊断文件锁等待超过允许时间：${path}`), { code: "LOG_LOCK_TIMEOUT" });
      await delay(10);
    }
    return () => file.close();
  } catch (error) { await file.close(); throw error; }
}

export function acquireProcessLease(path) {
  const fd = openSync(path, "wx+", 0o600);
  try { if (!native.tryLock(fd)) throw new Error("进程日志已经存在写入者"); }
  catch (error) { closeSync(fd); throw error; }
  return () => closeSync(fd);
}

export async function processLeaseRunning(directory, pid, protocol) {
  if (protocol !== "os-v1") return processRunning(pid);
  let file;
  try { file = await open(join(directory, "process.lock"), "r+"); }
  catch (error) { if (error.code === "ENOENT") return processRunning(pid); throw error; }
  try { return !native.tryLock(file.fd); } finally { await file.close(); }
}

export async function exportSlot(root, signal) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    for (let index = 0; index < 2; index += 1) {
      try { return await acquireDirectory(join(root, `export-${index}.guard`), 0); }
      catch (error) { if (error.code !== "LOG_LOCK_TIMEOUT") throw error; }
    }
    await delay(20);
  }
  throw new Error("报告生成队列等待超过 60 秒");
}

export function processRunning(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === "ESRCH") return false; if (error.code === "EPERM") return true; throw error; }
}

export const atomicJson = (path, value) => writeFileAtomic(path, JSON.stringify(value), { mode: 0o600, fsync: true, fsyncWait: true, timeout: 250 });
export const atomicJsonSync = (path, value) => writeFileAtomicSync(path, JSON.stringify(value), { mode: 0o600, fsync: true, fsyncWait: true, timeout: 250 });

export async function markChildStopped(root, parent, processId, pid, outcome) {
  if (!/^[0-9a-f-]{36}$/i.test(processId) || !["cancelled", "shutdown"].includes(outcome)) throw new Error("子进程关闭参数无效");
  const directory = join(root, "runs", parent.runId, "processes", processId);
  const release = await lockDirectory(join(root, "recovery.guard"));
  try {
    const path = join(directory, "process.json");
    let state;
    try { state = JSON.parse(await readFile(path, "utf8")); }
    catch (error) { if (error.code === "ENOENT") return; throw error; }
    if (state.identity.processInstanceId !== processId || state.identity.parentProcessInstanceId !== parent.processInstanceId || state.identity.pid !== pid) throw new Error("子进程日志身份不匹配");
    if (state.state !== "running") return;
    if (await processLeaseRunning(directory, pid, state.identity.leaseProtocol)) throw new Error("子进程日志尚未关闭");
    await atomicJson(path, { ...state, state: "closed", outcome, endedAt: new Date().toISOString(), unconfirmedRange: {
      previous: state.unconfirmedRange, afterSequence: state.lastPersistedSequence, lastAcceptedSequence: null, reason: "父进程确认请求的停止已经完成，最后确认位置之后的数据未知" } });
  } finally { await release(); }
}

const WINDOWS_DIRECTORY_SECURITY_SCRIPT = `
$ErrorActionPreference='Stop'
$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$principals=@(@('S-1-5-18',$sid) | Select-Object -Unique)
function Test-PrivateDirectoryAcl($acl) {
  if (-not $acl.AreAccessRulesProtected) { return $false }
  $rules=@($acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]))
  if ($rules.Count -ne $principals.Count) { return $false }
  foreach ($principal in $principals) {
    $matching=@($rules | Where-Object { $_.IdentityReference.Value -eq $principal })
    if ($matching.Count -ne 1) { return $false }
    $rule=$matching[0]
    if ($rule.IsInherited -or $rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow -or $rule.FileSystemRights -ne [System.Security.AccessControl.FileSystemRights]::FullControl -or $rule.InheritanceFlags -ne ([System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit) -or $rule.PropagationFlags -ne [System.Security.AccessControl.PropagationFlags]::None) { return $false }
  }
  return $true
}
$acl=[System.IO.Directory]::GetAccessControl($env:PANOON_ACL_DIRECTORY,[System.Security.AccessControl.AccessControlSections]::Access)
if (Test-PrivateDirectoryAcl $acl) { Write-Output 'reused'; exit 0 }
$private=New-Object System.Security.AccessControl.DirectorySecurity
$sddl='D:P'+(($principals | ForEach-Object { '(A;OICI;FA;;;'+$_+')' }) -join '')
$private.SetSecurityDescriptorSddlForm($sddl,[System.Security.AccessControl.AccessControlSections]::Access)
[System.IO.Directory]::SetAccessControl($env:PANOON_ACL_DIRECTORY,$private)
$verified=[System.IO.Directory]::GetAccessControl($env:PANOON_ACL_DIRECTORY,[System.Security.AccessControl.AccessControlSections]::Access)
if (-not (Test-PrivateDirectoryAcl $verified)) { throw 'Diagnostic directory ACL verification failed' }
Write-Output 'hardened'
`;

export function secureDiagnosticsDirectory(root) {
  if (process.platform !== "win32") return;
  // Codex's managed Windows runner denies ACL inspection for workspace
  // folders. Production callers never set this debug-only QA switch.
  if (process.env.PANOON_DEV_SKIP_DIAGNOSTIC_ACL === "1") return "skipped-debug";
  // Reuse a verified private DACL: restricted callers may read/write the
  // directory while lacking permission to replace an already-correct ACL.
  const action = execFileSync(join(process.env.SystemRoot, "System32/WindowsPowerShell/v1.0/powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_DIRECTORY_SECURITY_SCRIPT], {
    encoding: "utf8", windowsHide: true, timeout: 5000, env: { ...process.env, PANOON_ACL_DIRECTORY: root }, stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  if (!["reused", "hardened"].includes(action)) throw new Error("Windows diagnostic directory security check returned an invalid result");
  return action;
}

export function initializeDirectories(root) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  secureDiagnosticsDirectory(root);
  for (const name of ["runs", "incidents", "reports", "staging", "error-refs"]) mkdirSync(join(root, name), { recursive: true, mode: 0o700 });
  const guard = openSync(join(root, "identity.guard.lock"), "a+", 0o600);
  const deadline = performance.now() + 5000;
  try {
    while (!native.tryLock(guard)) {
      if (performance.now() >= deadline) throw new Error("诊断文件锁等待超过允许时间");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
    const installation = join(root, "installation.json");
    try { writeFileSync(installation, JSON.stringify({ hostId: randomUUID() }), { flag: "wx", mode: 0o600 }); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    return JSON.parse(readFileSync(installation, "utf8")).hostId;
  } finally { closeSync(guard); }
}

export function appendEmergency(path, event) {
  const fd = openSync(path, "a", 0o600);
  try { writeFileSync(fd, JSON.stringify(event) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
}

export async function synchronizeFiles(directory) {
  for (const name of await readdir(directory)) {
    if (!/^events\.jsonl(?:\.[1-7])?$/.test(name)) continue;
    const path = join(directory, name);
    if (!(await stat(path)).isFile()) throw Object.assign(new Error("日志文件位置已经成为其他文件类型"), { code: "LOG_FILE_STATE_INVALID" });
    const file = await open(path, "a");
    try { await file.sync(); } finally { await file.close(); }
  }
}

export async function directoryUsage(root) {
  let bytes = 0;
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); }
  catch (error) { if (error.code === "ENOENT") return 0; throw error; }
  for (const entry of entries) {
    if (entry.isDirectory() && entry.name.endsWith(".guard")) continue;
    const path = join(root, entry.name);
    if (entry.isDirectory()) bytes += await directoryUsage(path);
    else if (entry.isFile()) {
      try { bytes += (await stat(path)).size; }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  }
  return bytes;
}

export async function cleanupReports(root) {
  root = await validateCleanupRoot(root);
  const release = await lockDirectory(join(root, "retention.guard"));
  try { await cleanupReportsLocked(root); } finally { await release(); }
}

export async function maintainLogs(root) {
  root = await validateCleanupRoot(root);
  const releaseMaintenance = await tryLockDirectory(join(root, "maintenance.guard"));
  if (!releaseMaintenance) return false;
  try {
    let previous;
    try { previous = JSON.parse(await readFile(join(root, "maintenance.json"), "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    if (previous) {
      if (!Number.isSafeInteger(previous.completedAtMillis)) throw new Error("日志维护时间无效");
      if (Date.now() - previous.completedAtMillis < 5000) return false;
    }
    const releaseRetention = await tryLockDirectory(join(root, "retention.guard"));
    if (!releaseRetention) return false;
    try {
      const releaseCapacity = await tryLockDirectory(join(root, "capacity.guard"));
      if (!releaseCapacity) return false;
      try {
        await cleanupStorageLocked(root);
        await atomicJson(join(root, "maintenance.json"), { completedAtMillis: Date.now() });
        return true;
      } finally { await releaseCapacity(); }
    } finally { await releaseRetention(); }
  } finally { await releaseMaintenance(); }
}

async function cleanupReportsLocked(root) {
  const release = await lockDirectory(join(root, "capacity.guard"));
  try { await cleanupStorageLocked(root); } finally { await release(); }
}

async function ordinaryDirectory(path) {
  try {
    const metadata = await lstat(path);
    // Node exposes Windows directory junctions as symbolic links in lstat.
    return metadata.isDirectory() && !metadata.isSymbolicLink();
  } catch (error) { if (error.code === "ENOENT") return false; throw error; }
}

async function validateCleanupRoot(root) {
  if (typeof root !== "string" || !isAbsolute(root)) throw new Error("日志清理范围无效");
  const normalized = resolve(root);
  if (!await ordinaryDirectory(normalized)) throw new Error("日志清理范围无效");
  return normalized;
}

async function ownedUuidDirectory(parent, path) {
  if (!isAbsolute(parent) || resolve(parent) !== parent || dirname(path) !== parent || !UUID.test(basename(path))) return false;
  if (!await ordinaryDirectory(parent)) throw new Error("日志清理范围无效");
  return ordinaryDirectory(path);
}

async function cleanupStorageLocked(root) {
    const settings = await loggingSettings(root);
    await cleanupStaging(root);
    const files = [];
    for (const name of await readdir(join(root, "reports"))) {
      if (!name.endsWith(".json")) continue;
      const path = join(root, "reports", name);
      const metadata = await stat(path);
      files.push({ path, bytes: metadata.size, time: metadata.mtimeMs });
    }
    files.sort((a, b) => a.time - b.time);
    let bytes = files.reduce((sum, item) => sum + item.bytes, 0);
    let count = files.length;
    for (const file of files) {
      if (Date.now() - file.time > settings.reportRetentionDays * 86400_000 || bytes > settings.reportBudgetBytes || count > settings.reportLimit) {
        await unlink(file.path); bytes -= file.bytes; count -= 1;
      }
    }
    if (!await ordinaryDirectory(join(root, "runs"))) throw new Error("日志清理范围无效");
    let usage = await directoryUsage(root) - await directoryUsage(join(root, "reports"));
    const incidents = [];
    const protectedRuns = new Set();
    for (const name of await readdir(join(root, "incidents"))) {
      if (!name.endsWith(".json")) continue;
      const { incidentId, reportId, runId, revision, state, lastSeenAtMillis } =
        JSON.parse(await readFile(join(root, "incidents", name), "utf8"));
      if (revision === 0 || ["pending", "collecting"].includes(state)) protectedRuns.add(runId);
      incidents.push({ incidentId, reportId, runId, revision, state, lastSeenAtMillis });
    }
    const runs = [];
    for (const id of await readdir(join(root, "runs"))) {
      const path = join(root, "runs", id), runPath = join(path, "run.json");
      if (!await ownedUuidDirectory(join(root, "runs"), path)) continue;
      let run;
      try {
        const registration = await lstat(runPath);
        if (!registration.isFile() || registration.isSymbolicLink()) continue;
        run = JSON.parse(await readFile(runPath, "utf8"));
      }
      catch (error) { if (error.code === "ENOENT") continue; throw error; }
      const time = (await stat(runPath)).mtimeMs;
      if (run.identity?.runId !== id || run.state !== "closed" || protectedRuns.has(id)) continue;
      if (!await ordinaryDirectory(join(path, "processes"))) continue;
      let protectedProcess = false;
      for (const processId of await readdir(join(path, "processes"))) {
        if (!await ownedUuidDirectory(join(path, "processes"), join(path, "processes", processId))) { protectedProcess = true; continue; }
        let state;
        try {
          const statePath = join(path, "processes", processId, "process.json");
          const registration = await lstat(statePath);
          if (!registration.isFile() || registration.isSymbolicLink()) { protectedProcess = true; continue; }
          state = JSON.parse(await readFile(statePath, "utf8"));
        }
        catch (error) { if (error.code === "ENOENT") { protectedProcess = true; continue; } throw error; }
        if (state.state === "running" || state.state === "abnormal" && !state.recoveryComplete
          || await processLeaseRunning(join(path, "processes", processId), state.identity.pid, state.identity.leaseProtocol)) protectedProcess = true;
      }
      if (!protectedProcess) runs.push({ id, path, time });
    }
    runs.sort((a, b) => a.time - b.time);
    for (const run of runs) if (usage > settings.logBudgetBytes || Date.now() - run.time > settings.logRetentionDays * 86400_000) {
      if (!await ownedUuidDirectory(join(root, "runs"), run.path)) continue;
      const registration = await lstat(join(run.path, "run.json"));
      if (!registration.isFile() || registration.isSymbolicLink()) continue;
      const registrationState = JSON.parse(await readFile(join(run.path, "run.json"), "utf8"));
      if (registrationState.identity?.runId !== run.id || registrationState.state !== "closed") continue;
      const bytes = await directoryUsage(run.path);
      await rm(run.path, { recursive: true }); usage -= bytes;
      await atomicJson(join(root, "retention.json"), { reason: "retention", runId: run.id, bytes, eventCount: null,
        sequenceRange: null, unknownReason: "历史文件已经超过保存范围", timestamp: new Date().toISOString() });
    }
    for (const name of await readdir(join(root, "reports"))) if (name.endsWith(".index")) {
      const path = join(root, "reports", name), index = JSON.parse(await readFile(path, "utf8"));
      if (index.legacyRoot) continue;
      try { await stat(join(root, "reports", index.filename)); }
      catch (error) { if (error.code !== "ENOENT") throw error; await unlink(path); }
    }
    const exists = async (path) => { try { await stat(path); return true; } catch (error) { if (error.code === "ENOENT") return false; throw error; } };
    const releaseIncidents = await lockDirectory(join(root, "incidents.guard"));
    try {
      for (const incident of incidents) {
        if (["pending", "collecting"].includes(incident.state) || incident.revision === 0
          || Date.now() - incident.lastSeenAtMillis < settings.reportRetentionDays * 86400_000
          || await exists(join(root, "runs", incident.runId)) || await exists(join(root, "reports", `${incident.reportId}.index`))) continue;
        await unlink(join(root, "incidents", `${incident.incidentId}.json`));
      }
      for (const name of await readdir(join(root, "error-refs"))) if (name.endsWith(".json")) {
        const path = join(root, "error-refs", name), reference = JSON.parse(await readFile(path, "utf8"));
        if (!await exists(join(root, "runs", reference.runId)) && !await exists(join(root, "incidents", `${reference.incidentId}.json`))) await unlink(path);
      }
    } finally { await releaseIncidents(); }
    const remote = join(root, "remote");
    if (await exists(remote)) for (const process of await readdir(remote, { withFileTypes: true })) if (process.isDirectory() && /^[0-9a-f-]{36}$/i.test(process.name)) {
      const directory = join(remote, process.name);
      for (const request of await readdir(directory, { withFileTypes: true })) if (request.isDirectory() && /^[0-9a-f-]{36}$/i.test(request.name)) {
        const source = join(directory, request.name), statePath = join(source, "source.json");
        if (!await exists(statePath)) continue;
        const state = JSON.parse(await readFile(statePath, "utf8"));
        if (state.controllerRunId && !await exists(join(root, "runs", state.controllerRunId))) {
          await rm(source, { recursive: true });
        }
      }
      if ((await readdir(directory)).length === 0) await rmdir(directory);
    }
}

async function cleanupStaging(root) {
  const releaseFirst = await tryLockDirectory(join(root, "export-0.guard"));
  if (!releaseFirst) return;
  try {
    const releaseSecond = await tryLockDirectory(join(root, "export-1.guard"));
    if (!releaseSecond) return;
    try {
      const directory = join(root, "staging");
      if (!await ordinaryDirectory(directory)) throw new Error("报告生成文件清理范围无效");
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        if (!entry.isDirectory() || !UUID.test(entry.name)) continue;
        const path = join(directory, entry.name);
        if (!await ownedUuidDirectory(directory, path)) continue;
        await rm(path, { recursive: true });
      }
    } finally { await releaseSecond(); }
  } finally { await releaseFirst(); }
}

export async function captureSnapshot(path, target) {
  const file = await open(path, "r");
  try {
    const metadata = await file.stat();
    if (!metadata.isFile()) throw new Error("日志快照来源必须为文件");
    return { file, target, length: metadata.size };
  } catch (error) { await file.close(); throw error; }
}

export async function copySnapshot(snapshot) {
  const { file, target, length } = snapshot;
  try {
    const output = await open(target, "wx", 0o600);
    try {
      const buffer = Buffer.alloc(256 * 1024);
      let position = 0;
      while (position < length) {
        const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, length - position), position);
        if (!bytesRead) throw new Error("日志快照来源在复制完成前结束");
        await output.writeFile(buffer.subarray(0, bytesRead));
        position += bytesRead;
      }
    } finally { await output.close(); }
  } finally { await file.close(); }
}
