use std::fs;
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use chrono::Utc;
use serde_json::Value;
#[cfg(feature = "desktop")]
use tauri::Manager;

use crate::app_state::{
    node_runtime_status_locked, stop_managed_process, AppState, ManagedNodeProcess,
    NodeRuntimeStatus,
};
use crate::commands::service::distributed_worker_http_client;
use crate::core::preflight_worker_proxy;
use crate::runtime::sidecars::{
    controller_runtime_candidates, controller_script_candidates,
    first_existing_file, worker_binary_candidates,
};
use crate::service;
use crate::service::normalize_server_url;


pub(crate) fn validate_pairing_code(pairing_code: &str) -> Result<String, String> {
    let code = pairing_code.trim();
    if !(4..=64).contains(&code.len())
        || !code
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err(
            "Pairing code must be 4-64 ASCII letters, numbers, hyphens, or underscores."
                .to_string(),
        );
    }
    Ok(code.to_string())
}

pub(crate) fn validate_controller_name(name: &str) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 80 || name.chars().any(|value| value.is_control()) {
        return Err("Controller name must be 1-80 characters without control characters.".to_string());
    }
    Ok(name.to_string())
}

/// R3: a remote controller always requires a pairing code; loopback stays
/// code-free for backward compatibility. A provided code is always validated.
pub(crate) fn resolve_controller_pairing_code(
    host: &str,
    pairing_code: Option<&str>,
) -> Result<Option<String>, String> {
    let code = pairing_code
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(validate_pairing_code)
        .transpose()?;
    if code.is_none() && !service::host_is_loopback(host) {
        return Err("连接远程主控需要填写配对码".to_string());
    }
    Ok(code)
}

pub(crate) async fn controller_health_ok(server_url: &str) -> bool {
    let Ok(client) = distributed_worker_http_client() else {
        return false;
    };
    client
        .get(format!("{}/health", normalize_server_url(server_url)))
        .send()
        .await
        .is_ok_and(|response| response.status().is_success())
}

pub(crate) async fn controller_identity(server_url: &str, expected: Option<(u32, &str)>) -> Result<Value, String> {
    let response = distributed_worker_http_client()?.get(format!("{}/health", normalize_server_url(server_url)))
        .send().await.map_err(|error| format!("读取控制服务身份失败：{error}"))?;
    let value = response.error_for_status().map_err(|error| error.to_string())?
        .json::<Value>().await.map_err(|error| error.to_string())?;
    let identity = &value["runtime"];
    if identity["protocolVersion"] != 2 || !identity["pid"].is_u64() || !identity["instanceId"].is_string() {
        return Err("控制服务不支持 Runtime protocol 2，请更新该控制服务".to_string());
    }
    if let Some((pid, instance)) = expected {
        if identity["pid"] != pid || identity["instanceId"] != instance { return Err("控制服务的 PID 或实例标识与启动记录不一致".to_string()); }
    }
    Ok(identity.clone())
}

pub(crate) async fn validate_controller_connection(
    server_url: &str,
    pairing_code: &str,
) -> Result<(String, String, u64), String> {
    let report = crate::lan_pairing::pair_controller(pairing_code, Some(server_url), None).await;
    if !report.ok { return Err(report.message); }
    Ok((report.controller_name, report.protocol_version, report.latency_ms))
}

#[allow(dead_code)]
#[cfg(feature = "desktop")]
pub(crate) async fn ensure_service_process(
    app: &tauri::AppHandle,
    state: &tauri::State<'_, AppState>,
    controller_port: u16,
    proxy_port: Option<u16>,
    pairing_code: Option<String>,
    controller_name: Option<String>,
) -> Result<NodeRuntimeStatus, String> {
    let queue_path = app.path().app_data_dir()
        .map_err(|error| format!("无法确定应用数据目录：{error}"))?.join("area-jobs").join("queue.json");
    let local = ensure_local_controller(state, queue_path, controller_port, proxy_port, pairing_code, controller_name, true).await?;
    *state.local_controller_lease.lock().map_err(|_| "Controller lease state is unavailable")? = local.lease;
    Ok(local.status)
}

pub(crate) struct LocalController {
    pub(crate) status: NodeRuntimeStatus,
    pub(crate) lease: Option<crate::mcp_launcher::ClientLease>,
}

/// Starts or joins this computer's controller for the desktop and web apps:
/// on `requested`, or on a free port when another program holds `requested`
/// (see `controller_port`). The status reports any move, and the port is
/// recorded for the CLI, TUI and MCP (see `controller_discovery`).
pub(crate) async fn ensure_local_controller(
    state: &AppState,
    area_job_state_file: PathBuf,
    requested: u16,
    proxy_port: Option<u16>,
    pairing_code: Option<String>,
    controller_name: Option<String>,
    lease: bool,
) -> Result<LocalController, String> {
    use crate::runtime::controller_port::{self, PortState};
    if requested < 1024 {
        return Err("Controller port must be between 1024 and 65535.".to_string());
    }
    let mut choice = controller_port::choose_controller_port(requested).await?;
    let mut retried = false;
    loop {
        // Register before checking the service so the MCP host cannot stop an idle
        // controller between the desktop's health check and its lease acquisition.
        let held = if lease { Some(crate::mcp_launcher::acquire_controller_lease(choice.port)?) } else { None };
        match ensure_controller(state, area_job_state_file.clone(), choice.port, proxy_port, pairing_code.clone(), controller_name.clone()).await {
            Ok(mut status) => {
                if let Some(fallback) = &choice.fallback {
                    let _ = crate::runtime::process_lifecycle::record_event("controller-port-moved", serde_json::json!(fallback));
                }
                status.port_fallback = choice.fallback;
                crate::controller_discovery::publish(choice.port, requested, status.controller_pid);
                return Ok(LocalController { status, lease: held });
            }
            // Another program took the port between the check and the listen.
            Err(error) if !retried && choice.fallback.is_none() => match controller_port::port_state(choice.port) {
                PortState::HeldByOtherProgram(owner) => {
                    retried = true;
                    choice = controller_port::move_from(requested, owner)?;
                }
                _ => return Err(error),
            },
            Err(error) => return Err(error),
        }
    }
}

pub(crate) async fn ensure_controller(
    state: &AppState,
    area_job_state_file: PathBuf,
    controller_port: u16,
    proxy_port: Option<u16>,
    pairing_code: Option<String>,
    controller_name: Option<String>,
) -> Result<NodeRuntimeStatus, String> {
    let area_job_state_file = std::env::var_os("PANOON_AREA_JOB_STATE_FILE").map(PathBuf::from).unwrap_or(area_job_state_file);
    ensure_controller_inner(state, area_job_state_file, controller_port, proxy_port, pairing_code, controller_name, false).await
}

pub(crate) async fn ensure_controller_at_checkpoint(
    state: &AppState,
    checkpoint: PathBuf,
    controller_port: u16,
) -> Result<NodeRuntimeStatus, String> {
    ensure_controller_inner(state, checkpoint, controller_port, None, None, None, true).await
}

async fn ensure_controller_inner(
    state: &AppState,
    area_job_state_file: PathBuf,
    controller_port: u16,
    proxy_port: Option<u16>,
    pairing_code: Option<String>,
    controller_name: Option<String>,
    isolate_checkpoint: bool,
) -> Result<NodeRuntimeStatus, String> {
    let _controller_start = crate::runtime::process_lifecycle::controller_start_guard().await?;
    let permit = crate::runtime::process_lifecycle::start_guard().await?;
    let controller_name = controller_name.as_deref().map(validate_controller_name).transpose()?;
    if controller_port < 1024 {
        return Err("Controller port must be between 1024 and 65535.".to_string());
    }
    let local_url = format!("http://127.0.0.1:{controller_port}");
    let expected = {
        let mut runtime = state.node_runtime.lock().map_err(|_| "Runtime 状态不可用")?;
        crate::app_state::cleanup_finished_node_processes(&mut runtime);
        if runtime.controller.as_ref().is_some_and(|process| process.port != controller_port) { stop_managed_process(&mut runtime.controller)?; }
        runtime.controller.as_ref().filter(|process| process.port == controller_port)
            .map(|process| (process.child.id(), process.instance_id.clone()))
    };
    if controller_health_ok(&local_url).await {
        let identity = controller_identity(&local_url, expected.as_ref().map(|(pid, instance)| (*pid, instance.as_str()))).await?;
        if let Some(code) = pairing_code.as_deref() {
            validate_controller_connection(&local_url, code).await?;
        }
        let mut runtime = state
            .node_runtime
            .lock()
            .map_err(|_| "Node runtime state is unavailable.".to_string())?;
        if runtime.controller.is_none() {
            runtime.external_controller_url = Some(local_url.clone());
            runtime.external_controller_pid = identity["pid"].as_u64().map(|pid| pid as u32);
            runtime.external_controller_instance_id = identity["instanceId"].as_str().map(str::to_string);
            crate::runtime::process_lifecycle::record_event("external-controller", serde_json::json!({"url": local_url, "runtime": identity}))?;
        }
        return Ok(node_runtime_status_locked(&mut runtime, controller_port));
    }

    // R2: controller and Worker roles coexist on one device. Area-job
    // preparation shares this path, so it must never stop an already running
    // Worker: doing so prevented area metadata and Street View downloads from
    // progressing in parallel. Use stop_worker_node to stop a Worker.
    let script = first_existing_file(controller_script_candidates(), "PanoOn controller service")?;
    let node_binary = controller_runtime_candidates()
        .into_iter()
        .find(|path| path.is_file())
        .unwrap_or_else(|| PathBuf::from("node"));
    let mut command = Command::new(&node_binary);
    let instance_id = uuid::Uuid::new_v4().to_string();
    let shutdown_token = uuid::Uuid::new_v4().to_string();
    // The service takes it out of its environment before starting modules and workers.
    let kernel_token = crate::kernel_api::generate_token("desktop");
    if let Some(parent) = area_job_state_file.parent() {
        fs::create_dir_all(parent).map_err(|error| {
            format!("Could not create the area job checkpoint directory: {error}")
        })?;
    }
    command
        .arg(&script)
        .env("PORT", controller_port.to_string())
        .env("PANOON_AREA_JOB_STATE_FILE", &area_job_state_file)
        .env("PANOON_RUNTIME_INSTANCE_ID", &instance_id)
        .env("PANOON_SHUTDOWN_TOKEN", &shutdown_token)
        .env(crate::kernel_api::DESKTOP_TOKEN_ENV, &kernel_token)
        .env("PANOON_OWNER_PID", std::process::id().to_string())
        .env("PANOON_OWNER_EXECUTABLE", std::env::current_exe().map_err(|error| error.to_string())?)
        .env("NODE_USE_ENV_PROXY", "1")
        .envs(crate::network::child_proxy_environment().map_err(|error| error.to_string())?)
        .stdin(Stdio::null())
        .stdout(Stdio::null());
    // Desktop Agent preflight starts the controller directly, without passing
    // through the standalone MCP launcher that normally supplies this path.
    if let Some(worker_binary) = worker_binary_candidates().into_iter().find(|path| path.is_file()) {
        command.env("PANOON_WORKER_BINARY", worker_binary);
    }
    if isolate_checkpoint {
        let directory = area_job_state_file.parent().ok_or("Controller checkpoint directory is missing")?;
        command.env("PANOON_DISTRIBUTED_STATE_FILE", directory.join("distributed-jobs.json"));
    }
    let log_dir = crate::runtime::process_lifecycle::runtime_directory()?;
    fs::create_dir_all(&log_dir).map_err(|error| error.to_string())?;
    let controller_log_path = crate::observability::context::diagnostics_dir().map_err(|error| error.to_string())?;
    let startup_error_path = log_dir.join(format!("controller-startup-{instance_id}.json"));
    command.env("PANOON_STARTUP_ERROR_FILE", &startup_error_path);
    if let Some(code) = pairing_code.as_deref() {
        command.env("PANOON_WORKER_PAIRING_CODE", code);
    }
    if let Some(name) = controller_name.as_deref() {
        command.env("PANOON_CONTROLLER_NAME", validate_controller_name(name)?);
    }
    #[cfg(feature = "desktop")]
    if let Ok(identity) = crate::device_identity::identity() {
        command
            .env("PANOON_CONTROLLER_DEVICE_ID", identity.device_id)
            .env("PANOON_CONTROLLER_DEVICE_FINGERPRINT", identity.fingerprint)
            .env("PANOON_CONTROLLER_DEVICE_PUBLIC_KEY", identity.public_key)
            .env("PANOON_CONTROLLER_DEVICE_PRIVATE_KEY", identity.private_key);
    }
    if let Some(port) = proxy_port {
        if !(1..=65535).contains(&port) {
            return Err("Proxy port must be between 1 and 65535.".to_string());
        }
        let proxy_url = format!("http://127.0.0.1:{port}");
        preflight_worker_proxy(port, 15)
            .await
            .map_err(|error| format!("Controller proxy preflight failed: {error}"))?;
        command
            .env("PANOON_PROXY", &proxy_url)
            .env("PANOON_PROXY_SOURCE", "request")
            .env("HTTP_PROXY", &proxy_url)
            .env("HTTPS_PROXY", &proxy_url);
    }
    #[cfg(feature = "desktop")]
    let credentials = crate::credentials::ControllerCredentials::attach(&mut command)?;
    {
        let mut runtime = state.node_runtime.lock().map_err(|_| "Runtime 状态不可用")?;
        stop_managed_process(&mut runtime.controller)?;
    }
    let child = crate::runtime::process_lifecycle::spawn(&mut command, "controller")?;
    let controller_pid = child.id();
    {
        let mut runtime = state
            .node_runtime
            .lock()
            .map_err(|_| "Node runtime state is unavailable.".to_string())?;
        runtime.external_controller_url = None;
        runtime.external_controller_pid = None;
        runtime.external_controller_instance_id = None;
        runtime.controller = Some(ManagedNodeProcess {
            child,
            #[cfg(feature = "desktop")]
            _credentials: Some(credentials),
            shutdown_token: Some(shutdown_token),
            kernel_token: Some(kernel_token),
            instance_id: instance_id.clone(),
            port: controller_port,
            started_at_millis: Utc::now().timestamp_millis(),
            command: format!(
                "{} {}",
                node_binary.to_string_lossy(),
                script.to_string_lossy()
            ),
        });
    }

    // The child is registered and can now be stopped by maintenance. Keep
    // controller starts serialized, but let project readers spawn immediately.
    drop(permit);

    // Large persisted queues must finish decoding before the controller can listen.
    let checkpoint = std::env::var_os("PANOON_DISTRIBUTED_STATE_FILE")
        .map(PathBuf::from)
        .unwrap_or_else(|| area_job_state_file.with_file_name("distributed-jobs.json"));
    let restore_polls = if std::fs::metadata(checkpoint).is_ok_and(|file| file.len() >= 32 * 1024 * 1024) {
        1800
    } else {
        30
    };
    for _ in 0..restore_polls {
        {
            let mut runtime = state.node_runtime.lock().map_err(|_| "Runtime 状态不可用")?;
            if let Some(process) = runtime.controller.as_mut() {
                if let Some(status) = process.child.try_wait().map_err(|error| error.to_string())? {
                    stop_managed_process(&mut runtime.controller)?;
                    let details = if startup_error_path.exists() {
                        let report: Value = serde_json::from_slice(&fs::read(&startup_error_path).map_err(|error| error.to_string())?)
                            .map_err(|error| format!("启动诊断文件格式无效：{error}"))?;
                        if matches!(report["code"].as_str(), Some("EADDRINUSE" | "EACCES")) {
                            crate::runtime::controller_port::held_port_message(controller_port)
                        } else {
                            report["message"].as_str().ok_or("启动诊断缺少错误原因")?.to_owned()
                        }
                    } else { String::new() };
                    return Err(format!("控制服务启动失败（退出状态：{status}）。状态文件：{}；日志：{}。{}",
                        area_job_state_file.display(), controller_log_path.display(), details));
                }
            } else {
                return Err("控制服务在启动期间已停止".into());
            }
        }
        if controller_health_ok(&local_url).await {
            let readiness = async {
                controller_identity(&local_url, Some((controller_pid, &instance_id))).await?;
                if let Some(code) = pairing_code.as_deref() { validate_controller_connection(&local_url, code).await?; }
                Ok::<(), String>(())
            }.await;
            let mut runtime = state
                .node_runtime
                .lock()
                .map_err(|_| "Node runtime state is unavailable.".to_string())?;
            if runtime.controller.is_none() { return Err("控制服务在启动期间已停止".into()); }
            if let Err(error) = readiness { stop_managed_process(&mut runtime.controller)?; return Err(error); }
            return Ok(node_runtime_status_locked(&mut runtime, controller_port));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let mut runtime = state
        .node_runtime
        .lock()
        .map_err(|_| "Node runtime state is unavailable.".to_string())?;
    stop_managed_process(&mut runtime.controller)?;
    Err("PanoOn controller service did not become ready in time.".to_string())
}

pub(crate) async fn stop_owned_runtime(
    state: &AppState,
    metadata: &crate::app_state::MetadataState,
    maintenance: bool,
) -> Result<u32, String> {
    use std::sync::atomic::Ordering;
    let _stopping = crate::runtime::process_lifecycle::StopGuard::new();
    metadata.cancel.store(true, Ordering::SeqCst);
    #[cfg(feature = "desktop")]
    crate::commands::agent::stop_agent_bridge().await?;
    let wait_metadata = async {
        let deadline = Instant::now() + Duration::from_secs(30);
        while metadata.running.load(Ordering::SeqCst) {
            if Instant::now() >= deadline { return Err("元信息任务仍在保存检查点，所属进程保持运行，请稍后重试关闭".to_string()); }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        Ok::<(), String>(())
    };
    tokio::try_join!(crate::mcp_launcher::stop_agent_service(), wait_metadata)?;
    let _permit = tokio::time::timeout(Duration::from_secs(10), crate::runtime::process_lifecycle::lifecycle_guard()).await
        .map_err(|_| "等待后台生命周期操作结束超时；未终止任何未知服务，请稍后重试关闭".to_string())??;
    // Take only handles registered to this application. Keep the state mutex
    // available to status commands while checkpoints and child exits drain.
    let mut runtime = std::mem::take(&mut *state.node_runtime.lock().map_err(|_| "Runtime 状态不可用")?);
    let count = u32::from(runtime.controller.is_some()) + runtime.workers.len() as u32;
    let owned_port = runtime.controller.as_ref().map(|process| process.port);
    if let Some(controller) = runtime.controller.as_mut() {
        if let Err(error) = request_owned_controller_shutdown(controller).await {
            *state.node_runtime.lock().map_err(|_| "Runtime 状态不可用")? = runtime;
            return Err(error);
        }
    }
    let (mut runtime, errors) = tokio::task::spawn_blocking(move || {
        let mut errors = Vec::new();
        if let Err(error) = crate::app_state::stop_managed_workers(&mut runtime.workers, None) { errors.push(error); }
        if let Err(error) = stop_managed_process(&mut runtime.controller) { errors.push(error); }
        if let Err(error) = crate::runtime::process_lifecycle::stop_all_processes() { errors.push(error); }
        (runtime, errors)
    }).await.map_err(|error| format!("关闭后台进程任务异常：{error}"))?;
    runtime.external_controller_url = None;
    runtime.external_controller_pid = None;
    runtime.external_controller_instance_id = None;
    // On failure retain any unconfirmed owned handles for an explicit retry.
    *state.node_runtime.lock().map_err(|_| "Runtime 状态不可用")? = runtime;
    *state.local_controller_lease.lock().map_err(|_| "Controller lease state is unavailable")? = None;
    if !errors.is_empty() { return Err(errors.join("；")); }
    if let Some(port) = owned_port { crate::controller_discovery::forget(port); }
    if maintenance { crate::runtime::process_lifecycle::enter_maintenance()?; }
    Ok(count)
}

/// Ask the exact child we launched to persist checkpoints before cleanup.
/// A timeout grants no new authority: callers may only stop its registered
/// process group, and external/shared controllers never enter this function.
pub(crate) async fn request_owned_controller_shutdown(process: &mut ManagedNodeProcess) -> Result<(), String> {
    if process.child.try_wait().map_err(|error| error.to_string())?.is_some() { return Ok(()); }
    let Some(token) = process.shutdown_token.as_deref() else {
        return Err("自有控制服务缺少保存握手凭据，已保留进程以保护任务".into());
    };
    let url = format!("http://127.0.0.1:{}", process.port);
    let identity = tokio::time::timeout(Duration::from_secs(2),
        controller_identity(&url, Some((process.child.id(), &process.instance_id)))).await
        .map_err(|_| "自有控制服务尚未响应保存握手，已保留任务，请稍后重试关闭".to_string())??;
    if identity["ownerPid"] != std::process::id() { return Err("控制服务所有者不匹配，未停止服务".into()); }
    let client = distributed_worker_http_client()?;
    let accepted = client.post(format!("{url}/v1/runtime/shutdown"))
        .header("x-panoon-shutdown-token", token).header("x-panoon-runtime-instance", &process.instance_id)
        .timeout(Duration::from_secs(2)).send().await.is_ok_and(|response| response.status() == reqwest::StatusCode::ACCEPTED);
    if !accepted { return Err("控制服务未确认保存请求，已保留进程和任务，请重试关闭".into()); }
    let deadline = Instant::now() + Duration::from_secs(20);
    while Instant::now() < deadline {
        match process.child.try_wait().map_err(|error| error.to_string())? {
            Some(status) if status.success() => return Ok(()),
            Some(_) => return Err("自有控制服务保存后异常退出，请检查诊断记录".into()),
            None => {}
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    Err("控制服务仍在保存下载检查点，已保留进程，请稍后重试关闭".into())
}

#[cfg(all(test, feature = "desktop"))]
mod tests {
    use super::*;

    #[test]
    fn controller_name_validation_preserves_unicode_and_rejects_invalid_names() {
        assert_eq!(validate_controller_name("  研究室主控 🗺  ").unwrap(), "研究室主控 🗺");
        assert!(validate_controller_name(&"🗺".repeat(80)).is_ok());
        for name in ["".to_string(), "  ".to_string(), "a\nb".to_string(), "a\u{0085}b".to_string(), "🗺".repeat(81)] {
            assert!(validate_controller_name(&name).is_err());
        }
    }

    #[tokio::test]
    async fn stopping_clears_connection_state_and_preserves_startup_after_log_failure() {
        let mode = std::env::var("PANOON_STOP_VERIFY_MODE").ok();
        if let Some(mode) = mode {
            let state = AppState::default();
            {
                let mut runtime = state.node_runtime.lock().unwrap();
                runtime.external_controller_url = Some("http://127.0.0.1:8787".to_string());
                runtime.external_controller_pid = Some(std::process::id());
                runtime.external_controller_instance_id = Some("connection-state-verification".to_string());
            }
            let result = stop_owned_runtime(&state, &crate::app_state::MetadataState::default(), true).await;
            if mode == "failure" {
                assert!(result.is_err());
                assert!(!crate::runtime::process_lifecycle::maintenance_active());
                assert!(!crate::runtime::process_lifecycle::stopping_active());
            } else {
                result.unwrap();
                assert!(crate::runtime::process_lifecycle::maintenance_active());
                crate::runtime::process_lifecycle::leave_maintenance().unwrap();
            }
            let runtime = state.node_runtime.lock().unwrap();
            assert!(runtime.external_controller_url.is_none());
            assert!(runtime.external_controller_pid.is_none());
            assert!(runtime.external_controller_instance_id.is_none());
            return;
        }
        let directory = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../.integration/stop-runtime")
            .join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&directory).unwrap();
        let blocker = directory.join("ordinary-file");
        std::fs::write(&blocker, "Runtime 日志目录验证").unwrap();
        for (mode, path) in [("failure", blocker), ("success", directory.join("runtime"))] {
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "runtime::service_supervisor::tests::stopping_clears_connection_state_and_preserves_startup_after_log_failure", "--nocapture"])
                .env("PANOON_STOP_VERIFY_MODE", mode).env("PANOON_DIAGNOSTICS_DIR", path)
                .output().unwrap();
            assert!(output.status.success(), "{}\n{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr));
        }
    }

    #[test]
    fn remote_controller_submission_requires_a_pairing_code() {
        assert!(resolve_controller_pairing_code("127.0.0.1", None)
            .unwrap()
            .is_none());
        assert_eq!(
            resolve_controller_pairing_code("localhost", Some("PAIR-1234"))
                .unwrap()
                .as_deref(),
            Some("PAIR-1234")
        );
        assert!(resolve_controller_pairing_code("192.168.1.20", None).is_err());
        assert!(resolve_controller_pairing_code("192.168.1.20", Some("   ")).is_err());
        assert_eq!(
            resolve_controller_pairing_code("192.168.1.20", Some(" PAIR-1234 "))
                .unwrap()
                .as_deref(),
            Some("PAIR-1234")
        );
        assert!(resolve_controller_pairing_code("192.168.1.20", Some("no spaces allowed")).is_err());
    }
}
