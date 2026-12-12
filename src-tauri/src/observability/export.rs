use std::{cell::RefCell, collections::HashSet, fs::{self, File}, io::{BufReader, BufWriter, Read, Write, Seek, SeekFrom}, path::{Path, PathBuf}, sync::atomic::{AtomicBool, Ordering}, time::{Duration, Instant}};
use anyhow::{bail, Context, Result};
use chrono::Utc;
use serde::{ser::{SerializeMap, SerializeSeq}, Deserialize, Serialize, Serializer};
use serde_json::{json, Value};
use uuid::Uuid;
use super::{context::Identity, event::{MAX_REPORT_BYTES, EVENT_SCHEMA, MAX_OBSERVED_EVENT_IDS, MAX_PRODUCER_RANGES, MAX_SOURCE_METADATA_BYTES}, redaction, writer::{atomic_json, DirectoryLock}};

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", default, deny_unknown_fields)]
pub struct ReportScope {
    pub scope: String,
    pub run_id: Option<String>,
    pub operation_id: Option<String>,
    pub incident_id: Option<String>,
    pub from: Option<String>,
    pub to: Option<String>,
}

impl Default for ReportScope {
    fn default() -> Self { Self { scope: "run".into(), run_id: None, operation_id: None, incident_id: None, from: None, to: None } }
}

struct Snapshot { path: PathBuf, source: usize }
struct PendingSnapshot { file: File, length: u64, path: PathBuf }

impl PendingSnapshot {
    fn open(source: &Path, path: PathBuf) -> Result<Self> {
        let file = File::open(source)?;
        let metadata = file.metadata()?;
        anyhow::ensure!(metadata.is_file(), "日志快照来源必须为文件");
        Ok(Self { file, length: metadata.len(), path })
    }

    #[cfg(test)]
    fn copy(self) -> Result<()> {
        let mut output = File::create(&self.path)?;
        let copied = std::io::copy(&mut self.file.take(self.length), &mut output)?;
        anyhow::ensure!(copied == self.length, "日志快照来源在复制完成前结束");
        Ok(())
    }
}

#[cfg(test)]
mod snapshot_tests {
    use super::*;

    #[test]
    fn snapshot_keeps_captured_bytes_during_append_and_rotation() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../.integration/runtime-logging")
            .join(format!("snapshot-{}", Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let source = root.join("events.jsonl");
        let target = root.join("snapshot.jsonl");
        fs::write(&source, b"{\"count\":1}\n").unwrap();
        let snapshot = PendingSnapshot::open(&source, target.clone()).unwrap();
        fs::OpenOptions::new().append(true).open(&source).unwrap().write_all(b"{\"count\":2}\n").unwrap();
        let rotated = root.join("events.jsonl.1");
        fs::rename(&source, &rotated).unwrap();
        fs::remove_file(&rotated).unwrap();
        snapshot.copy().unwrap();
        assert_eq!(fs::read(target).unwrap(), b"{\"count\":1}\n");
    }
}
struct Events<'a> {
    snapshots: &'a [Snapshot], scope: &'a ReportScope, incident: &'a Value,
    collection: RefCell<Value>, validator: jsonschema::Validator, files: &'a [PendingSnapshot], report_bytes: u64,
    cancellation: Option<&'a AtomicBool>,
}

fn check_cancelled(cancellation: Option<&AtomicBool>) -> Result<()> {
    anyhow::ensure!(!cancellation.is_some_and(|flag| flag.load(Ordering::Acquire)), "自动诊断归档已延后，原始记录保留待下次恢复");
    Ok(())
}

fn report_lock(path: PathBuf, cancellation: Option<&AtomicBool>, budget: Duration) -> Result<DirectoryLock> {
    if cancellation.is_none() { return DirectoryLock::acquire(path); }
    let deadline = Instant::now() + budget;
    loop {
        check_cancelled(cancellation)?;
        if let Some(guard) = DirectoryLock::try_acquire(path.clone())? { return Ok(guard); }
        anyhow::ensure!(Instant::now() < deadline, "等待诊断文件锁超过允许时间：{}", path.display());
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn report_slot(root: &Path, cancellation: Option<&AtomicBool>) -> Result<DirectoryLock> {
    if cancellation.is_none() { return super::writer::export_slot(root); }
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        check_cancelled(cancellation)?;
        for index in 0..2 {
            if let Some(guard) = DirectoryLock::try_acquire(root.join(format!("export-{index}.guard")))? { return Ok(guard); }
        }
        anyhow::ensure!(Instant::now() < deadline, "报告生成队列等待超过 60 秒");
        std::thread::sleep(Duration::from_millis(10));
    }
}

impl Events<'_> {
    fn matches(&self, event: &Value) -> bool {
        if let Some(operation) = &self.scope.operation_id { if event["context"]["operationId"].as_str() != Some(operation) { return false; } }
        let timestamp = event["timestamp"].as_str().and_then(|time| chrono::DateTime::parse_from_rfc3339(time).ok());
        if let Some(from) = &self.scope.from { if timestamp.is_none_or(|time| time < chrono::DateTime::parse_from_rfc3339(from).unwrap()) { return false; } }
        if let Some(to) = &self.scope.to { if timestamp.is_none_or(|time| time > chrono::DateTime::parse_from_rfc3339(to).unwrap()) { return false; } }
        if self.scope.incident_id.is_some() {
            let related = event["error"]["incidentId"] == self.incident["incidentId"]
                || (self.incident["context"]["operationId"].is_string() && event["context"]["operationId"] == self.incident["context"]["operationId"])
                || (self.incident["context"]["jobId"].is_string() && event["context"]["jobId"] == self.incident["context"]["jobId"]);
            let instant = timestamp.map(|time| time.timestamp_millis()).unwrap_or(0);
            let first = self.incident["firstSeenAt"].as_str().and_then(|time| chrono::DateTime::parse_from_rfc3339(time).ok()).map(|time| time.timestamp_millis()).unwrap_or(0);
            let last = self.incident["lastSeenAtMillis"].as_i64().unwrap_or(first);
            let in_window = instant >= first - 120_000 && instant <= first + 30_000 || instant >= last - 120_000 && instant <= last + 30_000;
            let context_event = matches!(event["event"].as_str(), Some("operation.started" | "operation.finished" | "operation.failed" | "telemetry.summary"))
                || event["error"]["incidentId"] == self.incident["incidentId"];
            if !related && event["event"] != "telemetry.summary" || !in_window && !(related && context_event) { return false; }
        }
        true
    }
}

fn priority(event: &Value) -> usize {
    if matches!(event["level"].as_str(), Some("error" | "fatal")) { 0 }
    else if matches!(event["event"].as_str(), Some("operation.finished" | "operation.failed" | "application.closed")) { 1 }
    else if event["event"].as_str().is_some_and(|name| name.contains("stage") || name.starts_with("process.")) { 2 }
    else if event["event"].as_str().is_some_and(|name| name.starts_with("network.")) { 3 }
    else { 4 }
}

fn add_omission(collection: &mut Value, omission: Value) {
    collection["completeForRequestedScope"] = json!(false);
    collection["omittedEventCount"] = Value::Null; collection["omittedBytes"] = Value::Null;
    if collection["omissions"].as_array().unwrap().len() < 512 { collection["omissions"].as_array_mut().unwrap().push(omission); }
    else { collection["omittedDetailCount"] = json!(collection["omittedDetailCount"].as_u64().unwrap_or(0) + 1); }
}

impl Serialize for Events<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        let mut sequence = serializer.serialize_seq(None)?;
        let mut bytes = 0u64;
        let mut seen = HashSet::new();
        let mut observed = HashSet::new();
        let mut producer_range_count = 0usize;
        for value in [&self.incident["triggerEvent"], &self.incident["lastEvent"]] {
            if !value.is_object() { continue; }
            let identifier = Uuid::parse_str(value["eventId"].as_str().unwrap()).map_err(serde::ser::Error::custom)?.as_u128();
            if seen.contains(&identifier) { continue; }
            let trigger = redaction::value(value);
            self.validator.validate(&trigger).map_err(serde::ser::Error::custom)?;
            seen.insert(Uuid::parse_str(trigger["eventId"].as_str().unwrap()).map_err(serde::ser::Error::custom)?.as_u128());
            bytes += serde_json::to_vec(&trigger).map_err(serde::ser::Error::custom)?.len() as u64 + 1;
            sequence.serialize_element(&trigger)?;
        }
        for rank in 0..5 {
            for snapshot in self.snapshots {
                check_cancelled(self.cancellation).map_err(serde::ser::Error::custom)?;
                let captured = self.files.iter().find(|file| file.path == snapshot.path).unwrap();
                let mut file = captured.file.try_clone().map_err(serde::ser::Error::custom)?;
                file.seek(SeekFrom::Start(0)).map_err(serde::ser::Error::custom)?;
                for record in super::jsonl::Records::from_reader(file.take(captured.length)) {
                    check_cancelled(self.cancellation).map_err(serde::ser::Error::custom)?;
                    let record = record.map_err(serde::ser::Error::custom)?;
                    let offset = record.offset;
                    if let Some(mut omission) = record.omission {
                        if rank == 0 {
                            omission["source"] = json!(snapshot.source);
                            add_omission(&mut self.collection.borrow_mut(), omission);
                        }
                        continue;
                    }
                    let event = record.value.unwrap();
                    if let Err(error) = self.validator.validate(&event) {
                        if rank == 0 { add_omission(&mut self.collection.borrow_mut(), json!({"reason": "corruptLog", "source": snapshot.source, "offsetBytes": offset,
                            "code": "LOG_SCHEMA_INVALID", "location": error.instance_path.to_string()})); }
                        continue;
                    }
                    if !self.matches(&event) { continue; }
                    let id = Uuid::parse_str(event["eventId"].as_str().unwrap()).map_err(serde::ser::Error::custom)?.as_u128();
                    if rank == 0 {
                        let mut collection = self.collection.borrow_mut();
                        let mut count_truncated = false;
                        let mut ranges_truncated = false;
                        let source = &mut collection["sources"][snapshot.source];
                        source["readRecordCount"] = json!(source["readRecordCount"].as_u64().unwrap_or(0) + 1);
                        if !observed.contains(&(snapshot.source, id)) {
                            if observed.len() < MAX_OBSERVED_EVENT_IDS {
                                observed.insert((snapshot.source, id));
                                if let Some(count) = source["readEventCount"].as_u64() { source["readEventCount"] = json!(count + 1); }
                            } else if !source["readEventCount"].is_null() {
                                source["readEventCount"] = Value::Null; count_truncated = true;
                            }
                        }
                        if event["writerSequence"].is_u64() && source["sequenceKind"] != "writerSequence" {
                            source["sequenceKind"] = json!("writerSequence"); source["availableFirstSequence"] = Value::Null; source["availableLastSequence"] = Value::Null;
                        }
                        if event["writerSequence"].is_u64() || source["sequenceKind"] != "writerSequence" {
                            let number = event["writerSequence"].as_u64().unwrap_or_else(|| event["sequence"].as_u64().unwrap());
                            if source["sequenceKind"].is_null() { source["sequenceKind"] = json!("producerSequence"); }
                            source["availableFirstSequence"] = json!(source["availableFirstSequence"].as_u64().unwrap_or(number).min(number));
                            source["availableLastSequence"] = json!(source["availableLastSequence"].as_u64().unwrap_or(0).max(number));
                        }
                        if source["producerRanges"].is_null() { source["producerRanges"] = json!([]); }
                        let ranges = source["producerRanges"].as_array_mut().unwrap();
                        let number = event["sequence"].as_u64().unwrap();
                        if let Some(range) = ranges.iter_mut().find(|range| range["producerId"] == event["producerId"]) {
                            range["fromSequence"] = json!(range["fromSequence"].as_u64().unwrap().min(number));
                            range["toSequence"] = json!(range["toSequence"].as_u64().unwrap().max(number));
                        } else if producer_range_count < MAX_PRODUCER_RANGES {
                            ranges.push(json!({"producerId": event["producerId"], "fromSequence": number, "toSequence": number})); producer_range_count += 1;
                        } else if source["producerRangesTruncated"] != true {
                            source["producerRangesTruncated"] = json!(true); ranges_truncated = true;
                        }
                        if count_truncated { add_omission(&mut collection, json!({"reason": "sizeLimit", "source": snapshot.source, "field": "readEventCount",
                            "message": "去重统计达到容量限制，事件数量未知；readRecordCount 保留实际读取记录数量"})); }
                        if ranges_truncated { add_omission(&mut collection, json!({"reason": "sizeLimit", "source": snapshot.source, "field": "producerRanges", "message": "来源序号范围达到容量限制"})); }
                    }
                    if priority(&event) != rank { continue; }
                    if seen.contains(&id) { continue; }
                    let event = redaction::value(&event);
                    let length = serde_json::to_vec(&event).map_err(serde::ser::Error::custom)?.len() as u64 + 1;
                    let mut collection = self.collection.borrow_mut();
                    if bytes + length > self.report_bytes - 1024 * 1024 {
                        collection["completeForRequestedScope"] = json!(false);
                        collection["omittedEventCount"] = Value::Null;
                        collection["omittedBytes"] = Value::Null;
                        collection["omittedRecordCount"] = json!(collection["omittedRecordCount"].as_u64().unwrap_or(0) + 1);
                        collection["omittedRecordBytes"] = json!(collection["omittedRecordBytes"].as_u64().unwrap_or(0) + length);
                        continue;
                    }
                    sequence.serialize_element(&event)?;
                    seen.insert(id);
                    bytes += length;
                }
            }
        }
        if self.collection.borrow()["omittedRecordCount"].as_u64().unwrap_or(0) > 0 {
            self.collection.borrow_mut()["omissions"].as_array_mut().unwrap().push(json!({"reason": "sizeLimit", "unknownCountReason": "重复记录可能位于保留内容之外，省略事件数量与逻辑字节数未知"}));
        }
        sequence.end()
    }
}

struct Bundle<'a> { metadata: Value, events: Events<'a> }
impl Serialize for Bundle<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(None)?;
        for (key, value) in self.metadata.as_object().unwrap() { map.serialize_entry(key, value)?; }
        map.serialize_entry("events", &self.events)?;
        map.serialize_entry("collection", &*self.events.collection.borrow())?;
        map.end()
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Envelope<'a> { bundle: Bundle<'a>, ui_context: Value }

pub fn create_report(root: &Path, identity: &Identity, base: Value, scope: ReportScope) -> Result<Value> {
    create_report_impl(root, identity, base, scope, None)
}

pub(super) fn create_automatic_report(root: &Path, identity: &Identity, base: Value, scope: ReportScope, cancellation: &AtomicBool) -> Result<Value> {
    create_report_impl(root, identity, base, scope, Some(cancellation))
}

fn create_report_impl(root: &Path, identity: &Identity, mut base: Value, scope: ReportScope, cancellation: Option<&AtomicBool>) -> Result<Value> {
    check_cancelled(cancellation)?;
    if let Some(logger) = super::LOGGER.get().filter(|logger| logger.root == root) { logger.flush_policy(true)?; logger.flush()?; }
    let _slot = report_slot(root, cancellation)?;
    let started = Instant::now();
    if !["run", "operation", "incident", "timeRange", "frontend"].contains(&scope.scope.as_str()) { bail!("诊断导出范围无效"); }
    if scope.scope == "operation" && scope.operation_id.is_none() { bail!("操作范围缺少 operationId"); }
    if scope.operation_id.as_ref().is_some_and(|id| id.is_empty() || id.len() > 256) { bail!("操作标识长度无效"); }
    if scope.scope == "incident" && scope.incident_id.is_none() { bail!("错误范围缺少 incidentId"); }
    if scope.scope == "timeRange" && (scope.from.is_none() || scope.to.is_none()) { bail!("时间范围缺少起止时间"); }
    for id in [&scope.run_id, &scope.incident_id].into_iter().flatten() { Uuid::parse_str(id)?; }
    for time in [&scope.from, &scope.to].into_iter().flatten() { chrono::DateTime::parse_from_rfc3339(time)?; }
    if let (Some(from), Some(to)) = (&scope.from, &scope.to) {
        if chrono::DateTime::parse_from_rfc3339(from)? > chrono::DateTime::parse_from_rfc3339(to)? { bail!("时间范围起点晚于终点"); }
    }
    let incident_id = scope.incident_id.clone();
    let _incident_lock = incident_id.as_ref().map(|id| report_lock(root.join(format!("incident-{id}.guard")), cancellation, Duration::from_secs(5))).transpose()?;
    let incident = if let Some(id) = &incident_id { serde_json::from_reader(File::open(root.join("incidents").join(format!("{id}.json")))?)? } else { Value::Null };
    let run_id = scope.run_id.clone().or_else(|| incident["runId"].as_str().map(str::to_owned)).unwrap_or_else(|| identity.run_id.clone());
    Uuid::parse_str(&run_id)?;
    let run_directory = root.join("runs").join(&run_id);
    if !run_directory.join("run.json").is_file() { bail!("指定运行尚未登记"); }
    let report_id = incident["reportId"].as_str().map(str::to_owned).unwrap_or_else(|| Uuid::new_v4().to_string());
    let revision = incident["revision"].as_u64().unwrap_or(0) + 1;
    let now = Utc::now().to_rfc3339();
    let staging = root.join("staging").join(Uuid::new_v4().to_string());
    fs::create_dir(&staging)?;
    let result = (|| -> Result<Value> {
        let mut snapshots = Vec::new();
        let mut pending_snapshots = Vec::new();
        let mut sources = Vec::new();
        let mut processes = Vec::new();
        let mut omissions = Vec::new();
        for name in ["capacity-omission.json"] {
            let path = root.join(name);
            if path.is_file() { omissions.push(serde_json::from_reader(File::open(path)?)?); }
        }
        let mut source_metadata_bytes = 0usize;
        let retention_guard = report_lock(root.join("retention.guard"), cancellation, Duration::from_secs(5))?;
        for entry in fs::read_dir(run_directory.join("processes"))? {
            check_cancelled(cancellation)?;
            let directory = entry?.path();
            if !directory.is_dir() { continue; }
            let id = directory.file_name().context("进程标识缺失")?.to_string_lossy().to_string();
            Uuid::parse_str(&id)?;
            let process_path = directory.join("process.json");
            if !process_path.is_file() { omissions.push(json!({"reason": "pending", "processInstanceId": id})); continue; }
            let guard = match report_lock(directory.join("snapshot.guard"), cancellation, Duration::from_secs(5)) {
                Ok(guard) => guard,
                Err(error) => { check_cancelled(cancellation)?; omissions.push(json!({"reason": "pending", "processInstanceId": id, "message": error.to_string()})); continue; }
            };
            let process: Value = serde_json::from_reader(File::open(process_path)?.take(64 * 1024))?;
            source_metadata_bytes += serde_json::to_vec(&process)?.len() + 4096;
            if directory.join("rotation.json").is_file() { source_metadata_bytes += fs::metadata(directory.join("rotation.json"))?.len() as usize; }
            if source_metadata_bytes > MAX_SOURCE_METADATA_BYTES {
                omissions.push(json!({"reason": "sizeLimit", "field": "sources", "message": "来源信息达到容量限制，后续来源数量和事件范围未知"}));
                break;
            }
            if directory.join("rotation.json").is_file() {
                let removed: Value = serde_json::from_reader(File::open(directory.join("rotation.json"))?.take(1024 * 1024))?;
                for range in removed["ranges"].as_array().context("轮换记录无效")? {
                    if scope.from.as_ref().is_none_or(|from| range["to"].as_str().is_none_or(|to| to >= from.as_str())) {
                        omissions.push(json!({"reason": "retention", "processInstanceId": id, "range": range}));
                    }
                }
                if removed["omittedRangeCount"].as_u64().unwrap_or(0) > 0 { omissions.push(json!({"reason": "retention", "processInstanceId": id, "unknownRangeCount": removed["omittedRangeCount"]})); }
            }
            if process["state"] == "abnormal" || !process["unconfirmedRange"].is_null() {
                omissions.push(json!({"reason": "unknownRange", "processInstanceId": id, "unconfirmedRange": process["unconfirmedRange"]}));
            }
            if process["state"] == "running" && id != identity.process_instance_id {
                omissions.push(json!({"reason": "unacknowledgedProcess", "processInstanceId": id, "lastPersistedSequence": process["lastPersistedSequence"]}));
            }
            let source = sources.len();
            sources.push(json!({"processInstanceId": id, "status": "available", "version": process["identity"]["version"],
                "lastPersistedSequence": process["lastPersistedSequence"], "readEventCount": 0, "availableFirstSequence": null, "availableLastSequence": null}));
            processes.push(redaction::value(&process));
            for file in fs::read_dir(&directory)? {
                let file = file?;
                let name = file.file_name().to_string_lossy().to_string();
                if !file.file_type()?.is_file() || !(name == "emergency.jsonl" || name == "fatal.jsonl" || name == "panic.jsonl" || name == "events.jsonl" || (1..=7).any(|index| name == format!("events.jsonl.{index}"))) { continue; }
                let path = staging.join(format!("{}-{name}", source));
                pending_snapshots.push(PendingSnapshot::open(&file.path(), path.clone())?);
                snapshots.push(Snapshot { path, source });
            }
            drop(guard);
        }
        let remote_root = root.join("remote");
        if remote_root.is_dir() {
            'remote: for entry in fs::read_dir(&remote_root)? {
                let process = entry?.path();
                if !process.is_dir() { continue; }
                let process_id = process.file_name().unwrap().to_string_lossy();
                Uuid::parse_str(&process_id)?;
                for entry in fs::read_dir(process)? {
                    check_cancelled(cancellation)?;
                    let directory = entry?.path();
                    if !directory.is_dir() || !directory.join("source.json").is_file() { continue; }
                    let state: Value = serde_json::from_reader(File::open(directory.join("source.json"))?.take(1024 * 1024))?;
                    if state["controllerRunId"] != run_id { continue; }
                    source_metadata_bytes += serde_json::to_vec(&state)?.len() + 4096;
                    if source_metadata_bytes > MAX_SOURCE_METADATA_BYTES {
                        omissions.push(json!({"reason": "sizeLimit", "field": "sources", "message": "远程来源信息达到容量限制，后续来源数量和事件范围未知"}));
                        break 'remote;
                    }
                    let source = sources.len();
                    let mut summary = state.clone();
                    summary["readEventCount"] = json!(0);
                    summary["availableFirstSequence"] = Value::Null;
                    summary["availableLastSequence"] = Value::Null;
                    sources.push(summary);
                    if state["status"] != "available" || state["omissions"].as_array().is_some_and(|items| !items.is_empty()) {
                        omissions.push(json!({"reason": "pending", "source": source, "details": state["omissions"]}));
                    }
                    for entry in fs::read_dir(&directory)? {
                        let file = entry?.path();
                        if file.extension().is_some_and(|extension| extension == "jsonl") {
                            let name = file.file_name().unwrap().to_string_lossy().to_string();
                            let target = staging.join(format!("remote-{source}-{name}"));
                            pending_snapshots.push(PendingSnapshot::open(&file, target.clone())?);
                            snapshots.push(Snapshot { path: target, source });
                        }
                    }
                }
            }
        }
        let run: Value = serde_json::from_reader(File::open(run_directory.join("run.json"))?.take(64 * 1024))?;
        drop(retention_guard);
        let report_bytes = if incident_id.is_some() { super::event::AUTOMATIC_REPORT_BYTES } else { MAX_REPORT_BYTES };
        if base["bundle"].is_null() { base = json!({"bundle": {"app": {"name": "PanoOn", "version": identity.version, "buildId": identity.build_id},
            "environment": {"os": std::env::consts::OS, "arch": std::env::consts::ARCH}, "service": null, "jobs": [], "recentErrors": [],
            "files": {"logs": [], "manifests": [], "checkpoints": [], "runSummaries": [], "failedLists": []}}, "uiContext": {}}); }
        let mut metadata = redaction::value(&base["bundle"]);
        metadata["schemaVersion"] = json!(2);
        metadata["generatedAt"] = json!(now);
        metadata["report"] = json!({"reportId": report_id, "revision": revision, "createdAt": incident["firstSeenAt"].as_str().unwrap_or(&now),
            "generatedAt": now, "trigger": if incident_id.is_some() {"error"} else {"manual"}, "incidentId": incident_id, "durationMs": started.elapsed().as_millis()});
        metadata["incident"] = redaction::value(&incident);
        if metadata["incident"].is_object() {
            metadata["incident"].as_object_mut().unwrap().remove("triggerEvent");
            metadata["incident"].as_object_mut().unwrap().remove("lastEvent");
            metadata["incident"]["revision"] = json!(revision); metadata["incident"]["state"] = json!("ready");
            metadata["incident"]["exportError"] = Value::Null;
        }
        metadata["runs"] = json!([redaction::value(&run)]);
        metadata["processes"] = json!(processes);
        metadata["effectiveConfig"] = json!({});
        metadata["operations"] = json!([]);
        metadata["redaction"] = json!({"applied": true, "policyVersion": redaction::POLICY_VERSION,
            "rules": ["credentials", "url", "userHome", "workspace"], "replacementCount": null,
            "locationPolicy": "单个错误可包含位置记录，常规事件保留数量摘要", "userHomePlaceholder": "<USER_HOME>"});
        metadata.as_object_mut().unwrap().remove("events");
        metadata.as_object_mut().unwrap().remove("collection");
        if serde_json::to_vec(&metadata)?.len() > 1024 * 1024 { bail!("报告固定信息超过 1 MiB"); }
        let schema: Value = serde_json::from_str(EVENT_SCHEMA)?;
        let validator = jsonschema::options().with_draft(jsonschema::Draft::Draft202012).should_validate_formats(true).build(&schema)?;
        let collection = json!({"requestedRange": scope, "includedRange": {"runId": run_id, "through": now}, "scope": scope.scope,
            "sources": sources, "omittedEventCount": if omissions.is_empty() {json!(0)} else {Value::Null}, "omittedBytes": if omissions.is_empty() {json!(0)} else {Value::Null},
            "completeForRequestedScope": omissions.is_empty(), "omissions": omissions});
        if serde_json::to_vec(&json!({"bundle": metadata, "collection": collection, "uiContext": redaction::value(&base["uiContext"])}))?.len() > 512 * 1024 { bail!("报告固定信息超过 512 KiB"); }
        let envelope = Envelope { bundle: Bundle { metadata, events: Events { snapshots: &snapshots, scope: &scope, incident: &incident,
            collection: RefCell::new(collection), validator, files: &pending_snapshots, report_bytes, cancellation } }, ui_context: redaction::value(&base["uiContext"]) };
        let filename = incident["reportFile"].as_str().map(str::to_owned).unwrap_or_else(|| format!("panoon-diagnostics-{}-{report_id}.json", Utc::now().format("%Y%m%dT%H%M%S%3fZ")));
        if Path::new(&filename).file_name().is_none_or(|name| name != filename.as_str()) { bail!("报告文件标识无效"); }
        let path = root.join("reports").join(&filename);
        let temporary = staging.join("report.json");
        {
            let mut output = BufWriter::with_capacity(64 * 1024, File::create(&temporary)?);
            serde_json::to_writer(&mut output, &envelope)?;
            output.flush()?;
            if output.get_ref().metadata()?.len() > report_bytes { bail!("报告超过容量限制"); }
            output.get_ref().sync_all()?;
        }
        let report_guard = report_lock(root.join("retention.guard"), cancellation, Duration::from_secs(5))?;
        super::capacity::prepare_report(root, &path, fs::metadata(&temporary)?.len())?;
        atomicwrites::replace_atomic(&temporary, &path)?;
        let complete = envelope.bundle.events.collection.borrow()["completeForRequestedScope"].clone();
        // Publish the durable receipt before marking the incident ready. A
        // process exit between these two writes remains discoverable/retryable.
        atomic_json(&root.join("reports").join(format!("{report_id}.index")), &json!({"reportId": report_id, "filename": filename,
            "revision": revision, "generatedAt": now, "incidentId": incident_id, "completeForRequestedScope": complete}))?;
        if incident_id.is_some() {
            let _guard = report_lock(root.join("incidents.guard"), cancellation, Duration::from_secs(5))?;
            let incident_path = root.join("incidents").join(format!("{}.json", incident_id.as_ref().unwrap()));
            let mut updated: Value = serde_json::from_reader(File::open(&incident_path)?)?;
            updated["revision"] = json!(revision);
            updated["state"] = json!("ready");
            updated["reportFile"] = json!(filename);
            updated["exportError"] = Value::Null;
            updated["lastGeneratedAtMillis"] = json!(Utc::now().timestamp_millis());
            updated["archivedEventId"] = incident["lastEventId"].clone();
            atomic_json(&incident_path, &updated)?;
        }
        drop(report_guard);
        Ok(json!({"reportId": report_id, "revision": revision, "path": path, "summary": format!("PanoOn diagnostics {report_id}"),
            "completeForRequestedScope": complete, "redaction": envelope.bundle.metadata["redaction"]}))
    })();
    fs::remove_dir_all(&staging)?;
    result
}

pub fn list_reports(root: &Path, offset: usize, limit: usize) -> Result<Value> {
    let mut records = Vec::new();
    for entry in fs::read_dir(root.join("reports"))? {
        let path = entry?.path();
        if path.extension().is_some_and(|extension| extension == "index") {
            let record: Value = serde_json::from_reader(File::open(path)?.take(64 * 1024))?;
            if let Some(filename) = record["filename"].as_str() {
                if Path::new(filename).file_name().is_none_or(|name| name != filename) { bail!("报告文件标识无效"); }
                if report_path(root, record["reportId"].as_str().context("报告登记缺少标识")?)?.is_file() {
                    let mut record = record; record["hasReport"] = json!(true); record["state"] = json!("ready"); records.push(record);
                }
            }
        }
    }
    for entry in fs::read_dir(root.join("incidents"))? {
        let path = entry?.path();
        if path.extension().is_none_or(|extension| extension != "json") { continue; }
        let incident: Value = serde_json::from_reader(File::open(path)?.take(1024 * 1024))?;
        if let Some(record) = records.iter_mut().find(|record| record["reportId"] == incident["reportId"]) {
            record["state"] = incident["state"].clone(); record["exportError"] = incident["exportError"].clone();
        } else if matches!(incident["state"].as_str(), Some("pending" | "collecting" | "failed")) {
            records.push(json!({"reportId": incident["reportId"], "incidentId": incident["incidentId"], "revision": incident["revision"],
                "generatedAt": incident["lastSeenAt"], "state": incident["state"], "exportError": incident["exportError"],
                "hasReport": false, "completeForRequestedScope": false}));
        }
    }
    records.sort_by(|left, right| right["generatedAt"].as_str().cmp(&left["generatedAt"].as_str()));
    Ok(json!({"total": records.len(), "reports": records.into_iter().skip(offset).take(limit.min(100)).collect::<Vec<_>>() }))
}

pub fn report_path(root: &Path, report_id: &str) -> Result<PathBuf> {
    Uuid::parse_str(report_id)?;
    let index = report_receipt(root, report_id)?;
    let filename = index["filename"].as_str().context("报告登记缺少文件名称")?;
    if Path::new(filename).file_name().is_none_or(|name| name != filename) { bail!("报告文件标识无效"); }
    if let Some(source) = index["legacyRoot"].as_str() {
        let sources: Vec<PathBuf> = serde_json::from_reader(File::open(root.join("legacy-sources.json"))?)?;
        let directory = Path::new(source).canonicalize()?;
        if !sources.contains(&directory) { bail!("历史诊断目录尚未登记"); }
        let path = directory.join(filename).canonicalize()?;
        if path.parent() != Some(directory.as_path()) { bail!("历史诊断读取范围无效"); }
        return Ok(path);
    }
    Ok(root.join("reports").join(filename))
}

pub fn report_receipt(root: &Path, report_id: &str) -> Result<Value> {
    Uuid::parse_str(report_id)?;
    let index: Value = serde_json::from_reader(File::open(root.join("reports").join(format!("{report_id}.index")))?.take(64 * 1024))?;
    if index["reportId"] != report_id { bail!("报告索引标识不一致"); }
    Ok(index)
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ReportDetails {
    schema_version: u32,
    #[serde(default)] generated_at: Value,
    #[serde(default)] app: Value,
    #[serde(default)] report: Value,
    #[serde(default)] incident: Value,
    #[serde(default)] collection: Value,
    #[serde(default)] recent_errors: Value,
    #[serde(default)] redaction: Value,
}

pub fn report_details(root: &Path, report_id: &str) -> Result<Value> {
    details_from_path(&report_path(root, report_id)?)
}

fn details_from_path(path: &Path) -> Result<Value> {
    #[derive(Deserialize)]
    struct Document { bundle: ReportDetails }
    let document: Document = serde_json::from_reader(BufReader::new(File::open(path)?))?;
    if ![1, 2].contains(&document.bundle.schema_version) { bail!("诊断报告版本不受支持"); }
    Ok(serde_json::to_value(document.bundle)?)
}

pub fn register_legacy_reports(root: &Path, source: &Path) -> Result<()> {
    if !source.is_dir() || source.canonicalize()? == root.canonicalize()? { return Ok(()); }
    let source = source.canonicalize()?;
    let _guard = DirectoryLock::acquire(root.join("retention.guard"))?;
    let registry_path = root.join("legacy-sources.json");
    let mut sources: Vec<PathBuf> = if registry_path.is_file() { serde_json::from_reader(File::open(&registry_path)?)? } else { Vec::new() };
    if !sources.contains(&source) { sources.push(source.clone()); atomic_json(&registry_path, &serde_json::to_value(sources)?)?; }
    let mut registered = HashSet::new();
    for entry in fs::read_dir(root.join("reports"))? {
        let path = entry?.path();
        if path.extension().is_some_and(|extension| extension == "index") {
            let index: Value = serde_json::from_reader(File::open(path)?)?;
            if index["legacyRoot"].as_str() == source.to_str() { if let Some(name) = index["filename"].as_str() { registered.insert(name.to_owned()); } }
        }
    }
    for entry in fs::read_dir(&source)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().to_string();
        if !entry.file_type()?.is_file() || !name.starts_with("panoon-diagnostics-") || !name.ends_with(".json") || registered.contains(&name) { continue; }
        if entry.metadata()?.len() > 64 * 1024 * 1024 { bail!("历史诊断报告超过 64 MiB"); }
        let details = details_from_path(&entry.path())?;
        if details["schemaVersion"] != 1 { continue; }
        let id = Uuid::new_v4().to_string();
        atomic_json(&root.join("reports").join(format!("{id}.index")), &json!({"reportId": id, "revision": 1, "filename": name,
            "generatedAt": details["generatedAt"], "incidentId": null, "completeForRequestedScope": false, "legacyRoot": source,
            "schemaVersion": 1, "source": "legacy"}))?;
    }
    Ok(())
}

pub fn save_report(root: &Path, report_id: &str, destination: &Path) -> Result<Value> {
    if !destination.is_absolute() { bail!("报告保存位置必须为绝对路径"); }
    let source = report_path(root, report_id)?;
    let parent = destination.parent().context("报告保存位置缺少目录")?.canonicalize()?;
    if parent.starts_with(root.canonicalize()?) { bail!("请选择诊断管理目录之外的保存位置"); }
    let target = parent.join(destination.file_name().context("报告保存位置缺少文件名")?);
    atomicwrites::AtomicFile::new(&target, atomicwrites::AllowOverwrite).write(|output| {
        let mut input = File::open(&source)?;
        std::io::copy(&mut input, output)?;
        output.sync_all()
    }).map_err(|error| anyhow::anyhow!("保存诊断报告失败：{error}"))?;
    Ok(json!({"reportId": report_id, "path": destination}))
}
