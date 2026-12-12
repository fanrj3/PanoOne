pub mod context;
pub mod event;
pub mod redaction;
pub mod writer;
pub mod export;
pub mod incident;
pub mod retention;
pub mod recovery;
pub mod settings;
pub mod network;
pub mod security;
pub mod remote;
pub mod io;
pub mod jsonl;
mod policy;
mod capacity;

use std::{fs::{self, File, OpenOptions}, path::PathBuf, sync::{Arc, Mutex, OnceLock}, time::Instant};
use anyhow::{bail, Context, Result};
use chrono::{SecondsFormat, Utc};
use serde_json::{json, Value};
use uuid::Uuid;
use context::Identity;
use writer::{atomic_json, DirectoryLock, Writer};

static LOGGER: OnceLock<Arc<RuntimeLogger>> = OnceLock::new();
static INITIALIZE: Mutex<()> = Mutex::new(());
std::thread_local! { static PANICKING: std::cell::Cell<bool> = const { std::cell::Cell::new(false) }; }

pub struct RuntimeLogger {
    pub identity: Identity,
    pub root: PathBuf,
    pub writer: Writer,
    started: Instant,
    sequence: Mutex<u64>,
    validator: jsonschema::Validator,
    _lease: File,
    panic_file: Mutex<File>,
    frontend_receipts: Mutex<std::collections::HashMap<String, std::collections::BTreeMap<u64, String>>>,
    settings: Mutex<settings::LoggingSettings>,
    policy: Mutex<policy::Policy>,
    policy_thread: Mutex<Option<(std::sync::mpsc::Sender<()>, std::thread::JoinHandle<()>)>>,
}

impl RuntimeLogger {
    pub fn open(root: PathBuf, component: &str) -> Result<Arc<Self>> {
        fs::create_dir_all(&root).with_context(|| format!("无法创建诊断根目录：{}", root.display()))?;
        // The managed Codex desktop sandbox denies Windows ACL inspection even
        // for a workspace owned by this process. Keep the production guard
        // strict; allow only a debug QA run to use the sandbox's normal file
        // permissions so the Tauri UI can still be exercised.
        let skip_debug_acl = cfg!(debug_assertions)
            && std::env::var("PANOON_DEV_SKIP_DIAGNOSTIC_ACL").as_deref() == Ok("1");
        if !skip_debug_acl {
            security::secure_directory(&root).with_context(|| format!("无法验证诊断根目录权限：{}", root.display()))?;
        }
        for name in ["runs", "incidents", "reports", "staging", "error-refs"] {
            let directory = root.join(name);
            fs::create_dir_all(&directory).with_context(|| format!("无法创建诊断共享目录：{}", directory.display()))?;
        }
        let installation = root.join("installation.json");
        // Read-only commands (TUI, maintenance) must not fail when another
        // process holds the installation lock: only creation needs the lock.
        let host_id = if installation.exists() {
            let file = File::open(&installation).with_context(|| format!("无法读取诊断安装标识：{}", installation.display()))?;
            let value: Value = serde_json::from_reader(file).with_context(|| format!("诊断安装标识格式无效：{}", installation.display()))?;
            Uuid::parse_str(value["hostId"].as_str().context("安装标识缺失")?)?.to_string()
        } else {
            let guard = DirectoryLock::acquire(root.join("identity.guard"))
                .with_context(|| format!("无法取得诊断安装标识锁：{}", root.display()))?;
            let host_id = if installation.exists() {
                let file = File::open(&installation).with_context(|| format!("无法读取诊断安装标识：{}", installation.display()))?;
                let value: Value = serde_json::from_reader(file).with_context(|| format!("诊断安装标识格式无效：{}", installation.display()))?;
                Uuid::parse_str(value["hostId"].as_str().context("安装标识缺失")?)?.to_string()
            } else {
                let id = Uuid::new_v4().to_string();
                atomic_json(&installation, &json!({"hostId": id}))?;
                id
            };
            drop(guard);
            host_id
        };
        let identity = Identity { host_id, run_id: context::inherited_uuid("PANOON_LOG_RUN_ID")?.unwrap_or_else(|| Uuid::new_v4().to_string()),
            process_instance_id: context::inherited_uuid("PANOON_LOG_PROCESS_ID")?.unwrap_or_else(|| Uuid::new_v4().to_string()), parent_process_instance_id: context::inherited_uuid("PANOON_LOG_PARENT_PROCESS_ID")?,
            pid: std::process::id(), component: component.into(), version: env!("CARGO_PKG_VERSION").into(),
            build_id: option_env!("PANOON_BUILD_ID").unwrap_or("").into(), started_at: Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true), lease_protocol: "os-v1".into() };
        let run = root.join("runs").join(&identity.run_id);
        fs::create_dir_all(run.join("processes")).with_context(|| format!("无法创建诊断运行目录：{}", run.display()))?;
        if !run.join("run.json").exists() { atomic_json(&run.join("run.json"), &json!({"identity": identity, "state": "running"}))?; }
        let directory = run.join("processes").join(&identity.process_instance_id);
        fs::create_dir_all(&directory).with_context(|| format!("无法创建诊断进程目录：{}", directory.display()))?;
        let lease_path = directory.join("process.lock");
        let lease = OpenOptions::new().create_new(true).read(true).write(true).open(&lease_path)
            .with_context(|| format!("无法创建诊断进程租约：{}", lease_path.display()))?;
        anyhow::ensure!(writer::try_lock_file(&lease).with_context(|| format!("无法锁定诊断进程租约：{}", lease_path.display()))?, "进程日志已经存在写入者");
        let schema: Value = serde_json::from_str(event::EVENT_SCHEMA)?;
        let validator = jsonschema::options().with_draft(jsonschema::Draft::Draft202012).should_validate_formats(true).build(&schema)?;
        let writer = Writer::start(directory.clone(), identity.clone(), event::LOG_FILE_BYTES)
            .with_context(|| format!("无法启动诊断文件记录器：{}", directory.display()))?;
        let panic_path = writer.directory.join("panic.jsonl");
        let panic_file = OpenOptions::new().create_new(true).append(true).open(&panic_path)
            .with_context(|| format!("无法创建诊断紧急日志：{}", panic_path.display()))?;
        let settings = settings::LoggingSettings::load(&root)
            .with_context(|| format!("无法读取诊断设置：{}", root.join("settings.json").display()))?;
        let logger = Arc::new(Self { identity, root, writer, started: Instant::now(), sequence: Mutex::new(0), validator, _lease: lease, panic_file: Mutex::new(panic_file),
            frontend_receipts: Mutex::new(std::collections::HashMap::new()), settings: Mutex::new(settings),
            policy: Mutex::new(policy::Policy::default()), policy_thread: Mutex::new(None) });
        logger.record("info", "application.started", "应用启动", json!({"version": env!("CARGO_PKG_VERSION"),
            "os": std::env::consts::OS, "arch": std::env::consts::ARCH}), json!({}), None)
            .with_context(|| format!("无法记录诊断启动事件：{}", logger.root.display()))?;
        logger.flush().with_context(|| format!("无法持久化诊断启动事件：{}", logger.root.display()))?;
        let weak = Arc::downgrade(&logger);
        let (stop, stopped) = std::sync::mpsc::channel();
        let worker = std::thread::Builder::new().name("panoon-log-summary".into()).spawn(move || {
            while matches!(stopped.recv_timeout(std::time::Duration::from_secs(1)), Err(std::sync::mpsc::RecvTimeoutError::Timeout)) {
                let Some(logger) = weak.upgrade() else { break; };
                let result = logger.flush_policy(false).and_then(|_| {
                    *logger.settings.lock().unwrap() = settings::LoggingSettings::load(&logger.root)?;
                    Ok(())
                });
                if let Err(error) = result { eprintln!("PanoOn LOG_SUMMARY_FAILED: {error}"); std::process::exit(74); }
            }
        })?;
        *logger.policy_thread.lock().unwrap() = Some((stop, worker));
        Ok(logger)
    }

    pub fn record(&self, level: &str, event: &str, message: &str, data: Value, context: Value, error: Option<Value>) -> Result<Value> {
        if level == "debug" && self.settings.lock().unwrap().level != "debug" { return Ok(json!({"accepted": false, "reason": "level"})); }
        context::validate_context(&context)?;
        let mut inherited = context::current();
        inherited.as_object_mut().context("当前操作关联信息无效")?.extend(context.as_object().unwrap().clone());
        let context = inherited;
        let mut sequence = self.sequence.lock().expect("日志序号不可用");
        *sequence += 1;
        let number = *sequence;
        drop(sequence);
        let mut item = json!({"schemaVersion": 1, "eventId": Uuid::new_v4().to_string(),
            "timestamp": Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true), "monotonicMs": self.started.elapsed().as_millis() as u64,
            "sequence": number, "level": level, "component": self.identity.component, "event": event, "message": message,
            "hostId": self.identity.host_id, "runId": self.identity.run_id, "processInstanceId": self.identity.process_instance_id,
            "producerId": self.identity.process_instance_id, "pid": self.identity.pid, "parentProcessInstanceId": self.identity.parent_process_instance_id,
            "context": context, "data": data, "error": error, "contentLimits": {"truncated": false, "fields": []}});
        self.prepare(&mut item)?;
        let debug = self.settings.lock().unwrap().level == "debug";
        let events = self.policy.lock().unwrap().observe(item.clone(), debug);
        for mut event in events {
            self.persist(&mut event)?;
            if event["eventId"] == item["eventId"] { item = event; }
        }
        self.policy.lock().unwrap().receipt(&mut item);
        if event == "application.closed" { self.flush_policy(true)?; }
        if event == "operation.finished" || event == "application.closed" { incident::finalize(self, &item["context"], event == "application.closed")?; }
        Ok(item)
    }

    fn persist(&self, item: &mut Value) -> Result<()> {
        if item.as_object_mut().unwrap().remove("generated").is_some() {
            let mut sequence = self.sequence.lock().unwrap(); *sequence += 1;
            item["schemaVersion"] = json!(1); item["eventId"] = json!(Uuid::new_v4().to_string());
            if item["timestamp"].is_null() { item["timestamp"] = json!(Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)); }
            item["monotonicMs"] = json!(self.started.elapsed().as_millis() as u64); item["sequence"] = json!(*sequence);
            item["hostId"] = json!(self.identity.host_id); item["runId"] = json!(self.identity.run_id);
            item["processInstanceId"] = json!(self.identity.process_instance_id); item["producerId"] = json!(self.identity.process_instance_id);
            item["pid"] = json!(self.identity.pid); item["component"] = json!(self.identity.component);
            item["parentProcessInstanceId"] = json!(self.identity.parent_process_instance_id);
        }
        self.prepare(item)?;
        let critical = matches!(item["level"].as_str(), Some("error" | "fatal"));
        if critical { incident::assign(self, item)?; self.writer.emergency(item)?; }
        self.writer.submit(item, critical)?;
        if critical { self.policy.lock().unwrap().confirmed(item); incident::schedule(self, item)?; }
        Ok(())
    }

    fn flush_policy(&self, force: bool) -> Result<()> {
        let pending = self.policy.lock().unwrap().drain(force);
        for mut item in pending { self.persist(&mut item)?; }
        Ok(())
    }

    fn prepare(&self, item: &mut Value) -> Result<()> {
        let original = serde_json::to_vec(item)?.len();
        *item = redaction::value(item);
        let mut fields = Vec::new();
        for name in ["message", "data", "error"] { redaction::limit(&mut item[name], name, &mut fields, 0); }
        item["contentLimits"] = json!({"truncated": !fields.is_empty(), "fields": fields, "originalBytes": original, "retainedBytes": 0});
        let size = serde_json::to_vec(item)?.len();
        if size > event::MAX_EVENT_BYTES - 1024 {
            item["data"] = json!({"summary": "<SIZE_LIMIT>"});
            item["contentLimits"]["truncated"] = json!(true);
            item["contentLimits"]["fields"].as_array_mut().unwrap().push(json!("data:sizeLimit"));
            while serde_json::to_vec(item)?.len() > event::MAX_EVENT_BYTES - 1024 {
                let Some(causes) = item["error"]["causes"].as_array_mut() else { break; };
                if causes.pop().is_none() { break; }
                let omitted = item["error"]["details"]["omittedCauseCount"].as_u64().unwrap_or(0) + 1;
                item["error"]["details"]["omittedCauseCount"] = json!(omitted);
            }
            item["contentLimits"]["fields"].as_array_mut().unwrap().push(json!("error.causes:sizeLimit"));
        }
        if serde_json::to_vec(item)?.len() > event::MAX_EVENT_BYTES { bail!("LOG_EVENT_TOO_LARGE：处理后的事件超过 256 KiB"); }
        item["contentLimits"]["retainedBytes"] = json!(serde_json::to_vec(item)?.len());
        self.validator.validate(item).map_err(|error| anyhow::anyhow!("日志格式无效：{error}"))
    }

    pub fn append_frontend(&self, events: Vec<Value>) -> Result<Value> {
        if events.len() > 100 || serde_json::to_vec(&events)?.len() > 256 * 1024 { bail!("前端日志批次超过限制"); }
        let mut confirmed = Vec::new();
        let mut producers = self.frontend_receipts.lock().expect("前端日志标识不可用");
        for mut item in events {
            let id = item["eventId"].as_str().context("前端日志缺少 eventId")?.to_owned();
            Uuid::parse_str(&id)?;
            let producer = item["producerId"].as_str().context("前端日志缺少 producerId")?.to_owned();
            Uuid::parse_str(&producer)?;
            let sequence = item["sequence"].as_u64().filter(|sequence| *sequence > 0).context("前端日志序号无效")?;
            if !producers.contains_key(&producer) {
                let directory = self.writer.directory.join("producer-receipts");
                fs::create_dir_all(&directory)?;
                if producers.len() >= 128 {
                    let previous = producers.keys().next().unwrap().clone();
                    atomic_json(&directory.join(format!("{previous}.json")), &serde_json::to_value(producers.get(&previous).unwrap())?)?;
                    producers.remove(&previous);
                }
                let path = directory.join(format!("{producer}.json"));
                let receipts = if path.is_file() { serde_json::from_reader(File::open(path)?)? } else { std::collections::BTreeMap::new() };
                producers.insert(producer.clone(), receipts);
            }
            let known = producers.entry(producer).or_default();
            if let Some(existing) = known.get(&sequence) {
                if existing != &id { bail!("前端日志重复序号对应不同事件"); }
                confirmed.push(id); continue;
            }
            if known.last_key_value().is_some_and(|(last, _)| sequence <= *last) { bail!("前端日志序号已经过期"); }
            item["hostId"] = json!(self.identity.host_id);
            item["runId"] = json!(self.identity.run_id);
            item["processInstanceId"] = json!(self.identity.process_instance_id);
            item["parentProcessInstanceId"] = json!(self.identity.parent_process_instance_id);
            item["pid"] = json!(self.identity.pid);
            item["component"] = json!("frontend");
            self.prepare(&mut item)?;
            self.persist(&mut item)?;
            known.insert(sequence, id.clone());
            while known.len() > 512 { known.pop_first(); }
            confirmed.push(id);
        }
        Ok(json!({"confirmedEventIds": confirmed, "lastPersistedSequence": self.flush()?}))
    }

    pub fn flush(&self) -> Result<u64> { self.writer.flush(false) }

    /// A settings poll must not inspect storage or wait for retention work.
    pub fn settings_status(&self) -> Result<Value> {
        let settings = self.settings.lock().expect("日志设置不可用").clone();
        Ok(json!({"settings": settings}))
    }

    pub fn status(&self) -> Result<Value> {
        let state = self.writer.health.0.lock().expect("日志状态不可用").clone();
        let storage = retention::storage_status(&self.root)?;
        Ok(json!({"directory": self.root, "runId": self.identity.run_id, "processInstanceId": self.identity.process_instance_id,
            "queuedBytes": state.queued_bytes, "queuedEvents": state.queued_events, "lastPersistedSequence": state.last_persisted_sequence,
            "failure": state.failure, "maintenanceFailure": state.maintenance_failure,
            "usageBytes": storage["usageBytes"], "storage": storage,
            "pendingReports": incident::pending(&self.root)?.max(incident::queued()), "settings": settings::LoggingSettings::load(&self.root)?}))
    }

    pub fn close(&self) -> Result<()> {
        self.close_impl(false)
    }

    pub fn close_for_desktop(&self) -> Result<()> {
        self.close_impl(true)
    }

    fn close_impl(&self, defer_archives: bool) -> Result<()> {
        if defer_archives { incident::defer_for_desktop(self); }
        if let Some((stop, worker)) = self.policy_thread.lock().unwrap().take() {
            let _ = stop.send(());
            worker.join().map_err(|_| anyhow::anyhow!("日志统计线程异常结束"))?;
        }
        crate::runtime::process_lifecycle::wait_for_output().map_err(anyhow::Error::msg)?;
        self.record("info", "application.closed", "应用关闭", json!({"outcome": "completed"}), json!({}), None)?;
        self.flush()?;
        if defer_archives { incident::finish_deferred(self)?; }
        else { incident::finish()?; }
        self.writer.flush(true)?;
        if self.identity.parent_process_instance_id.is_none() {
            atomic_json(&self.root.join("runs").join(&self.identity.run_id).join("run.json"), &json!({"identity": self.identity, "state": "closed", "endedAt": Utc::now().to_rfc3339()}))?;
        }
        Ok(())
    }

    pub fn mark_child_stopped(&self, process_id: &str, pid: u32, outcome: &str) -> Result<()> {
        Uuid::parse_str(process_id)?;
        anyhow::ensure!(["cancelled", "shutdown"].contains(&outcome), "子进程关闭结果无效");
        let _guard = DirectoryLock::acquire(self.root.join("recovery.guard"))?;
        let directory = self.root.join("runs").join(&self.identity.run_id).join("processes").join(process_id);
        let path = directory.join("process.json");
        if !path.is_file() { return Ok(()); }
        let mut state: Value = serde_json::from_reader(File::open(&path)?)?;
        anyhow::ensure!(state["identity"]["processInstanceId"] == process_id && state["identity"]["parentProcessInstanceId"] == self.identity.process_instance_id && state["identity"]["pid"] == pid, "子进程日志身份不匹配");
        if state["state"] != "running" { return Ok(()); }
        let lease = OpenOptions::new().read(true).write(true).open(directory.join("process.lock"))?;
        anyhow::ensure!(writer::try_lock_file(&lease)?, "子进程日志尚未关闭");
        state["state"] = json!("closed"); state["outcome"] = json!(outcome); state["endedAt"] = json!(Utc::now().to_rfc3339());
        state["unconfirmedRange"] = json!({"previous": state["unconfirmedRange"], "afterSequence": state["lastPersistedSequence"], "lastAcceptedSequence": null,
            "reason": "父进程确认请求的停止已经完成，最后确认位置之后的数据未知"});
        atomic_json(&path, &state)
    }

    pub fn child_environment(&self) -> [(String, String); 6] {
        [("PANOON_DIAGNOSTICS_DIR".into(), self.root.to_string_lossy().into_owned()),
            ("PANOON_LOG_RUN_ID".into(), self.identity.run_id.clone()),
            ("PANOON_LOG_PROCESS_ID".into(), Uuid::new_v4().to_string()),
            ("PANOON_LOG_PARENT_PROCESS_ID".into(), self.identity.process_instance_id.clone()),
            ("PANOON_BUILD_ID".into(), self.identity.build_id.clone()),
            ("PANOON_APP_VERSION".into(), self.identity.version.clone())]
    }

    pub fn update_settings(&self, mut settings: settings::LoggingSettings) -> Result<Value> {
        settings.debug_expires_at_millis = if settings.level == "debug" { Utc::now().timestamp_millis() + 30 * 60 * 1000 } else { 0 };
        settings.save(&self.root)?;
        *self.settings.lock().unwrap() = settings.clone();
        self.record("info", "configuration.applied", "日志配置生效", json!({"configuration": settings, "configurationSource": "settings.json"}), json!({}), None)?;
        Ok(serde_json::to_value(settings)?)
    }
}

pub fn initialize(component: &str) -> Result<Arc<RuntimeLogger>> {
    let _initializing = INITIALIZE.lock().expect("日志初始化状态不可用");
    if let Some(logger) = LOGGER.get() { return Ok(Arc::clone(logger)); }
    let logger = RuntimeLogger::open(context::diagnostics_dir()?, component)?;
    LOGGER.set(Arc::clone(&logger)).map_err(|_| anyhow::anyhow!("日志记录器已经初始化"))?;
    let _ = std::panic::take_hook();
    let panic_logger = Arc::clone(&logger);
    std::panic::set_hook(Box::new(move |info| {
        if PANICKING.with(|state| state.replace(true)) { return; }
        let error = anyhow::anyhow!(info.to_string());
        let result = (|| -> Result<()> {
            use std::io::Write;
            let mut item = json!({"schemaVersion": 1, "eventId": Uuid::new_v4().to_string(), "timestamp": Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
                "monotonicMs": panic_logger.started.elapsed().as_millis(), "sequence": 1, "level": "fatal", "component": panic_logger.identity.component,
                "event": "process.panic", "message": "Rust panic", "hostId": panic_logger.identity.host_id, "runId": panic_logger.identity.run_id,
                "processInstanceId": panic_logger.identity.process_instance_id, "producerId": Uuid::new_v4().to_string(), "pid": panic_logger.identity.pid,
                "parentProcessInstanceId": panic_logger.identity.parent_process_instance_id, "context": context::current(), "data": {},
                "error": event::normalize_error(&error, "RUST_PANIC", "rust"), "contentLimits": {"truncated": false, "fields": []}});
            panic_logger.prepare(&mut item)?;
            let mut bytes = serde_json::to_vec(&item)?; bytes.push(b'\n');
            let mut file = panic_logger.panic_file.lock().map_err(|_| anyhow::anyhow!("panic 紧急记录器不可用"))?;
            file.write_all(&bytes)?; file.sync_all()?;
            Ok(())
        })();
        if let Err(failure) = result {
            eprintln!("PanoOn PANIC_REPORT_FAILED: {}", redaction::text(&failure.to_string()));
        }
        eprintln!("PanoOn RUST_PANIC: {}", redaction::text(&info.to_string()));
        PANICKING.with(|state| state.set(false));
    }));
    recovery::recover(&logger)?;
    Ok(logger)
}

pub fn global() -> Result<Arc<RuntimeLogger>> {
    if let Some(logger) = LOGGER.get() { Ok(Arc::clone(logger)) } else { initialize("cli") }
}

pub fn child_error(pid: u32, operation_id: &str) -> Result<Option<Value>> {
    let logger = global()?;
    let processes = logger.root.join("runs").join(&logger.identity.run_id).join("processes");
    for entry in fs::read_dir(processes)? {
        let directory = entry?.path();
        let path = directory.join("process.json");
        if !path.is_file() { continue; }
        let state: Value = serde_json::from_reader(File::open(path)?)?;
        if state["identity"]["pid"] != pid || state["identity"]["parentProcessInstanceId"] != logger.identity.process_instance_id { continue; }
        for name in ["emergency.jsonl", "fatal.jsonl", "panic.jsonl"] {
            let path = directory.join(name);
            if !path.is_file() { continue; }
            for record in jsonl::Records::open(&path)? {
                if let Some(event) = record?.value {
                    if event["context"]["operationId"] == operation_id && event["error"].is_object() { return Ok(Some(event["error"].clone())); }
                }
            }
        }
    }
    Ok(None)
}

pub fn observe<T>(name: &str, context: Value, result: Result<T>) -> Result<T> {
    let logger = global()?;
    match result {
        Ok(value) => { logger.record("info", "operation.finished", "操作完成", json!({"action": name, "outcome": "completed"}), context, None)?; Ok(value) }
        Err(error) => {
            let item = logger.record("error", "operation.failed", "操作失败", json!({"action": name, "outcome": "failed"}), context,
                Some(event::normalize_error(&error, "OPERATION_FAILED", name)))?;
            Err(anyhow::Error::new(event::RecordedError { source: error, diagnostics: item["error"].clone() }))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{sync::mpsc, time::Duration};

    struct TestLogger {
        logger: Option<Arc<RuntimeLogger>>,
        root: PathBuf,
    }

    impl TestLogger {
        fn new() -> Self {
            let root = std::env::temp_dir().join(format!("panoon-logging-status-{}", Uuid::new_v4()));
            let logger = RuntimeLogger::open(root.clone(), "desktop").unwrap();
            // Keep tests independent from the periodic settings reload and its I/O.
            if let Some((stop, worker)) = logger.policy_thread.lock().unwrap().take() {
                stop.send(()).unwrap();
                worker.join().unwrap();
            }
            Self { logger: Some(logger), root }
        }

        fn logger(&self) -> &Arc<RuntimeLogger> { self.logger.as_ref().unwrap() }
    }

    impl Drop for TestLogger {
        fn drop(&mut self) {
            if let Some(logger) = self.logger.take() {
                let _ = logger.writer.flush(true);
                drop(logger);
            }
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn logging_settings_status_uses_memory_while_retention_is_locked() {
        let fixture = TestLogger::new();
        let logger = fixture.logger();
        logger.settings.lock().unwrap().report_limit = 37;
        let expected = serde_json::to_value(logger.settings.lock().unwrap().clone()).unwrap();
        // A disk read would fail, even if it did not also wait for retention.
        fs::write(fixture.root.join("settings.json"), "invalid settings json").unwrap();
        let guard = DirectoryLock::acquire(fixture.root.join("retention.guard")).unwrap();
        let (sender, receiver) = mpsc::channel();
        let reader = Arc::clone(logger);
        let worker = std::thread::spawn(move || sender.send(reader.settings_status()).unwrap());
        let status = receiver.recv_timeout(Duration::from_millis(250));
        drop(guard);
        worker.join().unwrap();

        assert_eq!(status.expect("settings poll waited for storage").unwrap(), json!({"settings": expected}));
    }

    #[test]
    fn logging_full_status_preserves_existing_fields_and_persisted_settings() {
        let fixture = TestLogger::new();
        let mut settings = settings::LoggingSettings::default();
        settings.report_limit = 43;
        settings.save(&fixture.root).unwrap();

        let status = fixture.logger().status().unwrap();
        for field in ["directory", "runId", "processInstanceId", "queuedBytes", "queuedEvents",
            "lastPersistedSequence", "failure", "usageBytes", "storage", "pendingReports", "settings"] {
            assert!(status.get(field).is_some(), "full logging status omitted {field}");
        }
        assert_eq!(status["settings"]["reportLimit"], 43);
        assert_eq!(status["usageBytes"], status["storage"]["usageBytes"]);
        assert!(status["storage"]["categories"].is_object());
        assert!(status["storage"]["history"].is_array());
    }
}
