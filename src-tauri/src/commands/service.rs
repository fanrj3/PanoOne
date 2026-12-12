use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::app_state::{
    cleanup_finished_node_processes, node_runtime_status_locked, stop_managed_process, AppState,
    NodeRuntimeStatus,
};
#[cfg(feature = "desktop")]
use crate::runtime::service_supervisor::ensure_service_process;
use crate::runtime::service_supervisor::{
    validate_controller_connection, validate_pairing_code,
};
use crate::service::normalize_server_url;

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ServerAreaMetadataStatus {
    pub(crate) concurrency: Option<usize>,
    pub(crate) fetch_timeout_ms: Option<u64>,
    pub(crate) strategies: Option<Vec<String>>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ServerVersionResponse {
    pub(crate) name: Option<String>,
    pub(crate) version: Option<String>,
    pub(crate) build_id: Option<String>,
    pub(crate) started_at_millis: Option<i64>,
    pub(crate) features: Option<Vec<String>>,
    pub(crate) area_metadata: Option<ServerAreaMetadataStatus>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChannelMeasurement {
    pub(crate) ok: bool,
    pub(crate) controller_name: String,
    pub(crate) protocol_version: String,
    pub(crate) latency_ms: u64,
    pub(crate) bytes_per_second: u64,
    pub(crate) megabits_per_second: f64,
    pub(crate) probe_bytes: u64,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ServiceStatus {
    pub(crate) ok: bool,
    pub(crate) health_ok: bool,
    pub(crate) version_ok: bool,
    pub(crate) latency_ms: u64,
    pub(crate) name: String,
    pub(crate) version: String,
    pub(crate) build_id: String,
    pub(crate) started_at_millis: Option<i64>,
    pub(crate) features: Vec<String>,
    pub(crate) area_metadata_supported: bool,
    pub(crate) area_jobs_supported: bool,
    pub(crate) distributed_workers_supported: bool,
    pub(crate) area_metadata_concurrency: Option<usize>,
    pub(crate) area_metadata_fetch_timeout_ms: Option<u64>,
    pub(crate) area_metadata_strategies: Vec<String>,
    pub(crate) message: String,
    pub(crate) warnings: Vec<String>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalControllerPairing {
    pub(crate) ok: bool,
    pub(crate) pairing_code: String,
    pub(crate) controller_id: String,
    pub(crate) controller_name: String,
}

#[allow(dead_code)]
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn check_service_status(server_url: String) -> Result<ServiceStatus, String> {
    // The desktop may have moved its controller off a taken default port.
    let server_url = tokio::task::spawn_blocking(move || crate::controller_discovery::follow_local_controller(&server_url))
        .await
        .map_err(|error| error.to_string())?;
    let started = Instant::now();
    let client = reqwest::Client::builder()
        // Controller and Area metadata endpoints are application services.
        // Never send loopback/LAN control traffic through a user's web proxy.
        .no_proxy()
        .timeout(Duration::from_secs(6))
        .build()
        .map_err(|error| error.to_string())?;

    let health_result = client.get(format!("{server_url}/health")).send().await;
    let latency_ms = started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;
    let health_ok = health_result
        .as_ref()
        .is_ok_and(|response| response.status().is_success());

    if !health_ok {
        let message = health_result
            .err()
            .map(|error| format!("Service unavailable: {error}"))
            .unwrap_or_else(|| "Service health check failed.".to_string());
        return Ok(ServiceStatus {
            ok: false,
            health_ok: false,
            version_ok: false,
            latency_ms,
            name: String::new(),
            version: String::new(),
            build_id: String::new(),
            started_at_millis: None,
            features: Vec::new(),
            area_metadata_supported: false,
            area_jobs_supported: false,
            distributed_workers_supported: false,
            area_metadata_concurrency: None,
            area_metadata_fetch_timeout_ms: None,
            area_metadata_strategies: Vec::new(),
            message,
            warnings: vec!["The configured backend did not pass health check.".to_string()],
        });
    }

    let version_response = client.get(format!("{server_url}/version")).send().await;
    let latency_ms = started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;
    let Ok(response) = version_response else {
        return Ok(ServiceStatus {
            ok: false,
            health_ok: true,
            version_ok: false,
            latency_ms,
            name: String::new(),
            version: String::new(),
            build_id: String::new(),
            started_at_millis: None,
            features: Vec::new(),
            area_metadata_supported: false,
            area_jobs_supported: false,
            distributed_workers_supported: false,
            area_metadata_concurrency: None,
            area_metadata_fetch_timeout_ms: None,
            area_metadata_strategies: Vec::new(),
            message: "Service is reachable, but version endpoint is unavailable.".to_string(),
            warnings: vec!["Backend is missing /version; it may be an older service.".to_string()],
        });
    };

    if !response.status().is_success() {
        return Ok(ServiceStatus {
            ok: false,
            health_ok: true,
            version_ok: false,
            latency_ms,
            name: String::new(),
            version: String::new(),
            build_id: String::new(),
            started_at_millis: None,
            features: Vec::new(),
            area_metadata_supported: false,
            area_jobs_supported: false,
            distributed_workers_supported: false,
            area_metadata_concurrency: None,
            area_metadata_fetch_timeout_ms: None,
            area_metadata_strategies: Vec::new(),
            message: format!("Service version check returned {}.", response.status()),
            warnings: vec!["Backend version could not be verified.".to_string()],
        });
    }

    let version: ServerVersionResponse = response
        .json()
        .await
        .map_err(|error| format!("Service version response could not be read: {error}"))?;
    let features = version.features.unwrap_or_default();
    let area_metadata = version.area_metadata;
    let area_metadata_strategies = area_metadata
        .as_ref()
        .and_then(|value| value.strategies.clone())
        .unwrap_or_default();
    let area_metadata_supported = features.iter().any(|feature| feature == "area-metadata");
    let area_jobs_supported = features.iter().any(|feature| feature == "area-jobs");
    let distributed_workers_supported = features
        .iter()
        .any(|feature| feature == "distributed-worker-protocol");
    let mut warnings = Vec::new();
    if !area_metadata_supported {
        warnings.push("Backend does not advertise area metadata support.".to_string());
    }
    if !area_jobs_supported {
        warnings.push("Backend does not support background area jobs yet.".to_string());
    }
    let version_ok = true;
    Ok(ServiceStatus {
        ok: health_ok && version_ok && area_metadata_supported,
        health_ok,
        version_ok,
        latency_ms,
        name: version.name.unwrap_or_default(),
        version: version.version.unwrap_or_default(),
        build_id: version.build_id.unwrap_or_default(),
        started_at_millis: version.started_at_millis,
        features,
        area_metadata_supported,
        area_jobs_supported,
        distributed_workers_supported,
        area_metadata_concurrency: area_metadata.as_ref().and_then(|value| value.concurrency),
        area_metadata_fetch_timeout_ms: area_metadata
            .as_ref()
            .and_then(|value| value.fetch_timeout_ms),
        area_metadata_strategies,
        message: "Service is reachable.".to_string(),
        warnings,
    })
}

pub(crate) fn distributed_worker_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(6))
        .build()
        .map_err(|error| error.to_string())
}

/// Toggle the explicit LAN collaboration room. The local service may remain
/// running for ordinary downloads; only this endpoint opens discovery and
/// contribution routes to the LAN.
#[allow(dead_code)]
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn set_local_controller_sharing(
    state: tauri::State<'_, AppState>,
    controller_port: u16,
    enabled: bool,
    controller_name: Option<String>,
) -> Result<NodeRuntimeStatus, String> {
    set_local_controller_sharing_inner(&state, controller_port, enabled, controller_name).await
}

pub(crate) async fn set_local_controller_sharing_inner(
    state: &AppState,
    controller_port: u16,
    enabled: bool,
    controller_name: Option<String>,
) -> Result<NodeRuntimeStatus, String> {
    let _permit = crate::runtime::process_lifecycle::start_guard().await?;
    if controller_port < 1024 {
        return Err("Controller port must be between 1024 and 65535.".to_string());
    }
    {
        let mut runtime = state.node_runtime.lock().map_err(|_| "Node runtime state is unavailable.".to_string())?;
        cleanup_finished_node_processes(&mut runtime);
        if enabled && !runtime.workers.is_empty() {
            return Err("请先断开当前 Worker，再开启局域网主控。".to_string());
        }
    }
    let client = distributed_worker_http_client()?;
    let url = format!("http://127.0.0.1:{controller_port}/v1/distributed/local-sharing");
    let mut body = serde_json::json!({"enabled": enabled});
    if let Some(name) = controller_name {
        body["controllerName"] = serde_json::json!(crate::runtime::service_supervisor::validate_controller_name(&name)?);
    }
    let response = client.post(url).json(&body).send().await
        .map_err(|error| format!("更新局域网协作状态失败：{error}"))?;
    if !response.status().is_success() {
        return Err(format!("更新局域网协作状态失败（HTTP {}）。", response.status()));
    }
    let actual = response.json::<serde_json::Value>().await
        .map_err(|error| format!("局域网协作状态响应无效：{error}"))?
        .get("lanSharingEnabled").and_then(serde_json::Value::as_bool)
        .ok_or("局域网协作状态响应缺少开关状态。")?;
    let mut runtime = state.node_runtime.lock().map_err(|_| "Node runtime state is unavailable.".to_string())?;
    runtime.lan_sharing_enabled = actual;
    Ok(node_runtime_status_locked(&mut runtime, controller_port))
}

/// Fetch authoritative state on every status poll. On a transient transport
/// failure keep the last known state, so navigation does not close an active
/// room in the UI. A stopped owned process clears the cached state.
pub(crate) async fn read_node_runtime_status(state: &AppState, controller_port: u16) -> Result<NodeRuntimeStatus, String> {
    if controller_port < 1024 { return Err("Controller port must be between 1024 and 65535.".to_string()); }
    let actual = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(2)).build().map_err(|error| error.to_string())?
        .get(format!("http://127.0.0.1:{controller_port}/v1/distributed/local-sharing"))
        .send().await;
    let sharing = match actual {
        Ok(response) if response.status().is_success() => response.json::<serde_json::Value>().await.ok()
            .and_then(|value| value["lanSharingEnabled"].as_bool()),
        Ok(_) => Some(false),
        Err(error) if error.is_connect() => Some(false),
        Err(_) => None,
    };
    let mut runtime = state.node_runtime.lock().map_err(|_| "Node runtime state is unavailable.".to_string())?;
    if let Some(enabled) = sharing { runtime.lan_sharing_enabled = enabled; }
    let mut status = node_runtime_status_locked(&mut runtime, controller_port);
    if let Some(enabled) = sharing { status.lan_sharing_enabled = enabled; }
    Ok(status)
}

/// Reads the pairing code from the controller owned by this desktop.
///
/// The URL is deliberately constructed from a port and fixed to loopback so
/// the command cannot be turned into an arbitrary network fetch. The HTTP
/// endpoint applies the second half of the guard and refuses non-loopback
/// callers before returning the secret.
#[allow(dead_code)]
#[cfg_attr(feature = "desktop", tauri::command)]
pub(crate) async fn get_local_controller_pairing(
    controller_port: u16,
) -> Result<LocalControllerPairing, String> {
    if controller_port < 1024 {
        return Err("Controller port must be between 1024 and 65535.".to_string());
    }
    let server_url = format!("http://127.0.0.1:{controller_port}");
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(6))
        .build()
        .map_err(|error| error.to_string())?;
    let response = client
        .get(format!("{server_url}/v1/distributed/local-pairing"))
        .send()
        .await
        .map_err(|error| format!("读取本机主控配对码失败：{error}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(if status == reqwest::StatusCode::NOT_FOUND {
            "当前控制服务不支持读取实际配对码，请先升级并重启主控服务。".to_string()
        } else {
            format!("读取本机主控配对码失败（HTTP {status}）。")
        });
    }
    let mut pairing = response
        .json::<LocalControllerPairing>()
        .await
        .map_err(|error| format!("本机主控配对码响应无效：{error}"))?;
    if !pairing.ok {
        return Err("本机主控没有返回有效的配对码。".to_string());
    }
    pairing.pairing_code = validate_pairing_code(&pairing.pairing_code)
        .map_err(|_| "本机主控没有返回有效的配对码。".to_string())?;
    crate::observability::redaction::register_secret(&pairing.pairing_code);
    Ok(pairing)
}

#[allow(dead_code)]
#[cfg_attr(feature = "desktop", tauri::command)]
pub(crate) async fn measure_controller_channel(
    server_url: String,
    pairing_code: String,
) -> Result<ChannelMeasurement, String> {
    let pairing_code = validate_pairing_code(&pairing_code)?;
    let server_url = normalize_server_url(&server_url);
    let (controller_name, protocol_version, latency_ms) =
        validate_controller_connection(&server_url, &pairing_code).await?;
    let probe_bytes = 8_u64 * 1024 * 1024;
    let client = distributed_worker_http_client()?;
    let mut fastest = 0_u64;
    for sample in 0..2_u8 {
        let started = Instant::now();
        let response = client
            .get(format!(
                "{server_url}/v1/distributed/channel-probe?bytes={probe_bytes}&sample={sample}"
            ))
            .header("x-panoon-pairing-code", &pairing_code)
            .send()
            .await
            .map_err(|error| format!("Channel probe failed: {error}"))?;
        if !response.status().is_success() {
            return Err(format!("Channel probe returned {}.", response.status()));
        }
        let received = response
            .bytes()
            .await
            .map_err(|error| format!("Channel probe body could not be read: {error}"))?
            .len() as u64;
        let elapsed = started.elapsed().as_secs_f64().max(0.001);
        fastest = fastest.max((received as f64 / elapsed) as u64);
    }
    Ok(ChannelMeasurement {
        ok: true,
        controller_name,
        protocol_version,
        latency_ms,
        bytes_per_second: fastest,
        megabits_per_second: fastest as f64 * 8.0 / 1_000_000.0,
        probe_bytes,
    })
}

#[allow(dead_code)]
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn get_node_runtime_status(
    state: tauri::State<'_, AppState>,
    controller_port: u16,
) -> Result<NodeRuntimeStatus, String> {
    read_node_runtime_status(&state, controller_port).await
}

#[allow(dead_code)]
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn start_controller_node(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    pairing_code: String,
    controller_port: u16,
    proxy_port: Option<u16>,
    controller_name: Option<String>,
) -> Result<NodeRuntimeStatus, String> {
    let pairing_code = validate_pairing_code(&pairing_code)?;
    let started = ensure_service_process(
        &app,
        &state,
        controller_port,
        proxy_port,
        Some(pairing_code),
        controller_name.clone(),
    )
    .await?;
    let mut status = set_local_controller_sharing_inner(&state, started.controller_port, true, controller_name).await?;
    status.port_fallback = started.port_fallback;
    Ok(status)
}

/// Ensures the local service process is running, without requiring a pairing code.
/// Area PanoID features only need the local service; the pairing code is validated
/// whenever the same process is later used as a distributed controller.
#[allow(dead_code)]
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn ensure_local_service(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    controller_port: Option<u16>,
    proxy_port: Option<u16>,
    pairing_code: Option<String>,
    controller_name: Option<String>,
) -> Result<NodeRuntimeStatus, String> {
    let controller_port = controller_port.unwrap_or(8787);
    let pairing_code = match pairing_code
        .map(|code| code.trim().to_string())
        .filter(|code| !code.is_empty())
    {
        Some(code) => Some(validate_pairing_code(&code)?),
        None => None,
    };
    ensure_service_process(&app, &state, controller_port, proxy_port, pairing_code, controller_name).await
}

/// 停止当前应用管理的任务和后台进程，并确认退出结果。
#[allow(dead_code)]
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn stop_local_service(
    state: tauri::State<'_, AppState>,
    metadata: tauri::State<'_, crate::app_state::MetadataState>,
) -> Result<u32, String> {
    crate::runtime::service_supervisor::stop_owned_runtime(&state, &metadata, false).await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn begin_runtime_maintenance(
    state: tauri::State<'_, AppState>,
    metadata: tauri::State<'_, crate::app_state::MetadataState>,
) -> Result<u32, String> {
    crate::runtime::service_supervisor::stop_owned_runtime(&state, &metadata, true).await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn runtime_maintenance_status() -> bool {
    crate::runtime::process_lifecycle::maintenance_active()
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn end_runtime_maintenance() -> Result<(), String> {
    crate::runtime::process_lifecycle::leave_maintenance()
}

#[allow(dead_code)]
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn stop_controller_node(
    state: tauri::State<'_, AppState>,
    controller_port: u16,
) -> Result<NodeRuntimeStatus, String> {
    let _ = set_local_controller_sharing_inner(&state, controller_port, false, None).await;
    let _stopping = crate::runtime::process_lifecycle::StopGuard::new();
    let _permit = crate::runtime::process_lifecycle::lifecycle_guard().await?;
    let mut runtime = state
        .node_runtime
        .lock()
        .map_err(|_| "Node runtime state is unavailable.".to_string())?;
    stop_managed_process(&mut runtime.controller)?;
    crate::controller_discovery::forget(controller_port);
    runtime.external_controller_url = None;
    runtime.external_controller_pid = None;
    runtime.external_controller_instance_id = None;
    runtime.lan_sharing_enabled = false;
    *state.local_controller_lease.lock().map_err(|_| "Controller lease state is unavailable")? = None;
    Ok(node_runtime_status_locked(&mut runtime, controller_port))
}

#[cfg(test)]
mod local_controller_pairing_tests {
    use super::*;
    use std::io::{Read, Write};

    fn fixture(status: &str, body: &str) -> (u16, std::thread::JoinHandle<String>) {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let response = format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let thread = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            socket.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
            let mut buffer = [0; 4096];
            let length = socket.read(&mut buffer).unwrap();
            socket.write_all(response.as_bytes()).unwrap();
            String::from_utf8_lossy(&buffer[..length]).to_string()
        });
        (port, thread)
    }

    #[tokio::test]
    async fn local_pairing_command_reads_fixed_loopback_endpoint_and_preserves_zeroes() {
        let (port, server) = fixture("200 OK", r#"{"ok":true,"pairingCode":"004271","controllerId":"controller-fixture","controllerName":"Local controller"}"#);
        let pairing = get_local_controller_pairing(port).await.unwrap();
        assert_eq!(pairing.pairing_code, "004271");
        assert_eq!(pairing.controller_id, "controller-fixture");
        let request = server.join().unwrap();
        assert!(request.starts_with("GET /v1/distributed/local-pairing HTTP/1.1"));
        assert!(request.to_ascii_lowercase().contains(&format!("host: 127.0.0.1:{port}")));
    }

    #[tokio::test]
    async fn local_pairing_command_explains_an_old_controller_without_the_endpoint() {
        let (port, server) = fixture("404 Not Found", r#"{"error":"not_found"}"#);
        let error = get_local_controller_pairing(port).await.unwrap_err();
        assert!(error.contains("不支持读取实际配对码"));
        server.join().unwrap();
        assert!(get_local_controller_pairing(0).await.unwrap_err().contains("1024"));
    }
}

#[cfg(all(test, feature = "desktop"))]
mod tests {
    use crate::service;

    #[test]
    fn controller_host_loopback_detection_covers_local_forms() {
        assert!(service::host_is_loopback("127.0.0.1"));
        assert!(service::host_is_loopback("127.1.2.3"));
        assert!(service::host_is_loopback("::1"));
        assert!(service::host_is_loopback("[::1]"));
        assert!(service::host_is_loopback("localhost"));
        assert!(service::host_is_loopback("LocalHost"));
        assert!(!service::host_is_loopback("192.168.1.20"));
        assert!(!service::host_is_loopback("controller.example.com"));
        assert!(service::server_url_is_loopback("http://127.0.0.1:8787"));
        assert!(!service::server_url_is_loopback("http://192.168.1.20:8787"));
    }
}
