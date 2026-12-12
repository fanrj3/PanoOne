import { readdir, readFile, stat, unlink } from "node:fs/promises";
import { join, basename } from "node:path";
import { lockDirectory, tryLockDirectory, atomicJson, processLeaseRunning, removeRetainedPath } from "./storage.js";
import { loggingSettings } from "./settings.js";

export async function reserveEvents(root, directory, required) {
  // Capacity maintenance can scan historical runs on a slow disk. Contention
  // is not a failed log device: use the existing bounded omission/retry path
  // rather than stalling the writer until its five-second watchdog kills it.
  const release = await tryLockDirectory(join(root, "capacity.guard"));
  if (!release) {
    await atomicJson(join(root, "capacity-omission.json"), {
      reason: "retention", cause: "capacityContention", timestamp: new Date().toISOString(),
      unknownEventCount: true, message: "日志容量维护中，部分普通事件已经省略；错误仍保留紧急记录" });
    return 0;
  }
  let releaseSnapshot;
  try {
    releaseSnapshot = await lockDirectory(join(directory, "snapshot.guard"));
    const settings = await loggingSettings(root), target = basename(directory), ledgerPath = join(root, "capacity.json");
    let ledger;
    try { ledger = JSON.parse(await readFile(ledgerPath, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; ledger = { allocations: {} }; }
    const allocations = {}, candidates = [];
    for (const run of await readdir(join(root, "runs"))) {
      const parent = join(root, "runs", run, "processes");
      let processes;
      try { processes = await readdir(parent); } catch (error) { if (error.code === "ENOENT") continue; throw error; }
      for (const id of processes) {
        const path = join(parent, id);
        const unlockSnapshot = path === directory ? async () => {} : await tryLockDirectory(join(path, "snapshot.guard"));
        if (!unlockSnapshot) {
          if (ledger.allocations[id] === undefined) {
            await atomicJson(join(root, "capacity-omission.json"), { reason: "retention", timestamp: new Date().toISOString(),
              unknownEventCount: true, message: "日志容量正在确认，部分普通事件已经省略" });
            return 0;
          }
          allocations[id] = ledger.allocations[id];
          continue;
        }
        try {
        let state;
        try { state = JSON.parse(await readFile(join(path, "process.json"), "utf8")); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
        const running = !state || await processLeaseRunning(path, state.identity.pid, state.identity.leaseProtocol);
        let bytes = 0;
        for (const name of await readdir(path)) {
          if (!/^events\.jsonl(?:\.[1-7])?$/.test(name)) continue;
          const file = join(path, name);
          let metadata;
          try { metadata = await stat(file); } catch (error) { if (error.code === "ENOENT") continue; throw error; }
          bytes += metadata.size;
          if (name !== "events.jsonl" || !running) candidates.push({ file, directory: path, id, bytes: metadata.size, time: metadata.mtimeMs });
        }
        allocations[id] = running && id !== target ? Math.max(bytes, ledger.allocations[id] ?? 0) : bytes;
        } finally { await unlockSnapshot(); }
      }
    }
    let total = Object.values(allocations).reduce((sum, value) => sum + value, 0);
    candidates.sort((a, b) => a.time - b.time);
    let removed = 0;
    for (const item of candidates) {
      if (total + required <= settings.logBudgetBytes && Date.now() - item.time <= settings.logRetentionDays * 86400000) continue;
      const unlock = item.directory === directory ? async () => {} : await tryLockDirectory(join(item.directory, "snapshot.guard"));
      if (!unlock) continue;
      try {
        let current;
        try { current = await stat(item.file); } catch (error) { if (error.code === "ENOENT") continue; throw error; }
        if (current.size !== item.bytes || current.mtimeMs !== item.time) continue;
        const outcome = await removeRetainedPath(root, item.file);
        if (outcome === "blocked") continue;
        total -= item.bytes;
        allocations[item.id] -= item.bytes;
        if (outcome === "removed") removed += item.bytes;
      } finally { await unlock(); }
    }
    const grant = total + required <= settings.logBudgetBytes ? Math.min(1024 * 1024, settings.logBudgetBytes - total) : 0;
    allocations[target] = (allocations[target] ?? 0) + grant;
    await atomicJson(ledgerPath, { allocations });
    if (removed || !grant) await atomicJson(join(root, "capacity-omission.json"), {
      reason: "retention", timestamp: new Date().toISOString(), removedBytes: removed, suppressedEventCount: grant ? 0 : 1,
      unknownEventCount: true, message: "日志容量限制触发清理或记录省略" });
    return grant;
  } finally { if (releaseSnapshot) await releaseSnapshot(); await release(); }
}

export async function prepareReport(root, target, bytes) {
  const settings = await loggingSettings(root), files = [];
  for (const name of await readdir(join(root, "reports"))) {
    if (!name.endsWith(".json")) continue;
    const path = join(root, "reports", name), metadata = await stat(path);
    files.push({ path, bytes: metadata.size, time: metadata.mtimeMs });
  }
  let total = files.reduce((sum, item) => sum + (item.path === target ? 0 : item.bytes), bytes);
  let count = files.filter(item => item.path !== target).length + 1;
  for (const file of files.sort((a, b) => a.time - b.time)) {
    if (file.path === target) continue;
    if (total <= settings.reportBudgetBytes && count <= settings.reportLimit && Date.now() - file.time <= settings.reportRetentionDays * 86400000) continue;
    await unlink(file.path); total -= file.bytes; count -= 1;
  }
}
