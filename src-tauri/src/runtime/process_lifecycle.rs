use std::collections::BTreeMap;
use std::io::{BufRead, Read};
#[cfg(all(test, windows))]
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{atomic::{AtomicBool, AtomicUsize, Ordering}, Arc, Mutex, OnceLock};

use serde::Serialize;
use tokio::sync::OwnedMutexGuard;

static MAINTENANCE: AtomicBool = AtomicBool::new(false);
static STOPPING: AtomicUsize = AtomicUsize::new(0);
static START_LOCK: OnceLock<Arc<tokio::sync::Mutex<()>>> = OnceLock::new();
static CONTROLLER_START_LOCK: OnceLock<Arc<tokio::sync::Mutex<()>>> = OnceLock::new();
static PROCESSES: OnceLock<Mutex<BTreeMap<u32, platform::ProcessGroup>>> = OnceLock::new();
static STDERR_READERS: Mutex<Vec<std::thread::JoinHandle<()>>> = Mutex::new(Vec::new());
static LOG_PROCESSES: Mutex<BTreeMap<u32, String>> = Mutex::new(BTreeMap::new());

pub(crate) fn register_logging_process(pid: u32, command: &std::process::Command) -> Result<(), String> {
    let id = command.get_envs().find(|(name, _)| *name == "PANOON_LOG_PROCESS_ID").and_then(|(_, value)| value)
        .and_then(|value| value.to_str()).ok_or("子进程缺少日志实例标识")?.to_owned();
    uuid::Uuid::parse_str(&id).map_err(|error| error.to_string())?;
    LOG_PROCESSES.lock().map_err(|_| "子进程日志身份记录不可用")?.insert(pid, id);
    Ok(())
}

pub(crate) fn confirm_requested_stop(pid: u32, outcome: &str) -> Result<(), String> {
    let id = LOG_PROCESSES.lock().map_err(|_| "子进程日志身份记录不可用")?.remove(&pid);
    if let Some(id) = id {
        crate::observability::global().and_then(|logger| logger.mark_child_stopped(&id, pid, outcome)).map_err(|error| error.to_string())?;
    }
    Ok(())
}

pub(crate) fn wait_for_output() -> Result<(), String> {
    let readers = std::mem::take(&mut *STDERR_READERS.lock().map_err(|_| "stderr 读取状态不可用")?);
    let deadline = std::time::Instant::now() + crate::observability::writer::WRITE_CONFIRM_TIMEOUT;
    for reader in readers {
        while !reader.is_finished() {
            if std::time::Instant::now() >= deadline { return Err("受管进程的 stderr 尚未读取完成".into()); }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        reader.join().map_err(|_| "stderr 读取任务异常结束")?;
    }
    Ok(())
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProcessIdentity {
    pub pid: u32,
    pub parent_pid: u32,
    pub created_at: u64,
    pub executable: PathBuf,
    pub role: String,
}

fn processes() -> &'static Mutex<BTreeMap<u32, platform::ProcessGroup>> {
    PROCESSES.get_or_init(|| Mutex::new(BTreeMap::new()))
}

pub(crate) fn runtime_directory() -> Result<PathBuf, String> {
    if let Some(path) = std::env::var_os("PANOON_RUNTIME_STATE_DIR") {
        return Ok(PathBuf::from(path));
    }
    let base = directories::BaseDirs::new().ok_or("无法确定 Runtime 状态目录")?;
    Ok(base.data_local_dir().join("PanoOn").join("runtime"))
}

pub(crate) fn record_event(event: &str, details: serde_json::Value) -> Result<(), String> {
    crate::observability::global().and_then(|logger| logger.record("info", &format!("process.{}", event.replace('-', "_")),
        "进程状态改变", serde_json::json!({"summary": details}), serde_json::json!({}), None))
        .map(|_| ()).map_err(|error| error.to_string())
}

pub(crate) fn installation_maintenance() -> bool {
    std::env::current_exe().ok().and_then(|path| path.parent().map(Path::to_path_buf))
        .is_some_and(|path| installation_marker(&path).is_ok_and(|marker| marker.exists()))
}

pub(crate) fn installation_marker(directory: &Path) -> Result<PathBuf, String> {
    if !directory.is_absolute() || directory.parent().is_none() {
        return Err("安装目录必须是完整的应用目录路径".to_string());
    }
    Ok(directory.join(".panoon-maintenance"))
}

pub(crate) fn maintenance_active() -> bool {
    MAINTENANCE.load(Ordering::SeqCst) || installation_maintenance()
}

pub(crate) struct StopGuard;
impl StopGuard {
    pub(crate) fn new() -> Self { STOPPING.fetch_add(1, Ordering::SeqCst); Self }
}
impl Drop for StopGuard { fn drop(&mut self) { STOPPING.fetch_sub(1, Ordering::SeqCst); } }

pub(crate) fn stopping_active() -> bool { STOPPING.load(Ordering::SeqCst) != 0 }

pub(crate) fn enter_maintenance() -> Result<(), String> {
    record_event("maintenance", serde_json::json!({"state": "entered"}))?;
    MAINTENANCE.store(true, Ordering::SeqCst);
    Ok(())
}

pub(crate) fn leave_maintenance() -> Result<(), String> {
    if installation_maintenance() { return Err("安装程序仍在维护应用目录".to_string()); }
    if stopping_active() { return Err("后台进程尚未完成停止".to_string()); }
    if !processes().lock().map_err(|_| "Runtime 进程记录不可用")?.is_empty() {
        return Err("仍有受管进程未确认退出，无法结束维护状态".to_string());
    }
    record_event("maintenance", serde_json::json!({"state": "finished"}))?;
    MAINTENANCE.store(false, Ordering::SeqCst);
    Ok(())
}

pub(crate) struct LifecycleGuard {
    _local: OwnedMutexGuard<()>,
    _cross_process: platform::CrossProcessGuard,
}

pub(crate) async fn lifecycle_guard() -> Result<LifecycleGuard, String> {
    named_guard(&START_LOCK, "").await
}

/// Serialize competing controller starts through readiness while allowing
/// metadata helpers to use the ordinary lifecycle lock during queue recovery.
pub(crate) async fn controller_start_guard() -> Result<LifecycleGuard, String> {
    named_guard(&CONTROLLER_START_LOCK, ".controller").await
}

async fn named_guard(lock: &OnceLock<Arc<tokio::sync::Mutex<()>>>, suffix: &'static str) -> Result<LifecycleGuard, String> {
    let local = lock.get_or_init(|| Arc::new(tokio::sync::Mutex::new(()))).clone().lock_owned().await;
    let cross_process = platform::cross_process_guard(suffix).await?;
    Ok(LifecycleGuard { _local: local, _cross_process: cross_process })
}

pub(crate) async fn start_guard() -> Result<LifecycleGuard, String> {
    let guard = lifecycle_guard().await?;
    if maintenance_active() || stopping_active() { return Err("应用正在停止或进行安装维护，无法启动后台进程".to_string()); }
    Ok(guard)
}

pub(crate) fn configure_command(command: &mut std::process::Command) {
    command.envs(crate::observability::global().expect("运行日志不可用").child_environment());
    platform::configure_command(command);
}

pub(crate) fn configure_tokio_command(command: &mut tokio::process::Command) {
    configure_command(command.as_std_mut());
    command.kill_on_drop(true);
}

pub(crate) fn attach_process(pid: u32, role: &str) -> Result<(), String> {
    if maintenance_active() || stopping_active() { return Err("应用正在停止或进行安装维护".to_string()); }
    let process = platform::ProcessGroup::attach(pid, role)?;
    record_event("started", serde_json::to_value(process.identity()).map_err(|error| error.to_string())?)?;
    processes().lock().map_err(|_| "Runtime 进程记录不可用")?.insert(pid, process);
    if let Err(error) = platform::watch_process(pid) {
        terminate_process(pid).map_err(|cleanup| format!("{error}；{cleanup}"))?;
        return Err(error);
    }
    Ok(())
}

pub(crate) fn terminate_process(pid: u32) -> Result<(), String> {
    let mut registered = processes().lock().map_err(|_| "Runtime 进程记录不可用")?;
    let Some(process) = registered.get(&pid) else { return Ok(()); };
    process.terminate()?;
    record_event("stopped", serde_json::to_value(process.identity()).map_err(|error| error.to_string())?)?;
    registered.remove(&pid);
    Ok(())
}

pub(crate) fn stop_all_processes() -> Result<(), String> {
    let pids: Vec<_> = processes().lock().map_err(|_| "Runtime 进程记录不可用")?.keys().copied().collect();
    let mut errors = Vec::new();
    for pid in pids {
        if let Err(error) = terminate_process(pid).and_then(|_| confirm_requested_stop(pid, "shutdown")) { errors.push(error); }
    }
    if errors.is_empty() { Ok(()) } else { Err(errors.join("；")) }
}

pub(crate) fn spawn(command: &mut std::process::Command, role: &str) -> Result<std::process::Child, String> {
    configure_command(command);
    command.stderr(std::process::Stdio::piped());
    let mut child = command.spawn().map_err(|error| format!("无法启动 {role}：{error}"))?;
    register_logging_process(child.id(), command)?;
    if let Err(error) = attach_process(child.id(), role) {
        let cleanup = child.kill().and_then(|_| child.wait());
        return Err(match cleanup { Ok(_) => error, Err(cleanup) => format!("{error}；终止进程失败：{cleanup}") });
    }
    let stderr = child.stderr.take().ok_or("受管进程缺少 stderr 读取端")?;
    let child_pid = child.id(); let role = role.to_owned();
    let context = crate::observability::context::current();
    let reader = std::thread::Builder::new().name(format!("panoon-{role}-stderr")).spawn(move || {
        let logger = crate::observability::global().expect("运行日志不可用");
        let mut reader = std::io::BufReader::new(stderr);
        let mut buffer = Vec::new(); let mut line = Vec::new(); let mut bytes = 0usize; let mut truncated = false;
        loop {
            buffer.clear();
            let read = (&mut reader).take(16385).read_until(b'\n', &mut buffer).expect("无法读取受管进程 stderr");
            bytes += read;
            if !truncated && line.len() + read <= 16384 { line.extend_from_slice(&buffer); }
            else { truncated = true; line.clear(); }
            if read == 0 || buffer.last() == Some(&b'\n') {
                if bytes > 0 {
                    let text = if truncated { "<STDERR_LINE_LIMIT>".into() } else { String::from_utf8_lossy(&line).into_owned() };
                    logger.record("warn", "process.stderr", "受管进程 stderr", serde_json::json!({"action": role, "childPid": child_pid,
                        "bytesRead": bytes, "summary": {"text": text, "truncated": truncated, "originalBytes": bytes,
                            "retainedBytes": if truncated {0} else {line.len()}}}), context.clone(), None).expect("无法保存受管进程 stderr");
                }
                if read == 0 { break; }
                line.clear(); bytes = 0; truncated = false;
            }
        }
    }).map_err(|error| error.to_string())?;
    let mut readers = STDERR_READERS.lock().map_err(|_| "stderr 读取状态不可用")?;
    readers.retain(|reader| !reader.is_finished()); readers.push(reader);
    Ok(child)
}

#[cfg(windows)]
mod platform {
    use super::ProcessIdentity;
    use std::mem::size_of;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::os::windows::process::CommandExt;
    use std::path::PathBuf;
    use windows::core::{PCWSTR, PWSTR};
    use windows::Win32::Foundation::{FILETIME, HANDLE, WAIT_OBJECT_0, WAIT_ABANDONED, ERROR_MORE_DATA, ERROR_INVALID_PARAMETER};
    use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Thread32First, Thread32Next, THREADENTRY32, TH32CS_SNAPTHREAD};
    use windows::Win32::System::JobObjects::{AssignProcessToJobObject, CreateJobObjectW, SetInformationJobObject, TerminateJobObject, QueryInformationJobObject, IsProcessInJob, JobObjectBasicProcessIdList, JOBOBJECT_BASIC_PROCESS_ID_LIST, JobObjectBasicAccountingInformation, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JobObjectExtendedLimitInformation, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE};
    use windows::Win32::System::Threading::{CreateMutexW, ReleaseMutex, GetProcessTimes, OpenProcess, OpenThread, QueryFullProcessImageNameW, ResumeThread, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_QUOTA, PROCESS_TERMINATE, PROCESS_SYNCHRONIZE, PROCESS_NAME_WIN32, THREAD_SUSPEND_RESUME, CREATE_NO_WINDOW, CREATE_SUSPENDED, INFINITE};

    pub(crate) struct CrossProcessGuard { release: Option<std::sync::mpsc::Sender<()>> }
    impl Drop for CrossProcessGuard { fn drop(&mut self) { self.release.take(); } }

    pub(super) async fn cross_process_guard(suffix: &'static str) -> Result<CrossProcessGuard, String> {
        use std::hash::{Hash, Hasher};
        let path = std::env::current_exe().map_err(|error| error.to_string())?;
        let directory = path.parent().ok_or("无法确定应用目录")?.to_string_lossy().to_lowercase();
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        directory.hash(&mut hasher);
        let name: Vec<u16> = format!("Local\\PanoOn.Runtime.{:016x}{suffix}\0", hasher.finish()).encode_utf16().collect();
        let (ready_tx, ready_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
        std::thread::spawn(move || {
            let result = unsafe {
                CreateMutexW(None, false, PCWSTR(name.as_ptr())).map(owned).map_err(|error| error.to_string())
                    .and_then(|mutex| match WaitForSingleObject(handle(&mutex), 30_000) {
                        WAIT_OBJECT_0 | WAIT_ABANDONED => Ok(mutex),
                        _ => Err("等待其他应用实例完成 Runtime 操作超时".to_string()),
                    })
            };
            match result {
                Ok(mutex) => {
                    let _ = ready_tx.send(Ok(()));
                    let _ = release_rx.recv();
                    if let Err(error) = unsafe { ReleaseMutex(handle(&mutex)) } { eprintln!("释放 Runtime Mutex 失败：{error}"); }
                }
                Err(error) => { let _ = ready_tx.send(Err(error)); }
            }
        });
        ready_rx.await.map_err(|error| error.to_string())??;
        Ok(CrossProcessGuard { release: Some(release_tx) })
    }

    pub(super) fn watch_process(pid: u32) -> Result<(), String> {
        let process = owned(unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid) }.map_err(|error| error.to_string())?);
        std::thread::spawn(move || {
            if unsafe { WaitForSingleObject(handle(&process), INFINITE) } == WAIT_OBJECT_0 {
                if let Err(error) = super::terminate_process(pid) { eprintln!("清理已退出进程 {pid} 的进程组失败：{error}"); }
            } else { eprintln!("监听进程 {pid} 退出失败"); }
        });
        Ok(())
    }

    pub(crate) fn owned(handle: HANDLE) -> OwnedHandle { unsafe { OwnedHandle::from_raw_handle(handle.0) } }
    pub(crate) fn handle(owned: &OwnedHandle) -> HANDLE { HANDLE(owned.as_raw_handle()) }

    pub(super) fn configure_command(command: &mut std::process::Command) {
        command.creation_flags(CREATE_NO_WINDOW.0 | CREATE_SUSPENDED.0);
    }

    pub(crate) fn identity(process: &OwnedHandle, pid: u32, role: &str) -> Result<ProcessIdentity, String> {
        let mut path = vec![0u16; 32_768];
        let mut length = path.len() as u32;
        let mut created = FILETIME::default();
        let mut exited = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        unsafe {
            QueryFullProcessImageNameW(handle(process), PROCESS_NAME_WIN32, PWSTR(path.as_mut_ptr()), &mut length)
                .map_err(|error| format!("读取进程 {pid} 路径失败：{error}"))?;
            GetProcessTimes(handle(process), &mut created, &mut exited, &mut kernel, &mut user)
                .map_err(|error| format!("读取进程 {pid} 创建时间失败：{error}"))?;
        }
        Ok(ProcessIdentity { pid, parent_pid: std::process::id(),
            created_at: (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime),
            executable: PathBuf::from(String::from_utf16(&path[..length as usize]).map_err(|error| error.to_string())?), role: role.to_string() })
    }

    pub(crate) struct ProcessGroup { job: OwnedHandle, process: OwnedHandle, identity: ProcessIdentity }

    impl ProcessGroup {
        pub(super) fn identity(&self) -> &ProcessIdentity { &self.identity }

        pub(super) fn attach(pid: u32, role: &str) -> Result<Self, String> {
            unsafe {
                let process = owned(OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, false, pid)
                    .map_err(|error| format!("打开进程 {pid} 失败：{error}"))?);
                let job = owned(CreateJobObjectW(None, PCWSTR::null()).map_err(|error| format!("创建 Job Object 失败：{error}"))?);
                let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
                limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                SetInformationJobObject(handle(&job), JobObjectExtendedLimitInformation, &limits as *const _ as _, size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32)
                    .map_err(|error| format!("设置 Job Object 失败：{error}"))?;
                AssignProcessToJobObject(handle(&job), handle(&process)).map_err(|error| format!("绑定进程 {pid} 失败：{error}"))?;
                let result = Self { identity: identity(&process, pid, role)?, job, process };
                let snapshot = owned(CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0).map_err(|error| error.to_string())?);
                let mut thread = THREADENTRY32 { dwSize: size_of::<THREADENTRY32>() as u32, ..Default::default() };
                Thread32First(handle(&snapshot), &mut thread).map_err(|error| error.to_string())?;
                loop {
                    if thread.th32OwnerProcessID == pid {
                        let thread_handle = owned(OpenThread(THREAD_SUSPEND_RESUME, false, thread.th32ThreadID).map_err(|error| error.to_string())?);
                        if ResumeThread(handle(&thread_handle)) == u32::MAX { return Err(format!("恢复进程 {pid} 执行失败")); }
                        return Ok(result);
                    }
                    if Thread32Next(handle(&snapshot), &mut thread).is_err() { break; }
                }
                Err(format!("未找到进程 {pid} 的启动线程"))
            }
        }

        fn member_handles(&self) -> Result<Vec<OwnedHandle>, String> {
            let mut capacity = 64usize;
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
            loop {
                let bytes = size_of::<JOBOBJECT_BASIC_PROCESS_ID_LIST>().checked_add(capacity.checked_mul(size_of::<usize>()).ok_or("进程组列表容量溢出")?).ok_or("进程组列表容量溢出")?;
                let length = u32::try_from(bytes).map_err(|_| "进程组列表容量超过 Windows API 限制")?;
                let mut storage = vec![0usize; bytes.div_ceil(size_of::<usize>())];
                let list = storage.as_mut_ptr().cast::<JOBOBJECT_BASIC_PROCESS_ID_LIST>();
                let result = unsafe { QueryInformationJobObject(Some(handle(&self.job)), JobObjectBasicProcessIdList, list.cast(), length, None) };
                if let Err(error) = result {
                    if error.code() != windows::core::HRESULT::from_win32(ERROR_MORE_DATA.0) { return Err(format!("读取进程组成员失败：{error}")); }
                    if std::time::Instant::now() >= deadline { return Err("读取进程组成员超时".into()); }
                    capacity = capacity.checked_mul(2).ok_or("进程组列表容量溢出")?.max(unsafe { (*list).NumberOfAssignedProcesses as usize });
                    continue;
                }
                let count = unsafe { (*list).NumberOfProcessIdsInList as usize };
                if count > capacity { return Err("Windows 返回的进程组列表超过分配容量".into()); }
                let ids = unsafe { std::slice::from_raw_parts((*list).ProcessIdList.as_ptr(), count) };
                let mut members = Vec::new();
                for id in ids {
                    let pid = u32::try_from(*id).map_err(|_| "进程组成员 PID 无效")?;
                    let process = match unsafe { OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, false, pid) } {
                        Ok(process) => owned(process),
                        Err(error) if error.code() == windows::core::HRESULT::from_win32(ERROR_INVALID_PARAMETER.0) => continue,
                        Err(error) => return Err(format!("打开进程组成员 {pid} 失败：{error}")),
                    };
                    let mut belongs = windows::core::BOOL::default();
                    unsafe { IsProcessInJob(handle(&process), Some(handle(&self.job)), &mut belongs) }.map_err(|error| format!("核实进程组成员 {pid} 失败：{error}"))?;
                    if belongs.as_bool() { members.push(process); }
                }
                return Ok(members);
            }
        }

        pub(super) fn terminate(&self) -> Result<(), String> {
            let members = self.member_handles()?;
            unsafe {
                TerminateJobObject(handle(&self.job), 1).map_err(|error| format!("终止进程组 {} 失败：{error}", self.identity.pid))?;
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
                for process in members.iter().chain(std::iter::once(&self.process)) {
                    let remaining = deadline.saturating_duration_since(std::time::Instant::now()).as_millis().min(10_000) as u32;
                    if WaitForSingleObject(handle(process), remaining) != WAIT_OBJECT_0 { return Err(format!("等待进程组 {} 的成员退出超时", self.identity.pid)); }
                }
                loop {
                    let mut accounting = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
                    QueryInformationJobObject(Some(handle(&self.job)), JobObjectBasicAccountingInformation, &mut accounting as *mut _ as _, size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32, None)
                        .map_err(|error| format!("检查进程组退出失败：{error}"))?;
                    if accounting.ActiveProcesses == 0 { break; }
                    if std::time::Instant::now() >= deadline { return Err(format!("进程组 {} 尚有 {} 个子进程未退出", self.identity.pid, accounting.ActiveProcesses)); }
                    std::thread::sleep(std::time::Duration::from_millis(25));
                }
            }
            Ok(())
        }
    }
}

#[cfg(unix)]
mod platform {
    use super::ProcessIdentity;
    use std::os::unix::process::CommandExt;
    pub(crate) struct CrossProcessGuard { _file: std::fs::File }
    pub(super) async fn cross_process_guard(suffix: &'static str) -> Result<CrossProcessGuard, String> {
        use std::os::fd::AsRawFd;
        use std::os::unix::fs::OpenOptionsExt;
        let directory = super::runtime_directory()?;
        std::fs::create_dir_all(&directory).map_err(|error| error.to_string())?;
        tokio::task::spawn_blocking(move || {
            let file = std::fs::OpenOptions::new().create(true).read(true).write(true).mode(0o600)
                .open(directory.join(format!("runtime{suffix}.lock"))).map_err(|error| error.to_string())?;
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
            loop {
                if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 { return Ok(CrossProcessGuard { _file: file }); }
                let error = std::io::Error::last_os_error();
                if error.raw_os_error() != Some(libc::EWOULDBLOCK) || std::time::Instant::now() >= deadline { return Err(format!("等待 Runtime 操作锁失败：{error}")); }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
        }).await.map_err(|error| error.to_string())?
    }
    pub(super) fn watch_process(_pid: u32) -> Result<(), String> { Ok(()) }
    pub(super) fn configure_command(command: &mut std::process::Command) { command.process_group(0); }
    pub(crate) struct ProcessGroup { identity: ProcessIdentity }
    impl ProcessGroup {
        pub(super) fn identity(&self) -> &ProcessIdentity { &self.identity }
        pub(super) fn attach(pid: u32, role: &str) -> Result<Self, String> {
            #[cfg(target_os = "linux")]
            let executable = std::fs::read_link(format!("/proc/{pid}/exe")).map_err(|error| error.to_string())?;
            #[cfg(not(target_os = "linux"))]
            let executable = {
                let output = std::process::Command::new("ps").args(["-p", &pid.to_string(), "-o", "comm="]).output().map_err(|error| error.to_string())?;
                if !output.status.success() { return Err(format!("读取进程 {pid} 路径失败")); }
                std::path::PathBuf::from(String::from_utf8(output.stdout).map_err(|error| error.to_string())?.trim())
            };
            Ok(Self { identity: ProcessIdentity { pid, parent_pid: std::process::id(), created_at: chrono::Utc::now().timestamp_millis() as u64,
                executable, role: role.to_string() } })
        }
        pub(super) fn terminate(&self) -> Result<(), String> {
            let result = unsafe { libc::kill(-(self.identity.pid as i32), libc::SIGKILL) };
            if result != 0 && std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH) { return Err(std::io::Error::last_os_error().to_string()); }
            Ok(())
        }
    }
}

#[cfg(test)]
mod startup_tests {
    use super::*;
    use std::time::Duration;
    use tokio::time::timeout;

    #[tokio::test]
    async fn controller_restore_allows_metadata_start_and_serializes_controller_starts() {
        let restoring = controller_start_guard().await.unwrap();
        let metadata = timeout(Duration::from_secs(3), start_guard()).await.unwrap().unwrap();
        drop(metadata);
        let next_controller = controller_start_guard();
        tokio::pin!(next_controller);
        assert!(timeout(Duration::from_millis(100), &mut next_controller).await.is_err());
        drop(restoring);
        timeout(Duration::from_secs(3), next_controller).await.unwrap().unwrap();
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::time::{Duration, Instant};
    use windows::Win32::Foundation::{HANDLE, WAIT_OBJECT_0};
    use windows::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};

    fn spawn_process_tree() -> (std::process::Child, OwnedHandle) {
        let directory = Path::new(env!("CARGO_MANIFEST_DIR")).join("../.integration/runtime-process-tests").join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&directory).unwrap();
        let identity_path = directory.join("identity.json");
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/tests/runtime-process-fixture.mjs");
        let mut command = std::process::Command::new("node");
        command.arg(fixture).arg(&identity_path).stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::inherit());
        let child = spawn(&mut command, "process-tree-verification").unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        while !identity_path.exists() {
            assert!(Instant::now() < deadline, "Node 子进程没有返回身份信息");
            std::thread::sleep(Duration::from_millis(20));
        }
        let identity: serde_json::Value = serde_json::from_slice(&fs::read(identity_path).unwrap()).unwrap();
        let descendant = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, identity["childPid"].as_u64().unwrap() as u32) }.unwrap();
        (child, unsafe { OwnedHandle::from_raw_handle(descendant.0) })
    }

    #[test]
    fn explicit_stop_waits_for_the_complete_process_tree() {
        let (mut child, descendant) = spawn_process_tree();
        let pid = child.id();
        terminate_process(pid).unwrap();
        child.wait().unwrap();
        assert_eq!(unsafe { WaitForSingleObject(HANDLE(descendant.as_raw_handle()), 0) }, WAIT_OBJECT_0);
        assert!(!processes().lock().unwrap().contains_key(&pid));
    }

    #[test]
    fn exited_parent_causes_descendant_cleanup() {
        let (mut child, descendant) = spawn_process_tree();
        let pid = child.id();
        child.kill().unwrap();
        child.wait().unwrap();
        assert_eq!(unsafe { WaitForSingleObject(HANDLE(descendant.as_raw_handle()), 10_000) }, WAIT_OBJECT_0);
        let deadline = Instant::now() + Duration::from_secs(5);
        while processes().lock().unwrap().contains_key(&pid) {
            assert!(Instant::now() < deadline, "已退出进程的句柄记录没有清理");
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}
