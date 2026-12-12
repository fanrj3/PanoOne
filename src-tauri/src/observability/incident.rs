use std::{collections::{BTreeMap, BTreeSet}, fs::{self, File}, io::BufReader, path::{Path, PathBuf}, sync::{atomic::{AtomicBool, Ordering}, Arc, Condvar, Mutex, OnceLock}, time::{Duration, Instant}};
use anyhow::{Context, Result};
use chrono::Utc;
use serde_json::{json, Value};
use uuid::Uuid;
use super::{export::{self, ReportScope}, writer::{atomic_json, DirectoryLock}, RuntimeLogger};

pub fn assign(logger: &RuntimeLogger, event: &mut Value) -> Result<()> {
    let _lock = DirectoryLock::acquire(logger.root.join("incidents.guard"))?;
    let directory = logger.root.join("incidents");
    let error_id = event["error"]["errorId"].as_str().context("错误缺少 errorId")?.to_owned();
    Uuid::parse_str(&error_id)?;
    let reference_path = logger.root.join("error-refs").join(format!("{error_id}.json"));
    let reference: Value = if reference_path.exists() { serde_json::from_reader(BufReader::new(File::open(&reference_path)?))? } else { Value::Null };
    let supplied = reference["incidentId"].as_str().or_else(|| event["error"]["incidentId"].as_str()).context("错误缺少 incidentId")?.to_owned();
    Uuid::parse_str(&supplied)?;
    let group = json!([event["runId"], event["context"]["jobId"], if event["context"]["jobId"].is_null() {event["context"]["operationId"].clone()} else {Value::Null},
        event["component"], event["event"], event["error"]["code"], event["data"]["stage"], event["data"]["endpointName"]]);
    let incident_path = directory.join(format!("{supplied}.json"));
    let found: Option<Value> = if incident_path.is_file() { Some(serde_json::from_reader(BufReader::new(File::open(&incident_path)?))?) } else { None };
    let now = Utc::now();
    let mut incident = found.unwrap_or_else(|| json!({"incidentId": supplied, "reportId": Uuid::new_v4().to_string(),
        "revision": 0, "occurrenceCount": 0, "firstSeenAt": event["timestamp"], "group": group, "state": "pending",
        "runId": if event["error"]["code"] == "PROCESS_ABNORMAL_EXIT" {event["context"]["originRunId"].clone()} else {event["runId"].clone()},
        "context": event["context"], "originalError": event["error"], "triggerEvent": event, "exportError": null}));
    event["error"]["incidentId"] = incident["incidentId"].clone();
    incident["originalError"]["incidentId"] = incident["incidentId"].clone();
    if incident["triggerEvent"].is_null() { incident["triggerEvent"] = event.clone(); }
    incident["triggerEvent"]["error"]["incidentId"] = incident["incidentId"].clone();
    if reference.is_null() && (incident["occurrenceCount"] == 0 || incident["lastErrorId"] != event["error"]["errorId"] && incident["originalError"]["errorId"] != event["error"]["errorId"]) {
        incident["occurrenceCount"] = json!(incident["occurrenceCount"].as_u64().unwrap_or(0) + event["data"]["summary"]["occurrences"].as_u64().unwrap_or(1));
    }
    incident["lastErrorId"] = event["error"]["errorId"].clone();
    incident["lastSeenAt"] = event["timestamp"].clone();
    incident["lastSeenAtMillis"] = json!(now.timestamp_millis());
    incident["lastEventId"] = event["eventId"].clone();
    incident["lastEvent"] = event.clone();
    if incident["state"] == "ready" && incident["archivedEventId"] != incident["lastEventId"] {
        incident["state"] = json!("pending");
    }
    atomic_json(&directory.join(format!("{}.json", incident["incidentId"].as_str().unwrap())), &incident)?;
    atomic_json(&reference_path, &json!({"incidentId": incident["incidentId"], "runId": incident["runId"], "errorId": error_id}))?;
    Ok(())
}

#[derive(Clone)]
struct Work { root: PathBuf, identity: super::context::Identity, incident_id: String, cancelled: Arc<AtomicBool> }
struct Scheduled { work: Work, due: Instant, active: bool, dirty: bool, force: bool }
#[derive(Default)]
struct Queue { entries: BTreeMap<String, Scheduled>, closing: bool, deferred: BTreeSet<(PathBuf, String)> }
static REPORT_QUEUE: OnceLock<Arc<(Mutex<Queue>, Condvar)>> = OnceLock::new();

fn queue() -> &'static Arc<(Mutex<Queue>, Condvar)> {
    REPORT_QUEUE.get_or_init(|| {
        let queue = Arc::new((Mutex::new(Queue::default()), Condvar::new()));
        for index in 0..2 {
            let queue = Arc::clone(&queue);
            std::thread::Builder::new().name(format!("panoon-report-{index}")).spawn(move || loop {
                let (key, work) = {
                    let mut state = queue.0.lock().unwrap();
                    loop {
                        let ready = state.entries.iter().find(|(_, item)| !item.active && (state.closing || item.due <= Instant::now())).map(|(key, _)| key.clone());
                        if let Some(key) = ready {
                            let item = state.entries.get_mut(&key).unwrap(); item.active = true; item.dirty = false;
                            break (key, item.work.clone());
                        }
                        if state.closing && state.entries.is_empty() { return; }
                        state = queue.1.wait_timeout(state, Duration::from_millis(100)).unwrap().0;
                    }
                };
                generate(&work);
                let mut state = queue.0.lock().unwrap();
                let closing = state.closing;
                let item = state.entries.get_mut(&key).unwrap();
                if item.dirty && !item.work.cancelled.load(Ordering::Acquire) {
                    item.active = false;
                    item.due = Instant::now() + if closing || item.force { Duration::ZERO } else { Duration::from_secs(10) };
                } else { state.entries.remove(&key); }
                queue.1.notify_all();
            }).expect("无法创建错误报告任务");
        }
        queue
    })
}

fn generate(work: &Work) {
    let result = export::create_automatic_report(&work.root, &work.identity, json!({}), ReportScope { scope: "incident".into(),
        run_id: None, operation_id: None, incident_id: Some(work.incident_id.clone()), from: None, to: None }, &work.cancelled);
    if let Err(error) = result {
        // assign() already durably saved the trigger, original error and refs.
        // Shutdown cancellation leaves that outbox intact for startup recovery.
        if work.cancelled.load(Ordering::Acquire) { return; }
        let saved = (|| -> Result<()> {
            let _guard = DirectoryLock::acquire(work.root.join("incidents.guard"))?;
            let path = work.root.join("incidents").join(format!("{}.json", work.incident_id));
            let mut incident: Value = serde_json::from_reader(BufReader::new(File::open(&path)?))?;
            incident["state"] = json!("failed");
            incident["exportError"] = json!(super::redaction::text(&error.to_string()));
            atomic_json(&path, &incident)
        })();
        eprintln!("PanoOn REPORT_EXPORT_FAILED: {}", super::redaction::text(&error.to_string()));
        if let Err(failure) = saved { eprintln!("PanoOn INCIDENT_STATE_FAILED: {failure}"); }
    }
}

fn enqueue(logger: &RuntimeLogger, id: &str, force: bool) -> Result<()> {
    let wait = if force {0} else {30_000};
    let queue = queue();
    let mut state = queue.0.lock().unwrap();
    if state.deferred.contains(&(logger.root.clone(), logger.identity.process_instance_id.clone())) { return Ok(()); }
    let key = format!("{}:{id}", logger.root.display());
    if let Some(item) = state.entries.get_mut(&key) {
        item.dirty = true; item.force |= force;
        if force { item.due = Instant::now(); }
    } else {
        anyhow::ensure!(state.entries.len() < 4096, "报告队列已经达到容量限制");
        state.entries.insert(key, Scheduled { work: Work { root: logger.root.clone(), identity: logger.identity.clone(), incident_id: id.to_owned(), cancelled: Arc::new(AtomicBool::new(false)) },
            due: Instant::now() + Duration::from_millis(wait), active: false, dirty: false, force });
    }
    queue.1.notify_all();
    Ok(())
}

pub fn schedule(logger: &RuntimeLogger, event: &Value) -> Result<()> {
    enqueue(logger, event["error"]["incidentId"].as_str().context("错误缺少 incidentId")?, event["level"] == "fatal")
}

pub fn finalize(logger: &RuntimeLogger, context: &Value, all: bool) -> Result<()> {
    if REPORT_QUEUE.get().is_some_and(|queue| queue.0.lock().unwrap().deferred.contains(&(logger.root.clone(), logger.identity.process_instance_id.clone()))) { return Ok(()); }
    for entry in fs::read_dir(logger.root.join("incidents"))? {
        let path = entry?.path();
        if path.extension().is_none_or(|extension| extension != "json") { continue; }
        let record: Value = serde_json::from_reader(BufReader::new(File::open(path)?))?;
        let related = context["jobId"].is_string() && context["jobId"] == record["context"]["jobId"]
            || context["operationId"].is_string() && context["operationId"] == record["context"]["operationId"];
        // A completed archive needs another revision only after a new event.
        let clean = record["state"] == "ready" && record["archivedEventId"].is_string() && record["archivedEventId"] == record["lastEventId"];
        if !clean && record["runId"] == logger.identity.run_id && (all || related) { enqueue(logger, record["incidentId"].as_str().unwrap(), true)?; }
    }
    Ok(())
}

pub fn finish() -> Result<()> {
    let Some(queue) = REPORT_QUEUE.get() else { return Ok(()); };
    let deadline = Instant::now() + Duration::from_secs(60);
    let mut state = queue.0.lock().unwrap(); state.closing = true; queue.1.notify_all();
    while !state.entries.is_empty() {
        anyhow::ensure!(Instant::now() < deadline, "错误报告生成尚未完成");
        state = queue.1.wait_timeout(state, Duration::from_millis(100)).unwrap().0;
    }
    Ok(())
}

/// Only automatic archives are deferred. The writer still fsyncs accepted
/// events and normal process/run close markers before the application exits.
pub fn defer_for_desktop(logger: &RuntimeLogger) {
    let queue = queue();
    let mut state = queue.0.lock().unwrap();
    state.deferred.insert((logger.root.clone(), logger.identity.process_instance_id.clone()));
    state.entries.retain(|_, item| {
        if item.work.root != logger.root || item.work.identity.process_instance_id != logger.identity.process_instance_id { return true; }
        item.work.cancelled.store(true, Ordering::Release);
        item.active
    });
    queue.1.notify_all();
}

pub fn finish_deferred(logger: &RuntimeLogger) -> Result<()> {
    let Some(queue) = REPORT_QUEUE.get() else { return Ok(()); };
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut state = queue.0.lock().unwrap();
    while state.entries.values().any(|item| item.work.root == logger.root && item.work.identity.process_instance_id == logger.identity.process_instance_id) {
        anyhow::ensure!(Instant::now() < deadline, "诊断归档正在释放文件，已保存的记录保持完整；请重试关闭");
        state = queue.1.wait_timeout(state, Duration::from_millis(10)).unwrap().0;
    }
    Ok(())
}

pub fn queued() -> usize { REPORT_QUEUE.get().map_or(0, |queue| queue.0.lock().unwrap().entries.len()) }

pub fn pending(root: &Path) -> Result<usize> {
    let mut count = 0;
    for entry in fs::read_dir(root.join("incidents"))? {
        let path = entry?.path();
        if path.extension().is_some_and(|extension| extension == "json") {
            let incident: Value = serde_json::from_reader(BufReader::new(File::open(path)?))?;
            if matches!(incident["state"].as_str(), Some("pending" | "collecting")) { count += 1; }
        }
    }
    Ok(count)
}

#[cfg(test)]
mod desktop_close_tests {
    use super::*;
    use std::sync::mpsc;

    // These cases share the process-wide automatic-report worker pool. Never
    // call finish(): it intentionally ends that pool for a process exit.
    static SERIAL: Mutex<()> = Mutex::new(());

    struct Fixture {
        root: PathBuf,
        logger: Option<Arc<RuntimeLogger>>,
        closed: bool,
    }

    impl Fixture {
        fn new(label: &str) -> Self {
            let root = std::env::temp_dir().join(format!("panoon-desktop-close-{label}-{}", Uuid::new_v4()));
            let logger = RuntimeLogger::open(root.clone(), "desktop").unwrap();
            Self { root, logger: Some(logger), closed: false }
        }

        fn logger(&self) -> &Arc<RuntimeLogger> { self.logger.as_ref().unwrap() }

        fn reopen(&mut self) {
            drop(self.logger.take());
            self.logger = Some(RuntimeLogger::open(self.root.clone(), "desktop").unwrap());
            self.closed = false;
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            if let Some(logger) = self.logger.take() {
                if !self.closed { let _ = logger.close_for_desktop(); }
                drop(logger);
            }
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    fn read_json(path: impl AsRef<Path>) -> Value {
        serde_json::from_reader(File::open(path).unwrap()).unwrap()
    }

    fn until(mut condition: impl FnMut() -> bool, message: &str) {
        let deadline = Instant::now() + Duration::from_secs(8);
        while !condition() {
            assert!(Instant::now() < deadline, "{message}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    fn queued_for(root: &Path) -> usize {
        queue().0.lock().unwrap().entries.values().filter(|item| item.work.root == root).count()
    }

    fn record_error(logger: &RuntimeLogger) -> Value {
        let cause = anyhow::anyhow!("synthetic desktop-close durability check");
        logger.record("error", "operation.failed", "关闭持久化合成诊断", json!({"action":"desktop-close-archive-test"}),
            json!({"operationId":Uuid::new_v4().to_string()}),
            Some(super::super::event::normalize_error(&cause, "QA_CLOSE_FLOW_PENDING", "desktop-close-test"))).unwrap()
    }

    fn assert_core_durable(fixture: &Fixture, event: &Value, report_id: &Value) {
        let logger = fixture.logger();
        let incident_id = event["error"]["incidentId"].as_str().unwrap();
        let incident = read_json(fixture.root.join("incidents").join(format!("{incident_id}.json")));
        assert_eq!(incident["reportId"], *report_id);
        assert_eq!(incident["triggerEvent"]["eventId"], event["eventId"]);
        assert_eq!(incident["originalError"]["errorId"], event["error"]["errorId"]);
        assert_eq!(incident["originalError"]["code"], "QA_CLOSE_FLOW_PENDING");
        let reference = read_json(fixture.root.join("error-refs").join(format!("{}.json", event["error"]["errorId"].as_str().unwrap())));
        assert_eq!(reference["incidentId"], event["error"]["incidentId"]);
        let process = read_json(logger.writer.directory.join("process.json"));
        assert_eq!(process["state"], "closed");
        let run = read_json(fixture.root.join("runs").join(&logger.identity.run_id).join("run.json"));
        assert_eq!(run["state"], "closed");
        assert!(run["endedAt"].is_string());
        let events = fs::read_to_string(logger.writer.directory.join("events.jsonl")).unwrap();
        let events = events.lines().map(|line| serde_json::from_str::<Value>(line).unwrap()).collect::<Vec<_>>();
        assert!(events.iter().any(|item| item["eventId"] == event["eventId"]));
        assert!(events.iter().any(|item| item["event"] == "application.closed" && item["data"]["outcome"] == "completed"));
    }

    fn blocked_archive_closes_and_recovers(label: &str, locks: &[&str]) {
        let _serial = SERIAL.lock().unwrap_or_else(|error| error.into_inner());
        let mut fixture = Fixture::new(label);
        let guards = locks.iter().map(|name| DirectoryLock::acquire(fixture.root.join(name)).unwrap()).collect::<Vec<_>>();
        let event = record_error(fixture.logger());
        let incident_id = event["error"]["incidentId"].as_str().unwrap().to_owned();
        let incident_path = fixture.root.join("incidents").join(format!("{incident_id}.json"));
        let report_id = read_json(&incident_path)["reportId"].clone();
        // Force the real queued automatic worker to start while the native
        // export/retention lock is still held, rather than testing an idle queue.
        enqueue(fixture.logger(), &incident_id, true).unwrap();
        until(|| queue().0.lock().unwrap().entries.values().any(|item| item.work.root == fixture.root && item.active),
            "automatic archive never entered its blocked work");
        assert_ne!(read_json(&incident_path)["state"], "ready");

        let closer = Arc::clone(fixture.logger());
        let (sender, receiver) = mpsc::channel();
        let started = Instant::now();
        let worker = std::thread::spawn(move || { let _ = sender.send(closer.close_for_desktop()); });
        let result = receiver.recv_timeout(Duration::from_secs(3));
        let elapsed = started.elapsed();
        // Always release only our own guards before joining, including when an
        // assertion is about to fail, so a regression cannot leak held locks.
        drop(guards);
        worker.join().unwrap();
        result.expect("desktop close waited for optional archive locks").unwrap();
        assert!(elapsed < Duration::from_secs(3), "desktop close took {elapsed:?}");
        fixture.closed = true;
        assert_core_durable(&fixture, &event, &report_id);
        assert!(matches!(read_json(&incident_path)["state"].as_str(), Some("pending" | "collecting")));
        assert_eq!(queued_for(&fixture.root), 0);

        fixture.reopen();
        super::super::recovery::recover(fixture.logger()).unwrap();
        assert_eq!(read_json(&incident_path)["incidentId"], event["error"]["incidentId"]);
        assert_eq!(read_json(&incident_path)["reportId"], report_id);
        // This intentionally exercises same-process reopen. A stale root in
        // Queue.deferred must not suppress recovery for a new logger generation.
        assert_eq!(queued_for(&fixture.root), 1, "reopened logger remained deferred instead of recovering its durable incident");
        enqueue(fixture.logger(), &incident_id, true).unwrap();
        until(|| read_json(&incident_path)["state"] == "ready" && queued_for(&fixture.root) == 0,
            "recovered incident did not reach ready");
        let ready = read_json(&incident_path);
        assert_eq!(ready["incidentId"], event["error"]["incidentId"]);
        assert_eq!(ready["reportId"], report_id);
        assert_eq!(ready["archivedEventId"], ready["lastEventId"]);
        let revision = ready["revision"].clone();
        assert!(revision.as_u64().unwrap() > 0);
        super::super::recovery::recover(fixture.logger()).unwrap();
        assert_eq!(queued_for(&fixture.root), 0, "startup recovery re-enqueued an already ready incident");
        assert_eq!(read_json(&incident_path)["revision"], revision);
    }

    #[test]
    fn desktop_close_cancels_two_blocked_export_slots_and_recovers_same_incident() {
        blocked_archive_closes_and_recovers("export-slots", &["export-0.guard", "export-1.guard"]);
    }

    #[test]
    fn desktop_close_cancels_blocked_retention_and_recovers_same_incident() {
        blocked_archive_closes_and_recovers("retention", &["retention.guard"]);
    }

    #[test]
    fn desktop_close_does_not_archive_an_unchanged_ready_incident_again() {
        let _serial = SERIAL.lock().unwrap_or_else(|error| error.into_inner());
        let fixture = Fixture::new("ready-once");
        let event = record_error(fixture.logger());
        let incident_id = event["error"]["incidentId"].as_str().unwrap();
        let path = fixture.root.join("incidents").join(format!("{incident_id}.json"));
        enqueue(fixture.logger(), incident_id, true).unwrap();
        until(|| read_json(&path)["state"] == "ready" && queued_for(&fixture.root) == 0, "initial automatic archive never completed");
        let before = read_json(&path);
        finalize(fixture.logger(), &json!({}), true).unwrap();
        finalize(fixture.logger(), &event["context"], false).unwrap();
        assert_eq!(queued_for(&fixture.root), 0, "finalize queued an identical already archived event");
        assert_eq!(read_json(&path)["revision"], before["revision"]);
        assert_eq!(read_json(&path)["reportId"], before["reportId"]);
    }
}
