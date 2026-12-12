use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::app_state::{
    cleanup_finished_node_processes, node_runtime_status_locked, stop_managed_workers, AppState,
    ManagedWorkerProcess, NodeRuntimeStatus,
};
use crate::commands::service::distributed_worker_http_client;
use crate::commands::service::measure_controller_channel;
use crate::core::{self, parse_panoids_from_config, JobConfig};
use crate::network;
use crate::runtime::service_supervisor::{
    resolve_controller_pairing_code, validate_pairing_code,
};
use crate::runtime::sidecars::{
    first_existing_file, worker_binary_candidates,
};
use crate::service;
use crate::service::normalize_server_url;

async fn ensure_local_download_worker(server_url: &str, config: &JobConfig) -> Result<(), String> {
    let port = reqwest::Url::parse(server_url).ok().and_then(|url| url.port_or_known_default()).ok_or("本机控制服务端口无效")?;
    let client = distributed_worker_http_client()?;
    let endpoint = format!("http://127.0.0.1:{port}/v1/distributed/local-worker/start");
    let body = serde_json::json!({
        "nodeName": "PanoOn Local Worker",
        "workers": config.workers.clamp(1, 128),
        "network": match config.proxy_url.as_deref() {
            Some(url) => serde_json::json!({"mode":"manual", "url":url}),
            None => serde_json::json!({"mode":"direct", "url":""}),
        },
    });
    let response = client.post(&endpoint).json(&body).send().await
        .map_err(|error| format!("启动本机贡献 Worker 失败：{error}"))?;
    if response.status().is_success() { return Ok(()); }
    let status = response.status();
    let details = response.text().await.unwrap_or_default();
    if status == reqwest::StatusCode::CONFLICT && serde_json::from_str::<Value>(&details).ok().is_some_and(|value| value["error"] == "worker_options_conflict") {
        // A shared local worker may already be downloading another task. Reuse
        // it without replacing its configuration or interrupting that task.
        client.post(&endpoint).json(&serde_json::json!({})).send().await
            .and_then(reqwest::Response::error_for_status).map_err(|error| format!("复用本机贡献 Worker 失败：{error}"))?;
        return Ok(());
    }
    Err(format!("启动本机贡献 Worker 失败（HTTP {status}）：{details}"))
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WorkerStorageValidation {
    pub(crate) path: String,
    pub(crate) exists: bool,
    pub(crate) is_dir: bool,
    pub(crate) writable: bool,
    pub(crate) mode: String,
    pub(crate) message: String,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StartWorkerNodeRequest {
    pub(crate) server_url: String,
    pub(crate) pairing_code: String,
    #[serde(default)]
    pub(crate) controller_id: Option<String>,
    pub(crate) node_name: String,
    pub(crate) workers: u32,
    pub(crate) proxy_port: Option<u16>,
    #[serde(default)]
    pub(crate) network: Option<network::NetworkConfig>,
    pub(crate) controller_port: u16,
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn pair_lan_controller(
    state: tauri::State<'_, AppState>,
    pairing_code: String,
    server_url: Option<String>,
    expected_controller_id: Option<String>,
    controller_port: Option<u16>,
) -> Result<crate::lan_pairing::PairingReport, String> {
    pair_lan_controller_inner(&state, &pairing_code, server_url.as_deref(), expected_controller_id.as_deref(), controller_port.unwrap_or(8787)).await
}

pub(crate) async fn pair_lan_controller_inner(
    state: &AppState, code: &str, server_url: Option<&str>, expected_id: Option<&str>, local_port: u16,
) -> Result<crate::lan_pairing::PairingReport, String> {
    let mut report = crate::lan_pairing::pair_controller(code, server_url, expected_id).await;
    if report.ok {
        if let Err(message) = validate_worker_role(state, &report, local_port).await {
            report.ok = false;
            report.message = message.clone();
            report.diagnostics.push(crate::lan_pairing::PairingDiagnostic { stage: "identity".into(), status: "failed".into(), message });
        }
    }
    Ok(report)
}

/// Compare durable controller identity, not the address: LAN IP and loopback
/// may both point at this application's controller. Separate app instances
/// have their own local service ports, so local multi-window testing still works.
pub(crate) async fn validate_worker_role(state: &AppState, report: &crate::lan_pairing::PairingReport, local_port: u16) -> Result<(), String> {
    let ports = {
        let mut runtime = state.node_runtime.lock().map_err(|_| "Node runtime state is unavailable.".to_string())?;
        cleanup_finished_node_processes(&mut runtime);
        if !runtime.workers.is_empty() { return Err("已经连接了一个主控，请先断开当前连接。".to_string()); }
        let mut ports = vec![local_port];
        if let Some(process) = &runtime.controller { ports.push(process.port); }
        if let Some(port) = runtime.external_controller_url.as_deref().and_then(|url| reqwest::Url::parse(url).ok()).and_then(|url| url.port_or_known_default()) { ports.push(port); }
        ports.sort_unstable(); ports.dedup(); ports
    };
    for port in ports {
        if let Ok(local) = crate::commands::service::get_local_controller_pairing(port).await {
            if !local.controller_id.is_empty() && local.controller_id == report.controller_id {
                return Err("这是本机开启的主控，不能连接自己。主控会自动参与下载，请在另一台设备输入配对码。".to_string());
            }
        }
        if crate::commands::service::read_node_runtime_status(state, port).await?.lan_sharing_enabled {
            return Err("本机正在开放局域网协作，请先关闭主控，再连接其他主控。".to_string());
        }
        if reqwest::Url::parse(&report.server_url).ok().is_some_and(|url| is_loopback_controller(&url) && url.port_or_known_default() == Some(port)) {
            return Err("不能把本机主控连接为 Worker。".to_string());
        }
    }
    Ok(())
}

fn is_loopback_controller(url: &reqwest::Url) -> bool {
    url.host_str().is_some_and(|host| host == "localhost" || host.trim_matches(['[', ']']).parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback()))
}

#[allow(dead_code)]
#[cfg_attr(feature = "desktop", tauri::command)]
pub(crate) async fn get_distributed_workers(server_url: String, pairing_code: Option<String>) -> Result<Value, String> {
    let server_url = normalize_server_url(&server_url);
    let client = distributed_worker_http_client()?;
    let mut request = client.get(format!("{server_url}/v1/distributed/workers"));
    if let Some(code) = pairing_code { request = request.header("x-panoon-pairing-code", validate_pairing_code(&code)?); }
    let response = request.send()
        .await
        .map_err(|error| format!("Distributed worker service is unavailable: {error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "Distributed worker service returned {}.",
            response.status()
        ));
    }
    response
        .json::<Value>()
        .await
        .map_err(|error| format!("Distributed worker response could not be read: {error}"))
}

#[allow(dead_code)]
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn get_distributed_job(server_url: String, job_id: String) -> Result<Value, String> {
    let job_id = job_id.trim();
    if !(4..=96).contains(&job_id.len())
        || !job_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        return Err("Distributed job id is invalid.".to_string());
    }
    let server_url = normalize_server_url(&server_url);
    crate::service::distributed_job_snapshot(&server_url, job_id, std::time::Duration::from_secs(6)).await
}

#[allow(dead_code)]
#[cfg_attr(feature = "desktop", tauri::command)]
pub(crate) async fn get_distributed_jobs(server_url: String, limit: Option<u32>, pairing_code: Option<String>) -> Result<Value, String> {
    let server_url = normalize_server_url(&server_url);
    let limit = limit.unwrap_or(20).clamp(1, 50);
    let mut request = distributed_worker_http_client()?.get(format!("{server_url}/v1/distributed/jobs?limit={limit}"));
    if let Some(code) = pairing_code { request = request.header("x-panoon-pairing-code", validate_pairing_code(&code)?); }
    let response = request.send()
        .await
        .map_err(|error| format!("Distributed job service is unavailable: {error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "Distributed job service returned {}.",
            response.status()
        ));
    }
    response
        .json::<Value>()
        .await
        .map_err(|error| format!("Distributed job response could not be read: {error}"))
}

#[allow(dead_code)]
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn cancel_distributed_job(server_url: String, job_id: String) -> Result<Value, String> {
    let job_id = job_id.trim();
    if !(4..=96).contains(&job_id.len())
        || !job_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        return Err("Distributed job id is invalid.".to_string());
    }
    let server_url = normalize_server_url(&server_url);
    let response = distributed_worker_http_client()?
        .post(format!("{server_url}/v1/distributed/jobs/{job_id}/cancel"))
        .send()
        .await
        .map_err(|error| format!("Distributed job service is unavailable: {error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "Distributed job service returned {}.",
            response.status()
        ));
    }
    response
        .json::<Value>()
        .await
        .map_err(|error| format!("Distributed job response could not be read: {error}"))
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub(crate) async fn create_session_distributed_download(
    config: JobConfig,
    server_url: String,
    name: Option<String>,
    pairing_code: Option<String>,
    node_count: Option<u32>,
) -> Result<String, String> {
    let server_url = normalize_server_url(&server_url);
    let controller = reqwest::Url::parse(&server_url).map_err(|error| format!("控制服务地址无效：{error}"))?;
    if !is_loopback_controller(&controller) { return Err("下载任务只能由本机创建；配对仅开放流量贡献。".to_string()); }
    let _ = pairing_code;
    let pairing_code: Option<String> = None;
    if !matches!(config.provider.as_str(), "google" | "mapillary") {
        return Err("下载任务的数据来源无效".to_string());
    }
    if config.mapillary.bbox.is_some() {
        return Err("session 下载需要使用已经保存的影像清单".to_string());
    }
    core::validate_download_source(&config).map_err(|error| format!("{error:#}"))?;
    let parsed = parse_panoids_from_config(&config).map_err(|error| error.to_string())?;
    if parsed.panoids.is_empty() { return Err("当前结果没有可下载的影像".to_string()); }
    let panoids = parsed.panoids;
    ensure_local_download_worker(&server_url, &config).await?;
    let payload = serde_json::json!({
            "provider": config.provider,
            "mapillary": {"imageSize": config.mapillary.image_size, "imageSubdir": config.mapillary.image_subdir},
            "outputMode": "upload-back", "namingTemplate": config.naming_template,
            "image": {"sourceSizeMode": config.source_size_mode, "zoom": config.zoom, "width": config.resize_width, "height": config.resize_height,
                "jpegQuality": config.jpeg_quality, "saveDepthMaps": config.save_depth_maps,
                "saveDepthMapMetadata": config.save_depth_map_metadata,
                "overwrite": config.overwrite, "metadataRetries": config.metadata_retries,
                "tileRetries": config.tile_retries, "timeoutSecs": config.request_timeout_secs}
    });
    let mut body = serde_json::json!({
        "options": {"storageMode": "upload-back", "outputDir": config.output_dir, "overwrite": config.overwrite},
    });
    // S3：调用方（活动页后续接线）传入任务名时随 options 带上；服务端负责 trim/控制字符/长度校验。
    if let Some(name) = name.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
        body["options"]["name"] = serde_json::json!(name.chars().take(120).collect::<String>());
    }
    let mut tasks = Vec::with_capacity(panoids.len());
    if let Some(path) = &config.mapillary.metadata_file {
        let mut remaining: HashSet<String> = panoids.into_iter().collect();
        core::mapillary::visit_metadata(Path::new(path), |raw| {
            let id = raw["id"].as_str().map(str::to_owned)
                .or_else(|| raw["id"].as_u64().map(|id| id.to_string())).unwrap();
            if remaining.remove(&id) {
                if core::mapillary::existing_output(&config, Path::new(&config.output_dir), &id, &raw)?.is_none() {
                    let mut item = payload.clone();
                    item["panoid"] = serde_json::json!(id);
                    item["mapillary"]["metadata"] = raw;
                    tasks.push(serde_json::json!({"payload": item}));
                }
            }
            Ok(())
        }).map_err(|error| format!("{error:#}"))?;
        if !remaining.is_empty() { return Err(format!("下载元信息缺少 {} 条待下载记录", remaining.len())); }
    } else {
        for id in &panoids {
            let mut payload = payload.clone();
            payload["panoid"] = serde_json::json!(id);
            let raw = core::mapillary::session_metadata(&config, id).map_err(|error| format!("{error:#}"))?
                .ok_or_else(|| format!("Mapillary metadata：影像 {id} 缺少 session 元信息来源"))?;
            if core::mapillary::existing_output(&config, Path::new(&config.output_dir), id, &raw)
                .map_err(|error| format!("{error:#}"))?.is_some() {
                continue;
            }
            payload["mapillary"]["metadata"] = raw;
            tasks.push(serde_json::json!({"payload": payload}));
        }
    }
    if tasks.is_empty() { return Err("当前清单中的影像均已下载，请刷新下载记录".to_string()); }
    body["tasks"] = serde_json::json!(tasks);
    let input_file_id = service::upload_distributed_input(&server_url, &body, pairing_code.as_deref()).await?;
    let mut options = body["options"].clone();
    options["nodeCount"] = serde_json::json!(node_count.unwrap_or(4).clamp(1, 128));
    let job = service::create_distributed_job(&server_url, serde_json::json!({ "inputFileId": input_file_id, "options": options }), pairing_code.as_deref()).await?;
    job["jobId"].as_str().map(str::to_owned).ok_or_else(|| "控制服务没有返回下载任务编号".to_string())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn resolve_network_proxy(config: network::NetworkConfig) -> Result<Value, String> {
    let proxy_url = network::resolve_proxy(&config).map_err(|error| format!("{error:#}"))?;
    Ok(serde_json::json!({ "proxyUrl": proxy_url, "mode": config.mode }))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn check_network_connections(config: network::NetworkConfig) -> Result<Value, String> {
    network::check_connections(&config).await.map_err(|error| format!("{error:#}"))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn cancel_session_distributed_download(
    server_url: String,
    job_id: String,
    pairing_code: Option<String>,
) -> Result<Value, String> {
    if !(4..=96).contains(&job_id.len()) || !job_id.bytes().all(|value| value.is_ascii_alphanumeric() || matches!(value, b'_' | b'-')) {
        return Err("下载任务编号无效".to_string());
    }
    let server_url = normalize_server_url(&server_url);
    let controller = reqwest::Url::parse(&server_url).map_err(|error| format!("控制服务地址无效：{error}"))?;
    let pairing_code = resolve_controller_pairing_code(
        controller.host_str().unwrap_or(""),
        pairing_code.as_deref(),
    )?;
    service::cancel_distributed_job(&server_url, &job_id, pairing_code.as_deref()).await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn set_distributed_job_paused(server_url: String, job_id: String, paused: bool, pairing_code: Option<String>) -> Result<Value, String> {
    let server_url = normalize_server_url(&server_url);
    let controller = reqwest::Url::parse(&server_url).map_err(|error| format!("控制服务地址无效：{error}"))?;
    let pairing_code = resolve_controller_pairing_code(controller.host_str().unwrap_or(""), pairing_code.as_deref())?;
    service::set_distributed_job_paused(&server_url, &job_id, paused, pairing_code.as_deref()).await
}

fn distributed_worker_control_endpoint(
    server_url: &str,
    node_id: &str,
    paused: bool,
) -> Result<String, String> {
    let node_id = node_id.trim();
    let suffix = node_id.strip_prefix("node_").unwrap_or_default();
    if !(3..=80).contains(&suffix.len())
        || !suffix
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        return Err("Distributed worker node id is invalid.".to_string());
    }
    let action = if paused { "pause" } else { "resume" };
    Ok(format!(
        "{}/v1/distributed/workers/{node_id}/{action}",
        normalize_server_url(server_url)
    ))
}

#[allow(dead_code)]
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn set_distributed_worker_paused(
    state: tauri::State<'_, AppState>,
    server_url: String,
    node_id: String,
    paused: bool,
    pairing_code: Option<String>,
) -> Result<Value, String> {
    set_distributed_worker_paused_inner(&state, server_url, node_id, paused, pairing_code).await
}

pub(crate) async fn set_distributed_worker_paused_inner(
    state: &AppState, server_url: String, node_id: String, paused: bool, _pairing_code: Option<String>,
) -> Result<Value, String> {
    let server_url = normalize_server_url(&server_url);
    let endpoint = distributed_worker_control_endpoint(&server_url, &node_id, paused)?;
    let controller = reqwest::Url::parse(&server_url).map_err(|error| format!("控制服务地址无效：{error}"))?;
    let token = {
        let runtime = state.node_runtime.lock().map_err(|_| "Node runtime state is unavailable.".to_string())?;
        if let Some(worker) = runtime.workers.iter().find(|worker| worker.node_id == node_id) {
            let report = worker.status_file.as_ref().and_then(|path| {
                if fs::metadata(path).ok()?.len() > 65536 { return None; }
                serde_json::from_slice::<Value>(&fs::read(path).ok()?).ok()
            }).ok_or("节点尚未完成连接，请稍后重试。")?;
            if report["nodeId"] != node_id || report["controllerId"] != worker.controller_id
                || report["serverUrl"].as_str().map(normalize_server_url).as_deref() != Some(server_url.as_str()) {
                return Err("节点身份与当前主控不一致，请重新连接。".to_string());
            }
            Some(report["nodeToken"].as_str().filter(|value| !value.is_empty() && value.len() <= 256)
                .ok_or("节点尚未完成注册，请稍后重试。")?.to_string())
        } else if is_loopback_controller(&controller) { None }
        else { return Err("只能暂停或继续本机正在贡献的节点。".to_string()); }
    };
    let mut request = distributed_worker_http_client()?.post(endpoint).json(&serde_json::json!({}));
    if let Some(token) = token { request = request.header("x-panoon-node-token", token); }
    let response = request.send().await.map_err(|error| format!("更新节点状态失败：{error}"))?;
    if !response.status().is_success() { return Err(format!("更新节点状态失败（HTTP {}）。", response.status())); }
    response.json().await.map_err(|error| format!("节点状态响应无效：{error}"))
}

#[allow(dead_code)]
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn start_worker_node(
    state: tauri::State<'_, AppState>,
    request: StartWorkerNodeRequest,
) -> Result<Value, String> {
    start_worker_node_inner(&state, request).await
}

pub(crate) async fn start_worker_node_inner(state: &AppState, request: StartWorkerNodeRequest) -> Result<Value, String> {
    let _permit = crate::runtime::process_lifecycle::start_guard().await?;
    let pairing_code = validate_pairing_code(&request.pairing_code)?;
    let handshake = crate::lan_pairing::pair_controller(&pairing_code, Some(&request.server_url), request.controller_id.as_deref()).await;
    if !handshake.ok { return Err(handshake.message); }
    validate_worker_role(state, &handshake, request.controller_port).await?;
    let server_url = handshake.server_url;
    let node_name = request.node_name.trim();
    if node_name.is_empty() || node_name.len() > 80 {
        return Err("Node name must contain 1-80 characters.".to_string());
    }
    let network_config = request.network.clone().unwrap_or_else(|| match request.proxy_port {
        Some(port) => network::NetworkConfig { mode: "manual".to_string(), url: format!("http://127.0.0.1:{port}") },
        None => network::NetworkConfig { mode: "auto".to_string(), url: String::new() },
    });
    let proxy_url = network::resolve_proxy(&network_config).map_err(|error| format!("{error:#}"))?;
    let worker_binary = first_existing_file(worker_binary_candidates(), "PanoOn Worker runtime")?;
    crate::runtime::sidecars::validate_worker_runtime(&worker_binary).await?;
    // Pairing is authoritative. An optional speed sample must never turn a
    // working connection into a failure on a slow or busy wireless network.
    let measurement = tokio::time::timeout(std::time::Duration::from_secs(2),
        measure_controller_channel(server_url.clone(), pairing_code.clone())).await.ok().and_then(Result::ok)
        .unwrap_or(crate::commands::service::ChannelMeasurement {
            ok: false, controller_name: handshake.controller_name.clone(), protocol_version: handshake.protocol_version.clone(),
            latency_ms: handshake.latency_ms, bytes_per_second: 0, megabits_per_second: 0.0, probe_bytes: 0,
        });
    let workers = request.workers.clamp(1, 128);
    let stop_signal = crate::runtime::process_lifecycle::runtime_directory()?.join(format!("worker-stop-{}.signal", Uuid::new_v4()));
    #[cfg(feature = "desktop")]
    let node_id = crate::device_identity::worker_device_id()?;
    #[cfg(not(feature = "desktop"))]
    let node_id = format!("node_{}", Uuid::new_v4().simple());
    let status_file = crate::runtime::process_lifecycle::runtime_directory()?.join(format!("worker-status-{}.json", Uuid::new_v4()));
    let mut command = Command::new(&worker_binary);
    command
        .arg("run")
        .arg("--server")
        .arg(&server_url)
        .arg("--pairing-code")
        .arg(&pairing_code)
        .arg("--stop-file")
        .arg(&stop_signal)
        .arg("--node-id")
        .arg(&node_id)
        .arg("--status-file")
        .arg(&status_file)
        .arg("--name")
        .arg(node_name)
        .arg("--workers")
        .arg(workers.to_string())
        .arg("--interval-ms")
        .arg("1000")
        .arg("--max-tasks")
        .arg("0")
        .arg("--real")
        .arg("--proxy-mode")
        .arg(if proxy_url.is_some() { "manual" } else { "direct" })
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if !handshake.controller_id.is_empty() { command.arg("--controller-id").arg(&handshake.controller_id); }
    if let Some(url) = &proxy_url { command.arg("--proxy-url").arg(url); }
    #[cfg(feature = "desktop")]
    if let Ok(identity) = crate::device_identity::identity() {
        command
            .env("PANOON_WORKER_DEVICE_ID", identity.device_id)
            .env("PANOON_WORKER_DEVICE_FINGERPRINT", identity.fingerprint)
            .env("PANOON_WORKER_DEVICE_PUBLIC_KEY", identity.public_key)
            .env("PANOON_WORKER_DEVICE_PRIVATE_KEY", identity.private_key);
    }
    let child = crate::runtime::process_lifecycle::spawn(&mut command, "worker")?;
    let command_preview = format!(
        "{} run --server \"{}\" --pairing-code \"{}\" --name \"{}\" --workers {} --real --proxy-mode {}",
        worker_binary.to_string_lossy(),
        server_url,
        "[redacted]",
        node_name,
        workers,
        network_config.mode,
    );
    let status = {
        let mut runtime = state
            .node_runtime
            .lock()
            .map_err(|_| "Node runtime state is unavailable.".to_string())?;
        stop_managed_workers(&mut runtime.workers, Some(&server_url))?;
        runtime.workers.push(ManagedWorkerProcess {
            child,
            started_at_millis: Utc::now().timestamp_millis(),
            command: command_preview,
            server_url,
            node_name: node_name.to_string(),
            node_id,
            stop_signal: Some(stop_signal),
            status_file: Some(status_file),
            controller_id: handshake.controller_id,
        });
        node_runtime_status_locked(&mut runtime, request.controller_port)
    };
    Ok(serde_json::json!({ "runtime": status, "channel": measurement }))
}

#[allow(dead_code)]
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn stop_worker_node(
    state: tauri::State<'_, AppState>,
    controller_port: u16,
    server_url: Option<String>,
) -> Result<NodeRuntimeStatus, String> {
    let _stopping = crate::runtime::process_lifecycle::StopGuard::new();
    let _permit = crate::runtime::process_lifecycle::lifecycle_guard().await?;
    let target = server_url
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(normalize_server_url);
    let mut runtime = state
        .node_runtime
        .lock()
        .map_err(|_| "Node runtime state is unavailable.".to_string())?;
    stop_managed_workers(&mut runtime.workers, target.as_deref())?;
    Ok(node_runtime_status_locked(&mut runtime, controller_port))
}

#[allow(dead_code)]
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn validate_worker_storage_path(
    path: String,
    mode: String,
) -> Result<WorkerStorageValidation, String> {
    let mode = mode.trim().to_string();
    if mode == "upload-back" {
        return Ok(WorkerStorageValidation {
            path: path.trim().to_string(),
            exists: true,
            is_dir: true,
            writable: true,
            mode,
            message: "Upload-back mode uses worker temp storage and controller-owned final writes."
                .to_string(),
        });
    }

    let raw_path = path.trim();
    if raw_path.is_empty() {
        return Ok(WorkerStorageValidation {
            path: String::new(),
            exists: false,
            is_dir: false,
            writable: false,
            mode,
            message: "Choose a shared folder that each worker can write to.".to_string(),
        });
    }

    let target = PathBuf::from(raw_path);
    let exists = target.exists();
    let is_dir = target.is_dir();
    if !exists || !is_dir {
        return Ok(WorkerStorageValidation {
            path: target.to_string_lossy().to_string(),
            exists,
            is_dir,
            writable: false,
            mode,
            message: "Shared folder does not exist or is not a directory.".to_string(),
        });
    }

    let probe = target.join(format!(".panoon-worker-write-test-{}", Uuid::new_v4()));
    let write_result = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&probe)
        .and_then(|mut file| file.write_all(b"panoon-worker-storage-test"));
    let writable = write_result.is_ok();
    let _ = fs::remove_file(&probe);
    Ok(WorkerStorageValidation {
        path: target.to_string_lossy().to_string(),
        exists,
        is_dir,
        writable,
        mode,
        message: if writable {
            "Shared folder is writable from this machine.".to_string()
        } else {
            "Shared folder exists, but PanoOn could not write a probe file.".to_string()
        },
    })
}

#[cfg(all(test, feature = "desktop"))]
mod tests {
    use super::*;
    use std::time::Duration;

    fn source_slice<'a>(source: &'a str, start: &str, end: &str) -> &'a str {
        let start_index = source
            .find(start)
            .unwrap_or_else(|| panic!("source marker not found: {start}"));
        let rest = &source[start_index..];
        let end_index = rest
            .find(end)
            .unwrap_or_else(|| panic!("source end marker not found: {end}"));
        &rest[..end_index]
    }

    #[test]
    fn distributed_worker_control_endpoint_is_fixed_and_validated() {
        assert_eq!(
            distributed_worker_control_endpoint("http://127.0.0.1:8787/", "node_alpha-1", true)
                .unwrap(),
            "http://127.0.0.1:8787/v1/distributed/workers/node_alpha-1/pause"
        );
        assert_eq!(
            distributed_worker_control_endpoint("http://controller.local", "node_alpha-1", false)
                .unwrap(),
            "http://controller.local/v1/distributed/workers/node_alpha-1/resume"
        );
        for invalid in ["worker_1", "node_../jobs", "node_a/b", "node_", ""] {
            assert!(
                distributed_worker_control_endpoint("http://127.0.0.1:8787", invalid, true)
                    .is_err()
            );
        }
    }

    #[tokio::test]
    async fn distributed_worker_pause_command_posts_to_controller() {
        use std::{io::Read, net::TcpListener, thread};

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut request = Vec::new();
            let mut buffer = [0_u8; 2048];
            loop {
                let read = stream.read(&mut buffer).unwrap();
                if read == 0 {
                    break;
                }
                request.extend_from_slice(&buffer[..read]);
                if request.windows(4).any(|window| window == b"\r\n\r\n") {
                    break;
                }
            }
            let response_body = r#"{"changed":true,"worker":{"nodeId":"node_alpha-1","state":"paused","pauseRequested":true},"controller":{"action":"pause-worker","retryAfterMillis":250},"serverTimeMillis":1}"#;
            write!(
                stream,
                "HTTP/1.1 202 Accepted\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                response_body.len(),
                response_body
            )
            .unwrap();
            String::from_utf8(request).unwrap()
        });

        let response = set_distributed_worker_paused_inner(
            &AppState::default(),
            format!("http://{address}"),
            "node_alpha-1".to_string(),
            true,
            None,
        )
        .await
        .unwrap();
        assert_eq!(response["changed"], true);
        assert_eq!(response["worker"]["state"], "paused");
        let request = server.join().unwrap();
        assert!(request.starts_with("POST /v1/distributed/workers/node_alpha-1/pause HTTP/1.1"));
        assert!(
            !request.to_ascii_lowercase().contains("x-panoon-pairing-code"),
            "code-free loopback pauses must not send a pairing header: {request}"
        );
    }

    #[tokio::test]
    async fn distributed_worker_pause_sends_the_pairing_code_header_only_when_provided() {
        use std::{io::Read, net::TcpListener};

        fn spawn_capture_server() -> (u16, std::thread::JoinHandle<String>) {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let handle = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut request = Vec::new();
                let mut buffer = [0_u8; 4096];
                loop {
                    let read = stream.read(&mut buffer).unwrap();
                    if read == 0 {
                        break;
                    }
                    request.extend_from_slice(&buffer[..read]);
                    if request.windows(4).any(|window| window == b"\r\n\r\n") {
                        break;
                    }
                }
                let response_body = r#"{"changed":true,"worker":{"nodeId":"node_alpha-1","state":"paused","pauseRequested":true}}"#;
                write!(
                    stream,
                    "HTTP/1.1 202 Accepted\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                    response_body.len(),
                    response_body
                )
                .unwrap();
                String::from_utf8(request).unwrap()
            });
            (address.port(), handle)
        }

        let (port, server) = spawn_capture_server();
        let snapshot = service::set_distributed_worker_paused(
            &format!("http://127.0.0.1:{port}"),
            "node_alpha-1",
            true,
            Some("PAIR-1234"),
        )
        .await
        .unwrap();
        assert_eq!(snapshot["worker"]["state"], "paused");
        let request = server.join().unwrap().to_ascii_lowercase();
        assert!(request.starts_with("post /v1/distributed/workers/node_alpha-1/pause"));
        assert!(
            request.contains("x-panoon-pairing-code: pair-1234"),
            "a provided pairing code must be sent as the worker control header: {request}"
        );

        let (port, server) = spawn_capture_server();
        service::set_distributed_worker_paused(
            &format!("http://127.0.0.1:{port}"),
            "node_alpha-1",
            false,
            None,
        )
        .await
        .unwrap();
        let anonymous = server.join().unwrap().to_ascii_lowercase();
        assert!(anonymous.starts_with("post /v1/distributed/workers/node_alpha-1/resume"));
        assert!(
            !anonymous.contains("x-panoon-pairing-code"),
            "code-free loopback calls must not send a pairing header: {anonymous}"
        );
    }

    #[tokio::test]
    async fn distributed_job_creation_sends_the_pairing_code_header_only_when_provided() {
        fn spawn_capture_server() -> (u16, std::thread::JoinHandle<String>) {
            use std::{io::Read, net::TcpListener};

            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            let handle = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                stream
                    .set_read_timeout(Some(Duration::from_secs(5)))
                    .unwrap();
                let mut request = Vec::new();
                let mut buffer = [0_u8; 4096];
                loop {
                    let read = stream.read(&mut buffer).unwrap();
                    if read == 0 {
                        break;
                    }
                    request.extend_from_slice(&buffer[..read]);
                    let Some(header_end) =
                        request.windows(4).position(|window| window == b"\r\n\r\n")
                    else {
                        continue;
                    };
                    let head = String::from_utf8_lossy(&request[..header_end]).to_ascii_lowercase();
                    let content_length = head
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length:"))
                        .and_then(|value| value.trim().parse::<usize>().ok())
                        .unwrap_or(0);
                    if request.len() >= header_end + 4 + content_length {
                        break;
                    }
                }
                let response_body = r#"{"jobId":"dist_header_1","state":"queued"}"#;
                write!(
                    stream,
                    "HTTP/1.1 201 Created\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                    response_body.len(),
                    response_body
                )
                .unwrap();
                String::from_utf8(request).unwrap()
            });
            (address.port(), handle)
        }

        let (port, server) = spawn_capture_server();
        let snapshot = service::create_distributed_job(
            &format!("http://127.0.0.1:{port}"),
            serde_json::json!({"options": {}}),
            Some("PAIR-1234"),
        )
        .await
        .unwrap();
        assert_eq!(snapshot["jobId"], "dist_header_1");
        let request = server.join().unwrap().to_ascii_lowercase();
        assert!(
            request.contains("x-panoon-pairing-code: pair-1234"),
            "a provided pairing code must be sent as the controller header: {request}"
        );

        let (port, server) = spawn_capture_server();
        service::create_distributed_job(
            &format!("http://127.0.0.1:{port}"),
            serde_json::json!({"options": {}}),
            None,
        )
        .await
        .unwrap();
        let anonymous = server.join().unwrap().to_ascii_lowercase();
        assert!(
            !anonymous.contains("x-panoon-pairing-code"),
            "code-free loopback calls must not send a pairing header: {anonymous}"
        );
    }

    #[test]
    fn worker_storage_validation_accepts_upload_back_without_shared_path() {
        let result =
            validate_worker_storage_path(String::new(), "upload-back".to_string()).unwrap();
        assert!(result.writable);
        assert_eq!(result.mode, "upload-back");
    }

    #[test]
    fn worker_storage_validation_reports_empty_shared_folder() {
        let result =
            validate_worker_storage_path(String::new(), "shared-folder".to_string()).unwrap();
        assert!(!result.writable);
        assert!(!result.exists);
    }
#[test]
fn starting_one_role_never_stops_the_other_role() {
    // 检查两个启动入口中的角色引用。
    let controller_start = source_slice(
        include_str!("../runtime/service_supervisor.rs"),
        "async fn ensure_service_process",
        "pub(crate) async fn stop_owned_runtime",
    );
    assert!(
        !controller_start.contains("runtime.worker"),
        "starting a controller must not stop a running Worker (R2: roles coexist)"
    );
    let worker_start =
        source_slice(include_str!("worker.rs"), "async fn start_worker_node", "fn stop_worker_node");
    assert!(
        !worker_start.contains("runtime.controller"),
        "starting a Worker must not stop a running controller (R2: roles coexist)"
    );
}

}
