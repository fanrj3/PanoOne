use std::{fs::{self, OpenOptions}, io::Write, path::{Path, PathBuf}, sync::{mpsc, Arc, Condvar, Mutex}, time::{Duration, Instant}};
use anyhow::{bail, Context, Result};
use rolling_file::{BasicRollingFileAppender, RollingConditionBasic};
use serde_json::{json, Value};

use super::{context::Identity, event::*};
pub(crate) const WRITE_CONFIRM_TIMEOUT: Duration = Duration::from_secs(120);
const WRITE_LOCK_TIMEOUT: Duration = Duration::from_secs(30);

pub fn try_lock_file(file: &std::fs::File) -> Result<bool> {
    #[cfg(target_os = "linux")] {
        use std::os::fd::AsRawFd;
        let mut lock: libc::flock = unsafe { std::mem::zeroed() };
        lock.l_type = libc::F_WRLCK as _; lock.l_whence = libc::SEEK_SET as _;
        if unsafe { libc::fcntl(file.as_raw_fd(), libc::F_OFD_SETLK, &lock) } == 0 { return Ok(true); }
        let error = std::io::Error::last_os_error();
        if matches!(error.raw_os_error(), Some(libc::EAGAIN | libc::EACCES)) { return Ok(false); }
        Err(error.into())
    }
    #[cfg(not(target_os = "linux"))] {
        match fs2::FileExt::try_lock_exclusive(file) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock || error.raw_os_error() == fs2::lock_contended_error().raw_os_error() => Ok(false),
            Err(error) => Err(error.into()),
        }
    }
}

pub struct DirectoryLock { _file: std::fs::File }
impl DirectoryLock {
    pub fn try_acquire(path: PathBuf) -> Result<Option<Self>> {
        let mut filename = path.into_os_string(); filename.push(".lock");
        let lock_path = PathBuf::from(filename);
        let file = OpenOptions::new().create(true).truncate(false).read(true).write(true).open(&lock_path)
            .with_context(|| format!("无法打开诊断锁文件：{}", lock_path.display()))?;
        if try_lock_file(&file).with_context(|| format!("无法加锁诊断文件：{}", lock_path.display()))? { Ok(Some(Self { _file: file })) } else { Ok(None) }
    }
    pub fn acquire(path: PathBuf) -> Result<Self> {
        Self::acquire_with_timeout(path, Duration::from_secs(5))
    }
    pub fn acquire_with_timeout(path: PathBuf, timeout: Duration) -> Result<Self> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(lock) = Self::try_acquire(path.clone())? { return Ok(lock); }
            if Instant::now() >= deadline { bail!("等待诊断文件锁超过允许时间：{}", path.display()); }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

pub fn export_slot(root: &Path) -> Result<DirectoryLock> {
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        for index in 0..2 {
            if let Some(guard) = DirectoryLock::try_acquire(root.join(format!("export-{index}.guard")))? { return Ok(guard); }
        }
        if Instant::now() >= deadline { bail!("报告生成队列等待超过 60 秒"); }
        std::thread::sleep(Duration::from_millis(20));
    }
}
pub fn atomic_json(path: &Path, value: &Value) -> Result<()> {
    let parent = path.parent().context("诊断状态保存位置缺少目录")?.canonicalize()
        .with_context(|| format!("无法解析诊断状态保存目录：{}", path.display()))?;
    let filename = path.file_name().context("诊断状态保存位置缺少文件名")?;
    let target = parent.join(filename);
    let bytes = serde_json::to_vec(value)?;
    let deadline = Instant::now() + Duration::from_millis(250);
    loop {
        let result = atomicwrites::AtomicFile::new(&target, atomicwrites::AllowOverwrite).write(|file| {
            file.write_all(&bytes)?;
            file.sync_all()
        });
        match result {
            Ok(()) => return Ok(()),
            Err(error) => {
                // A scanner or reader without FILE_SHARE_DELETE can briefly
                // prevent MoveFileExW replacing an otherwise writable file.
                // Never replace in place or hide a permanent permissions error.
                let transient = cfg!(windows) && matches!(&error,
                    atomicwrites::Error::Internal(cause) if matches!(cause.raw_os_error(), Some(5 | 32 | 33)));
                if transient && Instant::now() < deadline {
                    std::thread::sleep(Duration::from_millis(10));
                    continue;
                }
                return Err(anyhow::anyhow!("保存诊断状态失败（{}）：{error}", target.display()));
            }
        }
    }
}

#[derive(Clone, Default)]
pub struct Health {
    pub queued_bytes: usize,
    pub queued_events: usize,
    pub last_persisted_sequence: u64,
    pub failure: Option<String>,
    pub maintenance_failure: Option<String>,
    pub closed: bool,
}

enum Message {
    Event { bytes: Vec<u8>, sequence: u64, acknowledgment: Option<mpsc::Sender<Result<u64, String>>> },
    Flush(mpsc::Sender<Result<u64, String>>),
    Close(mpsc::Sender<Result<u64, String>>),
}

pub struct Writer {
    sender: mpsc::SyncSender<Message>,
    accepted: Mutex<u64>,
    emergency_lock: Mutex<()>,
    pub health: Arc<(Mutex<Health>, Condvar)>,
    pub directory: PathBuf,
    maintenance: Mutex<Option<(mpsc::Sender<()>, std::thread::JoinHandle<()>)>>,
}

impl Writer {
    pub fn start(directory: PathBuf, identity: Identity, max_bytes: u64) -> Result<Self> {
        fs::create_dir_all(&directory)?;
        let appender = BasicRollingFileAppender::new(directory.join("events.jsonl"), RollingConditionBasic::new().max_size(u64::MAX), 7)?;
        let (sender, receiver) = mpsc::sync_channel(MAX_QUEUE_EVENTS);
        let health = Arc::new((Mutex::new(Health::default()), Condvar::new()));
        let state = Arc::clone(&health);
        let target = directory.clone();
        let writer_identity = identity.clone();
        std::thread::Builder::new().name("panoon-log-writer".into()).spawn(move || {
            let started = Instant::now();
            let result = write_loop(appender, &receiver, &target, &writer_identity, &state, max_bytes);
            if let Err(error) = result {
                let message = super::redaction::text(&error.to_string());
                state.0.lock().expect("日志状态不可用").failure = Some(message.clone());
                state.1.notify_all();
                if let Err(failure) = save_writer_failure(&target, &writer_identity, &error, started.elapsed().as_millis() as u64,
                    state.0.lock().unwrap().last_persisted_sequence) {
                    eprintln!("PanoOn EMERGENCY_WRITE_FAILED: {}", super::redaction::text(&failure.to_string()));
                }
                eprintln!("PanoOn LOG_WRITE_FAILED: {message}");
                // 文件记录器失效后，当前进程终止业务执行。
                std::process::exit(74);
            }
        })?;
        let root = directory.ancestors().nth(4).context("日志目录结构无效")?.to_path_buf();
        let maintenance_health = Arc::clone(&health);
        let (stop, stopped) = mpsc::channel();
        let maintenance = std::thread::Builder::new().name("panoon-log-maintenance".into()).spawn(move || {
            while matches!(stopped.recv_timeout(Duration::from_secs(5)), Err(mpsc::RecvTimeoutError::Timeout)) {
                match super::retention::try_cleanup(&root) {
                    Ok(true) => maintenance_health.0.lock().unwrap().maintenance_failure = None,
                    Ok(false) => {},
                    Err(error) => {
                        let message = super::redaction::text(&error.to_string());
                        let mut health = maintenance_health.0.lock().unwrap();
                        if health.maintenance_failure.as_ref() != Some(&message) {
                            eprintln!("PanoOn LOG_MAINTENANCE_FAILED: {message}");
                        }
                        health.maintenance_failure = Some(message);
                    }
                }
            }
        })?;
        Ok(Self { sender, health, directory, accepted: Mutex::new(0), emergency_lock: Mutex::new(()),
            maintenance: Mutex::new(Some((stop, maintenance))) })
    }

    pub fn submit(&self, event: &mut Value, critical: bool) -> Result<u64> {
        let mut accepted = self.accepted.lock().expect("日志写入序号不可用");
        event["writerSequence"] = json!(*accepted + 1);
        let mut bytes = serde_json::to_vec(event)?;
        bytes.push(b'\n');
        if bytes.len() > MAX_EVENT_BYTES { bail!("LOG_EVENT_TOO_LARGE"); }
        let deadline = Instant::now() + Duration::from_secs(5);
        let (mutex, changed) = &*self.health;
        let mut state = mutex.lock().expect("日志状态不可用");
        if state.closed { bail!("运行日志已经关闭"); }
        while state.queued_bytes + bytes.len() > MAX_QUEUE_BYTES || state.queued_events >= MAX_QUEUE_EVENTS {
            if let Some(error) = &state.failure { bail!("LOG_WRITE_FAILED: {error}"); }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() { bail!("LOG_BACKPRESSURE_TIMEOUT"); }
            state = changed.wait_timeout(state, remaining).expect("日志队列不可用").0;
        }
        if let Some(error) = &state.failure { bail!("LOG_WRITE_FAILED: {error}"); }
        state.queued_bytes += bytes.len();
        state.queued_events += 1;
        drop(state);
        *accepted += 1;
        let sequence = *accepted;
        let (acknowledgment, received) = mpsc::channel();
        self.sender.send(Message::Event { bytes, sequence, acknowledgment: critical.then_some(acknowledgment) }).context("日志写入任务已经终止")?;
        drop(accepted);
        if critical { return received.recv_timeout(WRITE_CONFIRM_TIMEOUT)?.map_err(anyhow::Error::msg); }
        Ok(sequence)
    }

    pub fn flush(&self, close: bool) -> Result<u64> {
        if close {
            if let Some((stop, worker)) = self.maintenance.lock().unwrap().take() {
                let _ = stop.send(());
                worker.join().map_err(|_| anyhow::anyhow!("日志维护线程异常结束"))?;
            }
        }
        let accepted = self.accepted.lock().expect("日志写入序号不可用");
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut state = self.health.0.lock().expect("日志状态不可用");
        if state.closed { return Ok(state.last_persisted_sequence); }
        while state.queued_bytes + 128 > MAX_QUEUE_BYTES || state.queued_events >= MAX_QUEUE_EVENTS {
            if let Some(error) = &state.failure { bail!("LOG_WRITE_FAILED: {error}"); }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() { bail!("LOG_BACKPRESSURE_TIMEOUT"); }
            state = self.health.1.wait_timeout(state, remaining).expect("日志队列不可用").0;
        }
        state.queued_bytes += 128; state.queued_events += 1; drop(state);
        let (sender, receiver) = mpsc::channel();
        self.sender.send(if close { Message::Close(sender) } else { Message::Flush(sender) })?;
        drop(accepted);
        receiver.recv_timeout(WRITE_CONFIRM_TIMEOUT)?.map_err(anyhow::Error::msg)
    }

    pub fn emergency(&self, event: &Value) -> Result<()> {
        let _guard = self.emergency_lock.lock().expect("紧急日志写入状态不可用");
        let mut file = OpenOptions::new().create(true).append(true).open(self.directory.join("emergency.jsonl"))?;
        let mut bytes = serde_json::to_vec(event)?; bytes.push(b'\n');
        file.write_all(&bytes)?;
        file.sync_all()?;
        Ok(())
    }
}

fn save_writer_failure(directory: &Path, identity: &Identity, error: &anyhow::Error, elapsed: u64, persisted: u64) -> Result<()> {
    let mut event = super::redaction::value(&json!({"schemaVersion": 1, "eventId": uuid::Uuid::new_v4().to_string(),
        "timestamp": chrono::Utc::now().to_rfc3339(), "monotonicMs": elapsed, "sequence": 1, "level": "fatal",
        "component": identity.component, "event": "process.logging_failed", "message": "运行日志写入失败",
        "hostId": identity.host_id, "runId": identity.run_id, "processInstanceId": identity.process_instance_id,
        "producerId": uuid::Uuid::new_v4().to_string(), "pid": identity.pid, "parentProcessInstanceId": identity.parent_process_instance_id,
        "context": {}, "data": {"lastPersistedSequence": persisted}, "error": super::event::normalize_error(error, "LOG_WRITE_FAILED", "writer"),
        "contentLimits": {"truncated": false, "fields": []}}));
    let mut fields = Vec::new(); super::redaction::limit(&mut event["error"], "error", &mut fields, 0);
    event["contentLimits"] = json!({"truncated": !fields.is_empty(), "fields": fields});
    if serde_json::to_vec(&event)?.len() > MAX_EVENT_BYTES - 1024 {
        event["contentLimits"]["truncated"] = json!(true);
        event["contentLimits"]["fields"].as_array_mut().unwrap().push(json!("error.causes:sizeLimit"));
    }
    while serde_json::to_vec(&event)?.len() > MAX_EVENT_BYTES - 1024 && !event["error"]["causes"].as_array().unwrap().is_empty() {
        event["error"]["causes"].as_array_mut().unwrap().pop();
    }
    let mut bytes = serde_json::to_vec(&event)?; bytes.push(b'\n');
    let mut file = OpenOptions::new().create(true).append(true).open(directory.join("fatal.jsonl"))?;
    file.write_all(&bytes)?; file.sync_all()?;
    Ok(())
}

fn synchronize(directory: &Path, appender: &mut BasicRollingFileAppender, identity: &Identity, sequence: u64, closed: bool) -> Result<()> {
    appender.flush()?;
    for entry in fs::read_dir(directory)? {
        let path = entry?.path();
        if path.file_name().is_some_and(|name| name.to_string_lossy().starts_with("events.jsonl")) {
            OpenOptions::new().write(true).open(path)?.sync_all()?;
        }
    }
    atomic_json(&directory.join("process.json"), &json!({"identity": identity, "state": if closed {"closed"} else {"running"},
        "lastPersistedSequence": sequence, "updatedAt": chrono::Utc::now().to_rfc3339(), "unconfirmedRange": null}))
}

fn write_loop(mut appender: BasicRollingFileAppender, receiver: &mpsc::Receiver<Message>, directory: &Path,
    identity: &Identity, state: &Arc<(Mutex<Health>, Condvar)>, max_bytes: u64) -> Result<()> {
    let mut sequence = 0;
    let mut current_bytes = fs::metadata(directory.join("events.jsonl"))?.len();
    let mut synchronized = Instant::now();
    let mut snapshot_guard = None;
    let mut batch_started = Instant::now();
    let mut batch_bytes = 0usize;
    let root = directory.ancestors().nth(4).context("日志目录结构无效")?;
    let mut reserved_bytes = 0u64;
    let mut next_capacity_check = Instant::now();
    loop {
        let message = match receiver.recv_timeout(Duration::from_millis(250)) {
            Ok(message) => Some(message),
            Err(mpsc::RecvTimeoutError::Timeout) => None,
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        };
        if snapshot_guard.is_none() {
            snapshot_guard = Some(DirectoryLock::acquire_with_timeout(directory.join("snapshot.guard"), WRITE_LOCK_TIMEOUT)?);
            batch_started = Instant::now(); batch_bytes = 0;
        }
        match message {
            Some(Message::Event { bytes, sequence: next, acknowledgment }) => {
                batch_bytes += bytes.len();
                if current_bytes > 0 && current_bytes + bytes.len() as u64 > max_bytes {
                    appender.flush()?;
                    OpenOptions::new().write(true).open(directory.join("events.jsonl"))?.sync_all()?;
                    let oldest = directory.join("events.jsonl.7");
                    if oldest.exists() { super::retention::record_rotation(directory, &oldest)?; fs::remove_file(oldest)?; }
                    appender.rollover()?;
                    current_bytes = 0;
                }
                if reserved_bytes < bytes.len() as u64 && Instant::now() >= next_capacity_check {
                    appender.flush()?;
                    snapshot_guard.take();
                    reserved_bytes = super::capacity::reserve_events(root, directory, bytes.len() as u64)?;
                    snapshot_guard = Some(DirectoryLock::acquire_with_timeout(directory.join("snapshot.guard"), WRITE_LOCK_TIMEOUT)?);
                    batch_started = Instant::now(); batch_bytes = bytes.len();
                    if reserved_bytes == 0 { next_capacity_check = Instant::now() + Duration::from_secs(1); }
                }
                if reserved_bytes >= bytes.len() as u64 {
                    appender.write_all(&bytes)?;
                    current_bytes += bytes.len() as u64;
                    reserved_bytes -= bytes.len() as u64;
                }
                sequence = sequence.max(next);
                let mut health = state.0.lock().expect("日志状态不可用");
                health.queued_bytes -= bytes.len();
                health.queued_events -= 1;
                drop(health);
                state.1.notify_all();
                if let Some(acknowledgment) = acknowledgment {
                    synchronize(directory, &mut appender, identity, sequence, false)?;
                    state.0.lock().unwrap().last_persisted_sequence = sequence;
                    acknowledgment.send(Ok(sequence)).ok();
                    synchronized = Instant::now();
                }
            }
            Some(Message::Close(acknowledgment)) => {
                let mut health = state.0.lock().unwrap(); health.queued_bytes -= 128; health.queued_events -= 1; drop(health); state.1.notify_all();
                synchronize(directory, &mut appender, identity, sequence, true)?;
                { let mut health = state.0.lock().unwrap(); health.last_persisted_sequence = sequence; health.closed = true; }
                acknowledgment.send(Ok(sequence)).ok();
                return Ok(());
            }
            Some(Message::Flush(acknowledgment)) => {
                let mut health = state.0.lock().unwrap(); health.queued_bytes -= 128; health.queued_events -= 1; drop(health); state.1.notify_all();
                synchronize(directory, &mut appender, identity, sequence, false)?;
                state.0.lock().unwrap().last_persisted_sequence = sequence;
                acknowledgment.send(Ok(sequence)).ok();
                synchronized = Instant::now();
            }
            None => {}
        }
        if synchronized.elapsed() >= Duration::from_secs(1) {
            synchronize(directory, &mut appender, identity, sequence, false)?;
            state.0.lock().unwrap().last_persisted_sequence = sequence;
            synchronized = Instant::now();
        }
        if batch_bytes >= 256 * 1024 || batch_started.elapsed() >= Duration::from_millis(250) { snapshot_guard.take(); }
    }
    synchronize(directory, &mut appender, identity, sequence, true)
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::os::windows::fs::OpenOptionsExt;

    fn atomic_test_file(name: &str) -> PathBuf {
        let directory = Path::new(env!("CARGO_MANIFEST_DIR")).join("../.integration/runtime-logging")
            .join(format!("{name}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("process.json");
        atomic_json(&path, &json!({"revision": 1})).unwrap();
        path
    }

    #[test]
    fn atomic_json_retries_temporary_windows_replace_contention() {
        let path = atomic_test_file("replace-contention");
        // Permit reads and writes but deliberately withhold FILE_SHARE_DELETE,
        // reproducing the Windows replacement failure seen during native QA.
        let reader = OpenOptions::new().read(true).share_mode(1 | 2).open(&path).unwrap();
        let blocked = atomicwrites::AtomicFile::new(&path, atomicwrites::AllowOverwrite)
            .write(|file| file.write_all(b"{}"));
        assert!(matches!(blocked, Err(atomicwrites::Error::Internal(error))
            if matches!(error.raw_os_error(), Some(5 | 32 | 33))));
        let release = std::thread::spawn(move || { std::thread::sleep(Duration::from_millis(100)); drop(reader); });
        let value = json!({"revision": 2, "state": "ready"});
        atomic_json(&path, &value).unwrap();
        release.join().unwrap();
        assert_eq!(serde_json::from_slice::<Value>(&fs::read(path).unwrap()).unwrap(), value);
    }

    #[test]
    fn atomic_json_reports_persistent_windows_replace_denial_without_truncating_state() {
        let path = atomic_test_file("replace-persistent-denial");
        let reader = OpenOptions::new().read(true).share_mode(1 | 2).open(&path).unwrap();
        let started = Instant::now();
        let error = atomic_json(&path, &json!({"revision": 2})).unwrap_err();
        assert!(started.elapsed() < Duration::from_secs(2), "Retries must remain bounded");
        assert!(error.to_string().contains("process.json"));
        assert_eq!(serde_json::from_slice::<Value>(&fs::read(&path).unwrap()).unwrap(), json!({"revision": 1}));
        drop(reader);
        atomic_json(&path, &json!({"revision": 3})).unwrap();
    }

    #[test]
    fn atomic_json_supports_long_windows_paths() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../.integration/runtime-logging")
            .join(format!("long-path-{}", uuid::Uuid::new_v4()));
        let mut directory = root;
        for _ in 0..5 {
            directory = directory.join("diagnostic-state-directory-with-long-name");
        }
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("process.json");
        assert!(path.as_os_str().len() > 260);
        for revision in [1, 2] {
            let value = json!({ "revision": revision, "state": "ready" });
            atomic_json(&path, &value).unwrap();
            let stored: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
            assert_eq!(stored, value);
        }
    }
}
