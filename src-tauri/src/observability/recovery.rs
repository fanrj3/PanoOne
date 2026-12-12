use std::{fs::{self, File, OpenOptions}, io::Read};
use anyhow::Result;
use serde_json::{json, Value};
use super::{writer::{atomic_json, DirectoryLock}, RuntimeLogger};

pub fn recover(logger: &RuntimeLogger) -> Result<()> {
    let Some(_guard) = DirectoryLock::try_acquire(logger.root.join("recovery.guard"))? else { return Ok(()); };
    for run in fs::read_dir(logger.root.join("runs"))? {
        let processes = run?.path().join("processes");
        if !processes.is_dir() { continue; }
        for process in fs::read_dir(processes)? {
            let directory = process?.path();
            if directory == logger.writer.directory { continue; }
            let path = directory.join("process.json");
            if !path.is_file() { continue; }
            let mut record: Value = serde_json::from_reader(File::open(&path)?.take(64 * 1024))?;
            if !matches!(record["state"].as_str(), Some("running" | "abnormal")) || record["recoveryComplete"] == true { continue; }
            let _lease = if record["identity"]["leaseProtocol"] == "os-v1" && directory.join("process.lock").is_file() {
                let lease = OpenOptions::new().read(true).write(true).open(directory.join("process.lock"))?;
                if !super::writer::try_lock_file(&lease)? { continue; }
                Some(lease)
            } else {
                let pid = record["identity"]["pid"].as_u64().and_then(|pid| u32::try_from(pid).ok()).ok_or_else(|| anyhow::anyhow!("历史进程缺少 pid"))?;
                if super::security::process_running(pid)? { continue; }
                None
            };
            if directory.join("snapshot.guard").is_dir() { let _guard = DirectoryLock::acquire(directory.join("snapshot.guard"))?; }
            record["state"] = json!("abnormal");
            record["unconfirmedRange"] = json!({"afterSequence": record["lastPersistedSequence"], "lastAcceptedSequence": null,
                "reason": "进程未保存正常关闭标记，最后确认位置之后的数据未知"});
            atomic_json(&path, &record)?;
            let mut recovered = false;
            for name in ["emergency.jsonl", "fatal.jsonl", "panic.jsonl"] {
                let emergency = directory.join(name);
                if !emergency.is_file() { continue; }
                for entry in super::jsonl::Records::open(&emergency)? {
                    let Some(mut event) = entry?.value else { continue; };
                    if matches!(event["level"].as_str(), Some("error" | "fatal")) {
                        let id = event["error"]["incidentId"].as_str().ok_or_else(|| anyhow::anyhow!("紧急日志缺少 incidentId"))?;
                        if !logger.root.join("incidents").join(format!("{id}.json")).is_file() { super::incident::assign(logger, &mut event)?; }
                        super::incident::schedule(logger, &event)?;
                        recovered = true;
                    }
                }
            }
            if recovered {
                logger.record("info", "process.recovered", "恢复异常进程的错误报告", json!({"source": record["identity"]["processInstanceId"],
                    "lastPersistedSequence": record["lastPersistedSequence"]}), json!({"originRunId": record["identity"]["runId"]}), None)?;
                record["recoveryComplete"] = json!(true);
                atomic_json(&path, &record)?;
                continue;
            }
            let error = anyhow::anyhow!("进程未正常结束，最后确认序号：{}", record["lastPersistedSequence"]);
            logger.record("error", "process.abnormal_exit", "检测到未正常结束的进程", json!({"source": record["identity"]["processInstanceId"],
                "lastPersistedSequence": record["lastPersistedSequence"], "unconfirmedSequence": null}),
                json!({"originRunId": record["identity"]["runId"]}), Some(super::event::normalize_error(&error, "PROCESS_ABNORMAL_EXIT", "recovery")))?;
            record["recoveryComplete"] = json!(true);
            atomic_json(&path, &record)?;
        }
    }
    for entry in fs::read_dir(logger.root.join("incidents"))? {
        let path = entry?.path();
        if path.extension().is_none_or(|extension| extension != "json") { continue; }
        let incident: Value = serde_json::from_reader(File::open(path)?)?;
        let missing_receipt = incident["state"] == "ready" && incident["reportId"].as_str()
            .is_some_and(|id| !logger.root.join("reports").join(format!("{id}.index")).is_file());
        let stale_archive = incident["state"] == "ready" && incident["archivedEventId"].is_string() && incident["archivedEventId"] != incident["lastEventId"];
        if (matches!(incident["state"].as_str(), Some("pending" | "collecting" | "failed")) || missing_receipt || stale_archive) && incident["triggerEvent"].is_object() {
            super::incident::schedule(logger, &incident["triggerEvent"])?;
        }
    }
    for entry in fs::read_dir(logger.root.join("runs"))? {
        let run = entry?.path();
        if run.file_name().is_some_and(|id| id == logger.identity.run_id.as_str()) { continue; }
        let mut complete = true;
        for entry in fs::read_dir(run.join("processes"))? {
            let path = entry?.path().join("process.json");
            if !path.is_file() { complete = false; break; }
            let process: Value = serde_json::from_reader(File::open(path)?)?;
            if process["state"] == "running" || process["state"] == "abnormal" && process["recoveryComplete"] != true { complete = false; break; }
        }
        let path = run.join("run.json");
        if complete && path.is_file() {
            let mut state: Value = serde_json::from_reader(File::open(&path)?)?;
            if state["state"] != "closed" {
                state["state"] = json!("closed"); state["outcome"] = json!("abnormal");
                state["endedAt"] = json!(chrono::Utc::now().to_rfc3339()); atomic_json(&path, &state)?;
            }
        }
    }
    Ok(())
}
