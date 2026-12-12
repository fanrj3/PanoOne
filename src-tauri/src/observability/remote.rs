use std::{fs::File, io::BufReader};
use anyhow::{Context, Result};
use serde_json::{json, Value};
use super::{writer::DirectoryLock, RuntimeLogger};

pub fn task_page(logger: &RuntimeLogger, job_id: &str, task_id: &str, after: u64) -> Result<Value> {
    logger.flush_policy(true)?;
    let through = logger.flush()?;
    let _guard = DirectoryLock::acquire(logger.writer.directory.join("snapshot.guard"))?;
    let mut events = Vec::new();
    let mut bytes = 0;
    let mut next = after;
    let mut omissions = Vec::new();
    let mut complete = true;
    let mut names = (1..=7).rev().map(|index| format!("events.jsonl.{index}")).collect::<Vec<_>>();
    names.push("events.jsonl".into());
    'files: for name in names {
        let path = logger.writer.directory.join(name);
        if !path.is_file() { continue; }
        for event in serde_json::Deserializer::from_reader(BufReader::new(File::open(path)?)).into_iter::<Value>() {
            let event = match event {
                Ok(event) => event,
                Err(error) => { omissions.push(json!({"reason": "corruptLog", "message": super::redaction::text(&error.to_string())})); break; }
            };
            let sequence = event["writerSequence"].as_u64().or_else(|| event["sequence"].as_u64()).context("Worker 日志缺少写入序号")?;
            if sequence <= after || sequence > through { continue; }
            if event["context"]["taskId"] == task_id && event["context"]["jobId"] == job_id {
                let size = serde_json::to_vec(&event)?.len() + 1;
                if size > 252 * 1024 { omissions.push(json!({"reason": "sizeLimit", "eventId": event["eventId"]})); next = sequence; continue; }
                if events.len() >= 100 || bytes + size > 252 * 1024 { complete = false; break 'files; }
                events.push(event); bytes += size;
            }
            next = next.max(sequence);
        }
    }
    if logger.writer.directory.join("rotation.json").exists() { omissions.push(json!({"reason": "retention", "message": "部分历史日志已经达到轮换期限"})); }
    let capacity_omission = logger.root.join("capacity-omission.json");
    if capacity_omission.is_file() { omissions.push(serde_json::from_reader(File::open(capacity_omission)?)?); }
    if complete { next = through; }
    Ok(json!({"processInstanceId": logger.identity.process_instance_id, "events": events, "afterSequence": after,
        "nextSequence": next, "throughSequence": through, "complete": complete, "omissions": omissions}))
}
