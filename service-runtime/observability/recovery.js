import { readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { atomicJson, tryLockDirectory, processLeaseRunning } from "./storage.js";
import { jsonlRecords } from "./jsonl.js";

export async function recoverProcesses(logger, scheduleReport, assignIncident) {
  const release = await tryLockDirectory(join(logger.root, "recovery.guard"));
  if (!release) return;
  try {
    runs: for (const runId of await readdir(join(logger.root, "runs"))) {
      const parent = join(logger.root, "runs", runId, "processes");
      const runPath = join(logger.root, "runs", runId, "run.json");
      try { await stat(runPath); }
      catch (error) {
        if (error.code !== "ENOENT") throw error;
        let identity;
        for (const processId of await readdir(parent)) {
          let state;
          try { state = JSON.parse(await readFile(join(parent, processId, "process.json"), "utf8")); }
          catch (error) { if (error.code === "ENOENT") continue; throw error; }
          if (await processLeaseRunning(join(parent, processId), state.identity.pid, state.identity.leaseProtocol)) continue runs;
          if (state.identity.runId !== runId) throw new Error("运行登记与进程身份不一致");
          if (!identity || !state.identity.parentProcessInstanceId) identity = state.identity;
        }
        if (!identity) continue;
        await atomicJson(runPath, { identity, state: "abnormal", unconfirmedRange: {
          reason: "运行登记文件缺失，身份信息来自已结束进程，原始运行登记内容未知" } });
      }
      for (const processId of await readdir(parent)) {
        if (processId === logger.identity.processInstanceId) continue;
        const directory = join(parent, processId);
        let state;
        try { state = JSON.parse(await readFile(join(directory, "process.json"), "utf8")); }
        catch (error) { if (error.code === "ENOENT") continue; throw error; }
        if (!["running", "abnormal"].includes(state.state) || state.recoveryComplete || await processLeaseRunning(directory, state.identity.pid, state.identity.leaseProtocol)) continue;
        await atomicJson(join(directory, "process.json"), { ...state, state: "abnormal", unconfirmedRange: {
          afterSequence: state.lastPersistedSequence, lastAcceptedSequence: null, reason: "进程结束，未保存正常关闭标记" } });
        let recovered = false;
        for (const name of ["emergency.jsonl", "fatal.jsonl", "panic.jsonl"]) {
          try { await stat(join(directory, name)); }
          catch (error) { if (error.code === "ENOENT") continue; throw error; }
          for await (const { value } of jsonlRecords(join(directory, name))) if (value?.error?.incidentId) {
            await assignIncident(value); scheduleReport(value.error.incidentId, true); recovered = true;
          }
        }
        if (!recovered) await logger.recordCritical("process.abnormal_exit", "检测到未正常结束的进程", new Error("结束原因未知"), "PROCESS_ABNORMAL_EXIT",
          { source: processId, lastPersistedSequence: state.lastPersistedSequence }, { originRunId: runId });
        const current = JSON.parse(await readFile(join(directory, "process.json"), "utf8"));
        await atomicJson(join(directory, "process.json"), { ...current, recoveryComplete: true });
      }
      if (runId === logger.identity.runId) continue;
      let complete = true;
      for (const processId of await readdir(parent)) {
        let state;
        try { state = JSON.parse(await readFile(join(parent, processId, "process.json"), "utf8")); }
        catch (error) { if (error.code === "ENOENT") { complete = false; break; } throw error; }
        if (state.state === "running" || state.state === "abnormal" && !state.recoveryComplete) complete = false;
      }
      if (complete) {
        const path = join(logger.root, "runs", runId, "run.json");
        const run = JSON.parse(await readFile(path, "utf8"));
        if (run.state !== "closed") await atomicJson(path, { ...run, state: "closed", outcome: "abnormal", endedAt: new Date().toISOString() });
      }
    }
    for (const name of await readdir(join(logger.root, "incidents"))) if (name.endsWith(".json")) {
      const incident = JSON.parse(await readFile(join(logger.root, "incidents", name), "utf8"));
      // A ready incident got its report and receipt before it was marked ready (createReport), so
      // when they are gone, retention removed them; the incident stays until its run expires.
      // Generating such reports again only had retention remove them again, on every start of
      // every process, and kept area job children closing past their exit grace (F-057).
      const staleArchive = incident.state === "ready" && typeof incident.archivedEventId === "string" && incident.archivedEventId !== incident.lastEventId;
      if (["pending", "collecting", "failed"].includes(incident.state) || staleArchive) scheduleReport(incident.incidentId, true);
    }
  } finally { await release(); }
}
