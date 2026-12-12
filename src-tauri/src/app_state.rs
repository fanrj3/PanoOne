use std::collections::HashMap;
use std::net::UdpSocket;
use std::process::Child;
use std::sync::{atomic::AtomicBool, Arc, Mutex};

use serde::Serialize;
use serde_json::Value;

use crate::core::SharedSnapshot;

pub(crate) struct AppState {
    pub(crate) jobs: Mutex<HashMap<String, JobHandle>>,
    pub(crate) node_runtime: Mutex<NodeRuntimeState>,
    /// A desktop using a controller owned by the MCP service host keeps it
    /// alive after the last MCP client exits. Dropping AppState releases it.
    pub(crate) local_controller_lease: Mutex<Option<crate::mcp_launcher::ClientLease>>,
}

pub(crate) struct MetadataState {
    pub(crate) request_lock: tokio::sync::Mutex<()>,
    pub(crate) running: AtomicBool,
    pub(crate) cancel: AtomicBool,
    pub(crate) progress: Mutex<Value>,
}

impl Default for MetadataState {
    fn default() -> Self {
        Self {
            request_lock: tokio::sync::Mutex::new(()),
            running: AtomicBool::new(false),
            cancel: AtomicBool::new(false),
            progress: Mutex::new(serde_json::json!({"stage": "idle", "completed": 0, "total": 0, "images": 0})),
        }
    }
}

impl MetadataState {
    pub(crate) async fn acquire_request(&self, wait_for_idle: bool) -> Result<tokio::sync::MutexGuard<'_, ()>, String> {
        if wait_for_idle {
            tokio::time::timeout(std::time::Duration::from_secs(60), self.request_lock.lock()).await
                .map_err(|_| "等待元信息任务完成超过 60 秒".to_string())
        } else {
            self.request_lock.try_lock().map_err(|_| "已有元信息任务正在运行".to_string())
        }
    }
}

impl Default for AppState {
    fn default() -> Self {
        Self {
            jobs: Mutex::new(HashMap::new()),
            node_runtime: Mutex::new(NodeRuntimeState::default()),
            local_controller_lease: Mutex::new(None),
        }
    }
}

#[derive(Default)]
pub(crate) struct NodeRuntimeState {
    pub(crate) lan_sharing_enabled: bool,
    pub(crate) controller: Option<ManagedNodeProcess>,
    pub(crate) external_controller_url: Option<String>,
    pub(crate) external_controller_pid: Option<u32>,
    pub(crate) external_controller_instance_id: Option<String>,
    /// Instance-level runtime (P5 R2): at most one local controller, plus any
    /// number of Worker processes, each pointing at one controller URL.
    pub(crate) workers: Vec<ManagedWorkerProcess>,
}

pub(crate) struct ManagedNodeProcess {
    pub(crate) child: Child,
    #[cfg(feature = "desktop")]
    pub(crate) _credentials: Option<crate::credentials::ControllerCredentials>,
    /// Private per-launch capability; never exposed in health/status responses.
    pub(crate) shutdown_token: Option<String>,
    /// The desktop principal's Kernel API token for this launch (design §5.5).
    /// Never exposed in health or status responses; the UI reaches `/v2`
    /// through the `kernel_request` command, which holds it.
    pub(crate) kernel_token: Option<String>,
    pub(crate) started_at_millis: i64,
    pub(crate) command: String,
    pub(crate) instance_id: String,
    pub(crate) port: u16,
}

pub(crate) struct ManagedWorkerProcess {
    pub(crate) child: Child,
    pub(crate) started_at_millis: i64,
    pub(crate) command: String,
    pub(crate) server_url: String,
    pub(crate) node_name: String,
    pub(crate) node_id: String,
    pub(crate) stop_signal: Option<std::path::PathBuf>,
    pub(crate) status_file: Option<std::path::PathBuf>,
    pub(crate) controller_id: String,
}

/// `Child` does not terminate its process when it is dropped.  The normal
/// close flow stops every managed child explicitly, but the application can
/// also leave that flow through an unexpected exit or a failed finalization.
/// Keep the ownership boundary here so dropping runtime state can never leave
/// a controller or Worker behind in the process list.
fn terminate_owned_child(child: &mut Child) {
    let running = child.try_wait().ok().flatten().is_none();
    if running {
        let pid = child.id();
        let _ = crate::runtime::process_lifecycle::terminate_process(pid);
        if child.try_wait().ok().flatten().is_none() {
            let _ = child.kill();
        }
    }
    let _ = child.wait();
}

impl Drop for ManagedNodeProcess {
    fn drop(&mut self) {
        terminate_owned_child(&mut self.child);
    }
}

impl Drop for ManagedWorkerProcess {
    fn drop(&mut self) {
        terminate_owned_child(&mut self.child);
        if let Some(path) = &self.stop_signal { let _ = std::fs::remove_file(path); }
        if let Some(path) = &self.status_file { let _ = std::fs::remove_file(path); }
    }
}

pub(crate) struct JobHandle {
    pub(crate) snapshot: SharedSnapshot,
    pub(crate) cancel: Arc<AtomicBool>,
    pub(crate) pause: Arc<crate::core::DownloadPauseGate>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NodeRuntimeStatus {
    pub(crate) lan_sharing_enabled: bool,
    maintenance: bool,
    stopping: bool,
    controller_running: bool,
    controller_managed: bool,
    pub(crate) controller_pid: Option<u32>,
    controller_instance_id: Option<String>,
    controller_started_at_millis: Option<i64>,
    controller_command: String,
    worker_running: bool,
    worker_pid: Option<u32>,
    worker_started_at_millis: Option<i64>,
    worker_command: String,
    /// One entry per managed Worker connection. `worker_*` above stays as the
    /// aggregate view (any worker running, newest worker details) so the
    /// existing frontend keeps working; new UI can list every connection.
    workers: Vec<WorkerRuntimeStatus>,
    lan_urls: Vec<String>,
    /// The port this status describes; after a move it differs from the one requested.
    pub(crate) controller_port: u16,
    /// Set by the start call that moved the controller off a held port.
    pub(crate) port_fallback: Option<crate::runtime::controller_port::ControllerPortFallback>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkerRuntimeStatus {
    server_url: String,
    node_name: String,
    node_id: String,
    controller_id: String,
    connection_state: String,
    last_error: Option<String>,
    last_seen_millis: Option<u64>,
    pid: u32,
    started_at_millis: i64,
    command: String,
}

fn discover_lan_urls(port: u16) -> Vec<String> {
    let mut urls = Vec::new();
    if let Ok(socket) = UdpSocket::bind("0.0.0.0:0") {
        if socket.connect("1.1.1.1:80").is_ok() {
            if let Ok(address) = socket.local_addr() {
                if address.ip().is_ipv4() && !address.ip().is_loopback() {
                    urls.push(format!("http://{}:{port}", address.ip()));
                }
            }
        }
    }
    if urls.is_empty() {
        urls.push(format!("http://127.0.0.1:{port}"));
    }
    urls
}

fn child_process_running(child: &mut Child) -> bool {
    child.try_wait().ok().flatten().is_none()
}

fn managed_process_running(process: &mut ManagedNodeProcess) -> bool {
    child_process_running(&mut process.child)
}

pub(crate) fn cleanup_finished_node_processes(runtime: &mut NodeRuntimeState) {
    if runtime
        .controller
        .as_mut()
        .is_some_and(|process| !managed_process_running(process))
    {
        runtime.controller = None;
    }
    let mut index = 0;
    while index < runtime.workers.len() {
        if child_process_running(&mut runtime.workers[index].child) {
            index += 1;
        } else {
            let process = runtime.workers.remove(index);
            if let Some(path) = &process.stop_signal { let _ = std::fs::remove_file(path); }
            if let Some(path) = &process.status_file { let _ = std::fs::remove_file(path); }
        }
    }
}

pub(crate) fn node_runtime_status_locked(runtime: &mut NodeRuntimeState, port: u16) -> NodeRuntimeStatus {
    cleanup_finished_node_processes(runtime);
    let controller_running =
        runtime.controller.is_some() || runtime.external_controller_url.is_some();
    let worker_statuses = runtime.workers.iter_mut().map(|process| {
        let report = process.status_file.as_ref().and_then(|path| {
            // Status is a private per-launch file. Reject accidental/truncated
            // writes, oversized files and a report from any other Worker.
            if std::fs::metadata(path).ok()?.len() > 65536 { return None; }
            let value: Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
            if value["nodeId"].as_str() != Some(process.node_id.as_str()) { return None; }
            if !process.controller_id.is_empty() && value["controllerId"].as_str() != Some(process.controller_id.as_str()) { return None; }
            Some(value)
        });
        if let Some(url) = report.as_ref().and_then(|value| value["serverUrl"].as_str()).and_then(|url| reqwest::Url::parse(url).ok()) {
            if matches!(url.scheme(), "http" | "https") && url.host_str().is_some() && url.username().is_empty()
                && url.password().is_none() && matches!(url.path(), "" | "/") && url.query().is_none() && url.fragment().is_none() {
                process.server_url = url.as_str().trim_end_matches('/').to_string();
            }
        }
        WorkerRuntimeStatus {
            server_url: process.server_url.clone(), node_name: process.node_name.clone(), node_id: process.node_id.clone(),
            controller_id: process.controller_id.clone(),
            connection_state: report.as_ref().and_then(|value| value["connectionState"].as_str()).unwrap_or("connecting").to_string(),
            last_error: report.as_ref().and_then(|value| value["lastError"].as_str()).filter(|error| !error.is_empty()).map(|error| error.chars().take(512).collect()),
            last_seen_millis: report.as_ref().and_then(|value| value["lastSeenMillis"].as_u64()),
            pid: process.child.id(), started_at_millis: process.started_at_millis, command: process.command.clone(),
        }
    }).collect();
    let primary_worker = runtime.workers.last();
    NodeRuntimeStatus {
        lan_sharing_enabled: controller_running && runtime.lan_sharing_enabled,
        maintenance: crate::runtime::process_lifecycle::maintenance_active(),
        stopping: crate::runtime::process_lifecycle::stopping_active(),
        controller_running,
        controller_managed: runtime.controller.is_some(),
        controller_pid: runtime
            .controller
            .as_ref()
            .map(|process| process.child.id()).or(runtime.external_controller_pid),
        controller_instance_id: runtime.controller.as_ref().map(|process| process.instance_id.clone())
            .or_else(|| runtime.external_controller_instance_id.clone()),
        controller_started_at_millis: runtime
            .controller
            .as_ref()
            .map(|process| process.started_at_millis),
        controller_command: runtime
            .controller
            .as_ref()
            .map(|process| process.command.clone())
            .unwrap_or_default(),
        worker_running: !runtime.workers.is_empty(),
        worker_pid: primary_worker.map(|process| process.child.id()),
        worker_started_at_millis: primary_worker.map(|process| process.started_at_millis),
        worker_command: primary_worker
            .map(|process| process.command.clone())
            .unwrap_or_default(),
        workers: worker_statuses,
        lan_urls: discover_lan_urls(port),
        controller_port: port,
        port_fallback: None,
    }
}

pub(crate) fn stop_managed_process(process: &mut Option<ManagedNodeProcess>) -> Result<(), String> {
    if let Some(managed) = process.as_mut() {
        stop_child(&mut managed.child)?;
    }
    *process = None;
    Ok(())
}

fn stop_child(child: &mut Child) -> Result<(), String> {
    let pid = child.id();
    let requested = child.try_wait().map_err(|error| error.to_string())?.is_none();
    crate::runtime::process_lifecycle::terminate_process(pid)?;
    if child.try_wait().map_err(|error| error.to_string())?.is_none() {
        child.kill().map_err(|error| format!("终止进程 {pid} 失败：{error}"))?;
    }
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    let status = loop {
        if let Some(status) = child.try_wait().map_err(|error| format!("等待进程 {pid} 退出失败：{error}"))? { break status; }
        if std::time::Instant::now() >= deadline { return Err(format!("等待自有进程 {pid} 退出超时；保留进程记录以便重试")); }
        std::thread::sleep(std::time::Duration::from_millis(20));
    };
    if requested { crate::runtime::process_lifecycle::confirm_requested_stop(pid, "shutdown")?; }
    crate::runtime::process_lifecycle::record_event("exit-confirmed", serde_json::json!({"pid": pid, "exitCode": status.code()}))
}

pub(crate) fn stop_managed_workers(workers: &mut Vec<ManagedWorkerProcess>, target: Option<&str>) -> Result<(), String> {
    let mut errors = Vec::new();
    // Signal every selected Worker first, so multiple connections stop in
    // parallel and can release leases before any fallback process termination.
    for process in workers.iter() {
        if target.map_or(true, |target| process.server_url == target) {
            if let Some(path) = &process.stop_signal {
                if let Some(parent) = path.parent() { let _ = std::fs::create_dir_all(parent); }
                let _ = std::fs::write(path, b"stop");
            }
        }
    }
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    for process in workers.iter_mut() {
        if target.map_or(true, |target| process.server_url == target) {
            if process.stop_signal.is_some() {
                while process.child.try_wait().map_err(|error| error.to_string())?.is_none()
                    && std::time::Instant::now() < deadline {
                    std::thread::sleep(std::time::Duration::from_millis(25));
                }
            }
            if let Err(error) = stop_child(&mut process.child) { errors.push(error); }
            if process.stop_signal.is_some() {
                if let Err(error) = crate::runtime::process_lifecycle::confirm_requested_stop(process.child.id(), "shutdown") { errors.push(error); }
            }
            if let Some(path) = &process.stop_signal { let _ = std::fs::remove_file(path); }
            if let Some(path) = &process.status_file { let _ = std::fs::remove_file(path); }
        }
    }
    if !errors.is_empty() { return Err(errors.join("；")); }
    match target {
        Some(target) => workers.retain(|process| process.server_url != target),
        None => workers.clear(),
    }
    Ok(())
}

#[cfg(all(test, feature = "desktop"))]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};
    use std::sync::atomic::Ordering;

    use crate::runtime::sidecars::configure_background_process;

#[cfg(test)]
#[test]
fn metadata_initial_progress_is_an_idle_object() {
    let state = MetadataState::default();
    let progress = state.progress.lock().unwrap().clone();
    assert!(progress.is_object());
    assert_eq!(progress["stage"], "idle");
    assert_eq!(progress["completed"], 0);
    assert!(!state.running.load(Ordering::SeqCst));
    assert!(!state.cancel.load(Ordering::SeqCst));
}

    #[tokio::test]
    async fn metadata_waiting_request_acquires_the_released_slot() {
        let state = MetadataState::default();
        let active = state.acquire_request(false).await.unwrap();
        assert!(state.acquire_request(false).await.is_err());
        let waiting = state.acquire_request(true);
        tokio::pin!(waiting);
        assert!(tokio::time::timeout(std::time::Duration::from_millis(20), &mut waiting).await.is_err());
        drop(active);
        let acquired = tokio::time::timeout(std::time::Duration::from_secs(1), waiting).await.unwrap().unwrap();
        assert!(state.acquire_request(false).await.is_err());
        drop(acquired);
        assert!(state.acquire_request(false).await.is_ok());
    }

    #[test]
    fn node_runtime_status_reports_roles_independently() {
        let mut runtime = NodeRuntimeState::default();
        let idle = node_runtime_status_locked(&mut runtime, 8787);
        assert!(!idle.controller_running);
        assert!(!idle.worker_running);

        runtime.external_controller_url = Some("http://127.0.0.1:8787".to_string());
        let controller_only = node_runtime_status_locked(&mut runtime, 8787);
        assert!(controller_only.controller_running);
        assert!(!controller_only.worker_running);
        assert!(controller_only.worker_pid.is_none());
    }

    #[test]
    fn stopping_an_absent_role_is_a_noop() {
        let mut process: Option<ManagedNodeProcess> = None;
        stop_managed_process(&mut process).unwrap();
        assert!(process.is_none());
    }

    #[test]
    fn managed_worker_connections_are_kept_per_controller_url() {
        fn spawn_idle_child() -> Child {
            let mut command;
            #[cfg(windows)]
            {
                command = Command::new("ping");
                command.args(["-n", "30", "127.0.0.1"]);
            }
            #[cfg(not(windows))]
            {
                command = Command::new("sleep");
                command.arg("30");
            }
            command
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            configure_background_process(&mut command);
            command
                .spawn()
                .expect("an idle process must be available for the runtime test")
        }

        let mut runtime = NodeRuntimeState::default();
        runtime.external_controller_url = Some("http://127.0.0.1:8787".to_string());
        for (url, name) in [
            ("http://127.0.0.1:8787", "Local worker"),
            ("http://192.168.1.20:8787", "Remote worker"),
        ] {
            runtime.workers.push(ManagedWorkerProcess {
                child: spawn_idle_child(),
                started_at_millis: 42,
                command: format!("panoon-worker run --server {url}"),
                server_url: url.to_string(),
                node_name: name.to_string(),
                node_id: format!("node_{}", uuid::Uuid::new_v4().simple()),
                stop_signal: None,
                status_file: None,
                controller_id: String::new(),
            });
        }

        // A controller instance and N Worker connections coexist; the aggregate
        // worker_* fields follow the newest connection while `workers` lists all.
        let status = node_runtime_status_locked(&mut runtime, 8787);
        assert!(status.controller_running);
        assert!(status.worker_running);
        assert_eq!(status.workers.len(), 2);
        assert_eq!(status.workers[0].server_url, "http://127.0.0.1:8787");
        assert_eq!(status.workers[1].node_name, "Remote worker");
        assert_eq!(status.worker_pid, Some(status.workers[1].pid));

        // The CLI reports a rediscovered endpoint through a private launch
        // status file. Another Worker/controller must never rewrite it.
        let status_path = std::env::temp_dir().join(format!("panoon-worker-status-test-{}.json", uuid::Uuid::new_v4()));
        runtime.workers[0].controller_id = "controller-test".to_string();
        runtime.workers[0].status_file = Some(status_path.clone());
        let node_id = runtime.workers[0].node_id.clone();
        for (reported_node, reported_controller) in [("another-node", "controller-test"), (node_id.as_str(), "another-controller")] {
            std::fs::write(&status_path, serde_json::to_vec(&serde_json::json!({"nodeId": reported_node, "controllerId": reported_controller,
                "serverUrl":"http://192.168.1.30:8788", "connectionState":"online"})).unwrap()).unwrap();
            let snapshot = node_runtime_status_locked(&mut runtime, 8787);
            assert_eq!(snapshot.workers[0].server_url, "http://127.0.0.1:8787");
        }
        std::fs::write(&status_path, serde_json::to_vec(&serde_json::json!({"nodeId": node_id, "controllerId":"controller-test",
            "serverUrl":"http://192.168.1.30:8788", "connectionState":"online", "lastSeenMillis":42})).unwrap()).unwrap();
        let updated = node_runtime_status_locked(&mut runtime, 8787);
        assert_eq!(updated.workers[0].server_url, "http://192.168.1.30:8788");
        assert_eq!(updated.workers[0].connection_state, "online");
        assert_eq!(updated.workers[0].last_seen_millis, Some(42));
        std::fs::remove_file(status_path).unwrap();
        runtime.workers[0].server_url = "http://127.0.0.1:8787".to_string();
        runtime.workers[0].status_file = None;

        // Stopping one controller URL leaves the other Worker connection alone.
        stop_managed_workers(&mut runtime.workers, Some("http://127.0.0.1:8787")).unwrap();
        assert_eq!(runtime.workers.len(), 1);
        assert_eq!(runtime.workers[0].server_url, "http://192.168.1.20:8787");

        stop_managed_workers(&mut runtime.workers, None).unwrap();
        assert!(runtime.workers.is_empty());
        let stopped = node_runtime_status_locked(&mut runtime, 8787);
        assert!(stopped.controller_running);
        assert!(!stopped.worker_running);
        assert!(stopped.workers.is_empty());
        assert!(stopped.worker_pid.is_none());
    }
}
