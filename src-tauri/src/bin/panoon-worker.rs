use std::{
    collections::VecDeque,
    env,
    fs,
    path::PathBuf,
    process::Command,
    sync::{
        atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use anyhow::{anyhow, Context};
use clap::{Parser, Subcommand};
use panoon_lib::core::{
    download_panoid_task, loopback_proxy_url, JobConfig, ManifestRow, PanoidDownloadClients,
};
use reqwest::Client;
use serde::{Deserialize, Serialize};

#[path = "../bin_worker/transfer_plan.rs"]
mod transfer_plan;
#[path = "../bin_worker/pairing_helper.rs"]
mod pairing_helper;

const WORKER_VERSION: &str = env!("CARGO_PKG_VERSION");
const WORKER_PROTOCOL_VERSION: &str = "p3.2";
const CHANNEL_PROBE_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Parser)]
#[command(name = "panoon-worker", version, about = "PanoOn LAN worker node")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Serve the controller's private p4 pairing protocol over standard I/O.
    #[command(hide = true)]
    PairingHelper,
    /// Execute the private p4 client pairing exchange.
    #[command(hide = true)]
    PairP4 {
        origin: reqwest::Url,
        node_id: String,
    },
    /// Register with an authenticated p4 controller using credentials from standard input.
    #[command(hide = true)]
    RegisterP4 {
        origin: reqwest::Url,
        node_id: String,
    },
    /// Send executor status to a pinned p4 controller.
    #[command(hide = true)]
    HeartbeatP4 {
        origin: reqwest::Url,
        node_id: String,
    },
    /// Fetch a group lease and its input from the pinned p4 controller.
    #[command(hide = true)]
    LeaseP4 {
        origin: reqwest::Url,
        node_id: String,
    },
    /// Acknowledge a p4 task start or report its result.
    #[command(hide = true)]
    TaskP4 {
        origin: reqwest::Url,
        node_id: String,
        task_id: String,
        #[arg(value_parser = ["start", "result"])]
        operation: String,
    },
    /// Upload a file produced by a p4 task to the pinned controller.
    #[command(hide = true)]
    UploadP4 {
        origin: reqwest::Url,
        node_id: String,
        task_id: String,
    },
    /// Run one p4 group from a pinned controller as an already registered executor.
    RunP4Group {
        origin: reqwest::Url,
        node_id: String,
    },
    /// List p4 controllers reachable over LAN discovery.
    DiscoverP4 {
        #[arg(long, default_value = "239.255.78.79:48787")]
        target: std::net::SocketAddrV4,
    },
    /// Find a p4 controller at a configured rendezvous relay.
    LookupP4 {
        #[arg(long)]
        relay: reqwest::Url,
        rendezvous_id: String,
    },
    /// Pair, register and contribute to a p4 controller. Read pairing details as JSON from stdin.
    RunP4 {
        origin: reqwest::Url,
        node_id: String,
    },
    /// Execute a controller-supplied acquisition plan from standard input.
    #[command(hide = true)]
    ExecutePlan {
        #[arg(long)]
        stream: bool,
    },
    /// Import verified images from an existing download index.
    #[command(hide = true)]
    ImportIndexedImages,
    /// 核验已登记的下载文件并更新索引。
    VerifyDownloadIndex {
        #[arg(long)]
        output_dir: PathBuf,
    },
    /// Run this machine as the controller. The controller owns task output paths and final writes.
    Controller {
        #[arg(long, default_value_t = 8787)]
        port: u16,
        #[arg(long, default_value = "PANOON-DEV-PAIR")]
        pairing_code: String,
        #[arg(long, default_value = "node")]
        node: String,
        #[arg(long, value_name = "SERVER.JS")]
        service_script: String,
    },
    Register {
        #[arg(long)]
        server: String,
        #[arg(long)]
        pairing_code: String,
        #[arg(long, default_value = "PanoOn Worker")]
        name: String,
        #[arg(long, default_value_t = 8)]
        workers: u32,
    },
    Run {
        #[arg(long, default_value = "")]
        server: String,
        #[arg(long)]
        pairing_code: String,
        #[arg(long, default_value = "PanoOn Worker")]
        name: String,
        #[arg(long, default_value_t = 8)]
        workers: u32,
        #[arg(long, default_value_t = 1000)]
        interval_ms: u64,
        #[arg(long, default_value_t = 0)]
        max_tasks: u32,
        #[arg(long, default_value_t = false)]
        real: bool,
        /// 本机 HTTP 代理端口。
        #[arg(long, value_name = "PORT")]
        proxy_port: Option<u16>,
        #[arg(long, default_value = "auto", value_parser = ["auto", "manual", "direct"])]
        proxy_mode: String,
        #[arg(long, default_value = "")]
        proxy_url: String,
        /// Optional local temporary cache root. Final files are always written by the controller.
        #[arg(long, default_value = "", alias = "output")]
        temp_dir: String,
        /// Desktop-owned signal file for graceful contribution shutdown.
        #[arg(long, default_value = "")]
        stop_file: String,
        #[arg(long, default_value = "")]
        controller_id: String,
        #[arg(long, default_value = "")]
        node_id: String,
        /// Private runtime status consumed by the desktop owner.
        #[arg(long, default_value = "")]
        status_file: String,
    },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct RegisterRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    node_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    node_token: Option<String>,
    diagnostics: serde_json::Value,
    providers: Vec<String>,
    features: Vec<String>,
    pairing_code: String,
    name: String,
    version: String,
    protocol_version: String,
    state: String,
    capacity: WorkerCapacity,
    metrics: WorkerMetrics,
    proxy_route: String,
}

/// The controller handshake is deliberately a separate request from worker
/// registration.  It lets a worker distinguish a bad pairing code or an
/// incompatible protocol from a transient LAN failure before it creates a
/// worker identity/token.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ConnectRequest {
    pairing_code: String,
    client_nonce: String,
    version: String,
    protocol_version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    expected_controller_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConnectResponse {
    #[serde(default)]
    controller: Option<ControllerInfo>,
    #[serde(default)]
    handshake: Option<HandshakeInfo>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ControllerInfo {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    protocol_version: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HandshakeInfo {
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    client_nonce: Option<String>,
}

fn worker_proxy_route() -> String {
    std::env::var("PANOON_WORKER_PROXY_ROUTE")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .map(|value| value.chars().take(16).collect())
        .unwrap_or_else(|| "unknown".to_string())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct HeartbeatRequest {
    version: String,
    protocol_version: String,
    state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    current: Option<WorkerCurrent>,
    metrics: WorkerMetrics,
    proxy_route: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct TaskResultRequest {
    lease_id: Option<String>,
    status: String,
    bytes_written: u64,
    output_path: String,
    artifacts: Vec<String>,
    error: String,
    started_at_millis: u64,
    finished_at_millis: u64,
    metrics: WorkerMetrics,
    row: Option<ManifestRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkerCapacity {
    max_workers: u32,
    max_bytes_per_second: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct WorkerMetrics {
    bytes_per_second: u64,
    images_per_minute: f64,
    success: u64,
    failed: u64,
    last_heartbeat_millis: u64,
    #[serde(default)]
    total_bytes: u64,
    #[serde(default)]
    downloaded_bytes: u64,
    #[serde(default)]
    uploaded_bytes: u64,
    #[serde(default)]
    download_bytes_per_second: u64,
    #[serde(default)]
    upload_bytes_per_second: u64,
}

#[derive(Clone)]
struct WorkerMetricsTracker {
    metrics: Arc<Mutex<WorkerMetrics>>,
    bytes_written: Arc<AtomicU64>,
    downloaded_bytes: Arc<AtomicU64>,
    uploaded_bytes: Arc<AtomicU64>,
    started_at: Arc<Instant>,
    // Rolling 60s samples of (time, successes, bytes) so reported rates track
    // actual disk throughput instead of the lifetime average.
    samples: Arc<Mutex<VecDeque<(Instant, u64, u64)>>>,
    traffic_samples: Arc<Mutex<VecDeque<(Instant, u64, u64)>>>,
}

impl Default for WorkerMetricsTracker {
    fn default() -> Self {
        Self {
            metrics: Arc::new(Mutex::new(WorkerMetrics::default())),
            bytes_written: Arc::new(AtomicU64::new(0)),
            downloaded_bytes: Arc::new(AtomicU64::new(0)),
            uploaded_bytes: Arc::new(AtomicU64::new(0)),
            started_at: Arc::new(Instant::now()),
            samples: Arc::new(Mutex::new(VecDeque::new())),
            traffic_samples: Arc::new(Mutex::new(VecDeque::new())),
        }
    }
}

impl WorkerMetricsTracker {
    fn record_upload_bytes(&self, bytes: u64) {
        self.uploaded_bytes.fetch_add(bytes, Ordering::Relaxed);
    }

    fn record_success(&self, bytes_written: u64) {
        self.bytes_written
            .fetch_add(bytes_written, Ordering::Relaxed);
        let mut metrics = self.metrics.lock().unwrap();
        metrics.success += 1;
        self.update_rates(&mut metrics);
    }

    fn record_failure(&self) {
        let mut metrics = self.metrics.lock().unwrap();
        metrics.failed += 1;
        self.update_rates(&mut metrics);
    }

    fn update_rates(&self, metrics: &mut WorkerMetrics) {
        let now = Instant::now();
        let bytes = self.bytes_written.load(Ordering::Relaxed);
        {
            let mut samples = self.samples.lock().unwrap();
            if samples.back().is_none_or(|sample| now.duration_since(sample.0) >= Duration::from_millis(100)) {
                samples.push_back((now, metrics.success, bytes));
            }
            while samples.len() > 2 && (now - samples.front().unwrap().0).as_secs_f64() > 60.0 {
                samples.pop_front();
            }
            if samples.len() >= 2 {
                let (first_at, first_success, first_bytes) = *samples.front().unwrap();
                let (last_at, last_success, last_bytes) = *samples.back().unwrap();
                let seconds = (last_at - first_at).as_secs_f64();
                if seconds >= 0.5 {
                    metrics.bytes_per_second =
                        (last_bytes.saturating_sub(first_bytes) as f64 / seconds) as u64;
                    metrics.images_per_minute =
                        (last_success.saturating_sub(first_success) as f64 / seconds) * 60.0;
                    return;
                }
            }
        }
        let elapsed = self.started_at.elapsed().as_secs_f64().max(0.001);
        metrics.bytes_per_second = (bytes as f64 / elapsed) as u64;
        metrics.images_per_minute = metrics.success as f64 * 60.0 / elapsed;
    }

    fn snapshot(&self) -> WorkerMetrics {
        let mut metrics = self.metrics.lock().unwrap();
        self.update_rates(&mut metrics);
        metrics.total_bytes = self.bytes_written.load(Ordering::Relaxed);
        metrics.downloaded_bytes = self.downloaded_bytes.load(Ordering::Relaxed);
        metrics.uploaded_bytes = self.uploaded_bytes.load(Ordering::Relaxed);
        let now = Instant::now();
        let mut samples = self.traffic_samples.lock().unwrap();
        // Multiple lanes share one tracker. Sample at most ten times a second
        // instead of growing the window with each lane's heartbeat.
        if samples.back().is_none_or(|sample| now.duration_since(sample.0) >= Duration::from_millis(100)) {
            samples.push_back((now, metrics.downloaded_bytes, metrics.uploaded_bytes));
        }
        while samples.len() > 2 && now.duration_since(samples.front().unwrap().0) > Duration::from_secs(5) { samples.pop_front(); }
        if let (Some(first), Some(last)) = (samples.front(), samples.back()) {
            let elapsed = last.0.duration_since(first.0).as_secs_f64();
            if elapsed >= 0.1 {
                metrics.download_bytes_per_second = (last.1.saturating_sub(first.1) as f64 / elapsed) as u64;
                metrics.upload_bytes_per_second = (last.2.saturating_sub(first.2) as f64 / elapsed) as u64;
            }
        }
        metrics.clone()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkerCurrent {
    job_id: String,
    task_id: String,
    panoid: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegisterResponse {
    node_id: String,
    node_token: String,
    endpoints: WorkerEndpoints,
    compatibility: Compatibility,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkerEndpoints {
    heartbeat: String,
    lease: String,
    result: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Compatibility {
    #[serde(default)]
    grouped_inputs: bool,
    protocol_version: String,
    compatible: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HeartbeatResponse {
    controller: ControllerDirective,
    #[serde(default)]
    controllers: Vec<ControllerDirective>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ControllerDirective {
    action: String,
    #[serde(default)]
    job_id: Option<String>,
    #[serde(default)]
    task_id: Option<String>,
    #[serde(default)]
    retry_after_millis: Option<u64>,
}

impl ControllerDirective {
    fn cancels(&self, current: &WorkerCurrent) -> bool {
        self.action == "cancel-current-task"
            && self.job_id.as_deref() == Some(current.job_id.as_str())
            && self.task_id.as_deref() == Some(current.task_id.as_str())
    }

    fn pauses(&self) -> bool {
        matches!(
            self.action.as_str(),
            "pause-worker" | "finish-current-then-pause"
        )
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LeaseResponse {
    task: Option<WorkerTask>,
    retry_after_millis: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkerTask {
    #[serde(default)]
    lease_id: Option<String>,
    task_id: String,
    job_id: String,
    #[serde(rename = "type")]
    task_type: String,
    payload: WorkerTaskPayload,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkerTaskPayload {
    #[serde(default = "panoon_lib::core::default_provider")]
    provider: String,
    #[serde(default)]
    mapillary: panoon_lib::core::MapillaryOptions,
    panoid: String,
    #[serde(default)]
    output_mode: String,
    #[serde(default)]
    output_dir: String,
    #[serde(default)]
    naming_template: String,
    #[serde(default)]
    image: WorkerTaskImage,
    #[serde(default)]
    network: Option<WorkerTaskNetwork>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WorkerTaskNetwork {
    mode: String,
    #[serde(default)]
    url: String,
    #[serde(default)]
    no_proxy: Option<String>,
}

fn task_uses_default_google_proxy(task: &WorkerTask) -> bool {
    task.payload.provider == "google" && task.payload.network.as_ref().is_none_or(|network| network.mode == "auto")
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct WorkerTaskImage {
    #[serde(default = "panoon_lib::core::default_source_size_mode")]
    source_size_mode: String,
    zoom: Option<u8>,
    #[serde(default, deserialize_with = "nullable_dimension")]
    width: Option<Option<u32>>,
    #[serde(default, deserialize_with = "nullable_dimension")]
    height: Option<Option<u32>>,
    jpeg_quality: Option<u8>,
    save_depth_maps: Option<bool>,
    save_depth_map_metadata: Option<bool>,
    #[serde(default)]
    panorama_metadata: Option<panoon_lib::core::PanoramaMetadataOptions>,
    overwrite: Option<bool>,
    metadata_retries: Option<u32>,
    tile_retries: Option<u32>,
    timeout_secs: Option<u64>,
}

fn nullable_dimension<'de, D>(deserializer: D) -> Result<Option<Option<u32>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<u32>::deserialize(deserializer).map(Some)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UploadArtifactResponse {
    artifact: UploadedArtifact,
}

#[derive(Debug)]
struct UploadedArtifact {
    path: String,
}

impl<'de> Deserialize<'de> for UploadedArtifact {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        #[derive(Deserialize)]
        struct Receipt {
            path: Option<String>,
            name: Option<String>,
        }
        let receipt = Receipt::deserialize(deserializer)?;
        // LAN controllers acknowledge an upload by its relative name rather
        // than disclosing the controller's absolute output path. Older
        // controllers still return only path.
        let path = receipt.path.filter(|value| !value.trim().is_empty())
            .or_else(|| receipt.name.filter(|value| !value.trim().is_empty()))
            .ok_or_else(|| serde::de::Error::custom("artifact receipt is missing both path and name"))?;
        Ok(Self { path })
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();
    let logger = match panoon_lib::observability::initialize("worker") {
        Ok(logger) => logger,
        Err(error) => { eprintln!("PanoOn LOG_INITIALIZATION_FAILED: {}", panoon_lib::observability::redaction::text(&error.to_string())); std::process::exit(74); }
    };
    let result = run_cli(cli).await;
    let result = panoon_lib::observability::observe("worker", serde_json::json!({}), result);
    let closed = logger.close();
    if let Err(error) = result { eprintln!("{}", panoon_lib::observability::event::render_error(error)); std::process::exit(1); }
    if let Err(error) = closed { eprintln!("PanoOn LOG_CLOSE_FAILED: {}", panoon_lib::observability::redaction::text(&error.to_string())); std::process::exit(74); }
    Ok(())
}

async fn run_cli(cli: Cli) -> anyhow::Result<()> {
    match cli.command {
        Commands::PairingHelper => pairing_helper::run()?,
        Commands::PairP4 { origin, node_id } => pairing_helper::join(origin, &node_id).await?,
        Commands::RegisterP4 { origin, node_id } => pairing_helper::register(origin, &node_id).await?,
        Commands::HeartbeatP4 { origin, node_id } => pairing_helper::heartbeat(origin, &node_id).await?,
        Commands::LeaseP4 { origin, node_id } => pairing_helper::lease(origin, &node_id).await?,
        Commands::TaskP4 { origin, node_id, task_id, operation } => {
            pairing_helper::task(origin, &node_id, &task_id, &operation).await?
        }
        Commands::UploadP4 { origin, node_id, task_id } => {
            pairing_helper::upload(origin, &node_id, &task_id).await?
        }
        Commands::RunP4Group { origin, node_id } => pairing_helper::run_group(origin, &node_id).await?,
        Commands::DiscoverP4 { target } => pairing_helper::discover(target).await?,
        Commands::LookupP4 { relay, rendezvous_id } => pairing_helper::lookup(relay, &rendezvous_id).await?,
        Commands::RunP4 { origin, node_id } => pairing_helper::run_p4(origin, &node_id).await?,
        Commands::ExecutePlan { stream } => transfer_plan::execute(stream).await?,
        Commands::ImportIndexedImages => transfer_plan::import_indexed_images()?,
        Commands::VerifyDownloadIndex { output_dir } => {
            if !output_dir.is_absolute() || !panoon_lib::core::DownloadIndex::path(&output_dir).is_file() {
                anyhow::bail!("--output-dir 需要指定包含下载索引的绝对输出目录");
            }
            let report = panoon_lib::core::DownloadIndex::open(&output_dir)?.verify_assets()?;
            println!("{}", serde_json::to_string(&report)?);
        }
        Commands::Controller {
            port,
            pairing_code,
            node,
            service_script,
        } => {
            panoon_lib::observability::redaction::register_secret(&pairing_code);
            run_controller(port, &pairing_code, &node, &service_script)?;
        }
        Commands::Register {
            server,
            pairing_code,
            name,
            workers,
        } => {
            panoon_lib::observability::redaction::register_secret(&pairing_code);
            let client = worker_http_client()?;
            let channel_bytes_per_second = measure_channel_speed(&client, &server).await;
            let registered = register_worker(
                &client,
                &server,
                &pairing_code,
                &name,
                workers,
                channel_bytes_per_second,
                None,
            )
            .await?;
            println!(
                "registered node={} protocol={} compatible={} channel={}",
                registered.node_id,
                registered.compatibility.protocol_version,
                registered.compatibility.compatible.unwrap_or(false),
                format_channel_speed(channel_bytes_per_second),
            );
        }
        Commands::Run {
            server,
            pairing_code,
            name,
            workers,
            interval_ms,
            max_tasks,
            real,
            proxy_port,
            proxy_mode,
            proxy_url,
            temp_dir,
            stop_file,
            controller_id,
            node_id,
            status_file,
        } => {
            let node_id = if node_id.is_empty() {
                std::env::var("PANOON_WORKER_DEVICE_ID").unwrap_or_else(|_| format!("node_{}", uuid::Uuid::new_v4().simple()))
            } else { node_id };
            anyhow::ensure!(node_id.starts_with("node_") && (8..=85).contains(&node_id.len()) && node_id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-')), "invalid worker node id");
            std::env::set_var("PANOON_WORKER_NODE_ID", &node_id);
            if !status_file.trim().is_empty() { std::env::set_var("PANOON_WORKER_STATUS_FILE", status_file.trim()); }
            run_worker(
                &server,
                &pairing_code,
                &name,
                workers,
                interval_ms,
                max_tasks,
                real,
                proxy_port,
                &proxy_mode,
                &proxy_url,
                &temp_dir,
                &stop_file,
                &controller_id,
            )
            .await?;
        }
    }
    Ok(())
}

fn run_controller(
    port: u16,
    pairing_code: &str,
    node: &str,
    service_script: &str,
) -> anyhow::Result<()> {
    if port < 1024 {
        return Err(anyhow!("controller port must be between 1024 and 65535"));
    }
    if pairing_code.trim().is_empty() {
        return Err(anyhow!("pairing code must not be empty"));
    }
    let script = PathBuf::from(service_script);
    if !script.is_file() {
        return Err(anyhow!(
            "controller service script does not exist: {}",
            script.display()
        ));
    }
    println!(
        "PanoOn controller starting on 0.0.0.0:{port}; workers upload artifacts back to this host"
    );
    let status = Command::new(node)
        .envs(panoon_lib::observability::global()?.child_environment())
        .arg(&script)
        .env("PORT", port.to_string())
        .env("PANOON_WORKER_PAIRING_CODE", pairing_code.trim())
        .status()
        .with_context(|| format!("failed to start controller with {node}"))?;
    if !status.success() {
        return Err(anyhow!("controller service exited with {status}"));
    }
    // A service that exits cleanly without ever serving is the signature of a broken
    // launcher (for example, a symlinked-entry guard bug). Surface it as a visible
    // failure instead of a silent success that launchers treat as “Succeeded”.
    Err(anyhow!(
        "controller service exited cleanly without serving port {port}; check that --service-script really starts the local service"
    ))
}

async fn run_worker(
    server: &str,
    pairing_code: &str,
    name: &str,
    workers: u32,
    interval_ms: u64,
    max_tasks: u32,
    real: bool,
    proxy_port: Option<u16>,
    proxy_mode: &str,
    explicit_proxy_url: &str,
    output: &str,
    stop_file: &str,
    expected_controller_id: &str,
) -> anyhow::Result<()> {
    panoon_lib::observability::redaction::register_secret(pairing_code);
    let network = if let Some(port) = proxy_port {
        panoon_lib::network::NetworkConfig { mode: "manual".to_string(), url: loopback_proxy_url(port)? }
    } else { panoon_lib::network::NetworkConfig { mode: proxy_mode.to_string(), url: explicit_proxy_url.to_string() } };
    let proxy_url = panoon_lib::network::resolve_proxy(&network)?;
    // A worker no longer exits when its per-user proxy loses internet: the connectivity probe
    // below flips `online`, lanes stop leasing while it is false (while still heartbeating, so
    // the controller keeps the node connected) and resume on their own once it is reachable.
    let online = Arc::new(AtomicBool::new(proxy_url.is_none()));
    let client = worker_http_client()?;
    let parallelism = workers.clamp(1, 128);
    let metrics = WorkerMetricsTracker::default();
    let task_quota = Arc::new(AtomicU32::new(0));
    let cancel = Arc::new(AtomicBool::new(false));
    install_cancel_handler(Arc::clone(&cancel));
    if !stop_file.trim().is_empty() {
        let path = PathBuf::from(stop_file.trim());
        let stopping = Arc::clone(&cancel);
        tokio::spawn(async move {
            while !stopping.load(Ordering::SeqCst) {
                if tokio::fs::try_exists(&path).await.unwrap_or(false) {
                    stopping.store(true, Ordering::SeqCst);
                    return;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        });
    }
    if let Some(url) = proxy_url.clone() {
        tokio::spawn(proxy_health_loop(
            url,
            Arc::clone(&online),
            Arc::clone(&cancel),
        ));
    }

    let download_clients = Arc::new(PanoidDownloadClients::default());
    let mut current_server = server.to_string();
    let mut controller_id: Option<String> = (!expected_controller_id.trim().is_empty()).then(|| expected_controller_id.trim().to_string());
    // Preserve the credential across network interruptions so registration cannot
    // accidentally claim another worker's live identity.
    let mut node_token: Option<String> = None;
    let mut failures = 0_u32;
    write_worker_status(&current_server, controller_id.as_deref(), None, "connecting", "");
    while !cancel.load(Ordering::SeqCst) {
        let handshake = match connect_controller(&client, &current_server, pairing_code, controller_id.as_deref()).await {
            Ok(handshake) => handshake,
            Err(error) => {
                let reason = format!("{error:#}");
                if permanent_connection_error(&error) {
                    write_worker_status(&current_server, controller_id.as_deref(), None, "failed", &reason);
                    return Err(error);
                }
                write_worker_status(&current_server, controller_id.as_deref(), node_token.as_deref(), "reconnecting", &reason);
                eprintln!("controller connection retry: {error}");
                if let Ok(found) = panoon_lib::lan_pairing::discover_controller_with_relay(pairing_code, controller_id.as_deref()).await {
                    current_server = found.server_url;
                }
                failures = failures.saturating_add(1);
                sleep_until_retry(&cancel, failures).await;
                continue;
            }
        };
        if controller_id.is_none() { controller_id = handshake.controller.as_ref().and_then(|controller| controller.id.clone()); }
        let channel_bytes_per_second = tokio::time::timeout(Duration::from_secs(2), measure_channel_speed(&client, &current_server)).await.ok().flatten();
        let registered = match register_worker(&client, &current_server, pairing_code, name, parallelism, channel_bytes_per_second, node_token.as_deref()).await {
            Ok(registered) => registered,
            Err(error) if permanent_connection_error(&error) => {
                write_worker_status(&current_server, controller_id.as_deref(), None, "failed", &format!("{error:#}"));
                return Err(error);
            },
            Err(error) => {
                write_worker_status(&current_server, controller_id.as_deref(), node_token.as_deref(), "reconnecting", &format!("{error:#}"));
                eprintln!("worker registration retry: {error}");
                failures = failures.saturating_add(1);
                sleep_until_retry(&cancel, failures).await;
                continue;
            }
        };
        node_token = Some(registered.node_token.clone());
        if real && !registered.compatibility.grouped_inputs { return Err(anyhow!("主控版本不支持分组输入文件，请更新主控程序")); }
        println!("worker {} connected to {} with {} concurrent task slot(s), channel {}", registered.node_id,
            handshake.controller.as_ref().and_then(|controller| controller.name.as_deref()).unwrap_or("PanoOn Controller"),
            parallelism, format_channel_speed(channel_bytes_per_second));
        failures = 0;
        write_worker_status(&current_server, controller_id.as_deref(), node_token.as_deref(), "connected", "");
        let session_cancel = Arc::new(AtomicBool::new(false));
        let mut lanes = tokio::task::JoinSet::new();
    let group_queue = Arc::new(tokio::sync::Mutex::new(VecDeque::<WorkerTask>::new()));
    let mut lane_counter: u32 = 0;
    macro_rules! spawn_lane {
        ($id:expr) => {
            lanes.spawn(run_worker_lane(
                $id,
                client.clone(),
                current_server.clone(),
                registered.clone(),
                interval_ms,
                max_tasks,
                real,
                output.to_string(),
                proxy_url.clone(),
                metrics.clone(),
                Arc::clone(&task_quota),
                Arc::clone(&session_cancel),
                Arc::clone(&online),
                Arc::clone(&group_queue),
                Arc::clone(&download_clients),
            ));
        };
    }
    for _ in 0..parallelism {
        lane_counter += 1;
        spawn_lane!(lane_counter);
    }

        let mut reconnect = false;
        let mut reconnect_reason = String::new();
        while !lanes.is_empty() {
            tokio::select! {
                joined = lanes.join_next() => match joined {
                    Some(Ok(Ok(()))) => {},
                    Some(Ok(Err(error))) => {
                        reconnect_reason = format!("{error:#}");
                        eprintln!("worker session interrupted: {reconnect_reason}");
                        reconnect = true;
                        break;
                    },
                    Some(Err(error)) => {
                        reconnect_reason = format!("worker lane interrupted: {error}");
                        eprintln!("{reconnect_reason}");
                        reconnect = true;
                        break;
                    },
                    None => break,
                },
                _ = tokio::time::sleep(Duration::from_millis(100)) => {
                    if cancel.load(Ordering::SeqCst) { break; }
                }
            }
        }
        session_cancel.store(true, Ordering::SeqCst);
        write_worker_status(&current_server, controller_id.as_deref(), node_token.as_deref(), if cancel.load(Ordering::SeqCst) { "stopping" } else { "reconnecting" }, &reconnect_reason);
        // All in-flight download monitors see the cancellation before any
        // lease is released. A late upload cannot commit against a new lease.
        let draining = async { while lanes.join_next().await.is_some() {} };
        if tokio::time::timeout(Duration::from_secs(3), draining).await.is_err() {
            lanes.abort_all();
            while lanes.join_next().await.is_some() {}
        }
        let _ = leave_worker(&client, &current_server, &registered).await;
        if !reconnect || cancel.load(Ordering::SeqCst) { break; }
        if let Ok(found) = panoon_lib::lan_pairing::discover_controller_with_relay(pairing_code, controller_id.as_deref()).await {
            current_server = found.server_url;
        }
        sleep_until_retry(&cancel, 1).await;
    }
    write_worker_status(&current_server, controller_id.as_deref(), None, "stopped", "");
    Ok(())
}

fn write_worker_status(server: &str, controller_id: Option<&str>, node_token: Option<&str>, state: &str, error: &str) {
    let Ok(path) = std::env::var("PANOON_WORKER_STATUS_FILE") else { return; };
    if path.is_empty() { return; }
    let path = PathBuf::from(path);
    let temporary = path.with_extension("part");
    let status = serde_json::json!({"serverUrl": server, "controllerId": controller_id,
        "nodeId": std::env::var("PANOON_WORKER_NODE_ID").unwrap_or_default(), "connectionState": state,
        // This status file is read only by the owning desktop process. Its
        // credential must never be forwarded into public runtime snapshots.
        "nodeToken": node_token,
        "lastError": error, "lastSeenMillis": chrono::Utc::now().timestamp_millis()});
    let result = (|| -> anyhow::Result<()> {
        if let Some(parent) = path.parent() { fs::create_dir_all(parent)?; }
        fs::write(&temporary, serde_json::to_vec(&status)?)?;
        fs::rename(&temporary, &path)?;
        Ok(())
    })();
    if let Err(error) = result { eprintln!("could not update desktop worker status: {error}"); }
}

async fn sleep_until_retry(cancel: &AtomicBool, attempt: u32) {
    let millis = (500_u64.saturating_mul(1_u64 << attempt.min(5))).min(15_000);
    let _ = tokio::time::timeout(Duration::from_millis(millis), async {
        while !cancel.load(Ordering::SeqCst) { tokio::time::sleep(Duration::from_millis(100)).await; }
    }).await;
}

/// Periodically checks whether the per-user download proxy still has internet access.
/// While it does not, the worker stays registered and keeps heartbeating; lanes stop leasing.
async fn proxy_health_loop(proxy_url: String, online: Arc<AtomicBool>, cancel: Arc<AtomicBool>) {
    let probe_client = reqwest::Proxy::all(&proxy_url)
        .context("invalid download proxy URL")
        .and_then(|proxy| {
            Client::builder()
                .proxy(proxy)
                .connect_timeout(Duration::from_secs(8))
                .timeout(Duration::from_secs(12))
                .build()
                .context("failed to build the connectivity probe client")
        });
    let probe_client = match probe_client {
        Ok(client) => client,
        Err(error) => {
            eprintln!("connectivity probe disabled ({error}); treating the proxy as always online");
            online.store(true, Ordering::SeqCst);
            return;
        }
    };
    let mut announced = None;
    while !cancel.load(Ordering::SeqCst) {
        let reachable = probe_client
            .get("https://www.google.com/generate_204")
            .send()
            .await
            .map(|response| response.status().is_success())
            .unwrap_or(false);
        if announced != Some(reachable) {
            if reachable {
                println!("proxy preflight passed: {proxy_url}");
                println!("download proxy {proxy_url} is reachable - leasing tasks");
            } else {
                eprintln!(
                    "download proxy {proxy_url} has no internet - pausing task leasing (worker keeps the connection)"
                );
            }
            announced = Some(reachable);
        }
        online.store(reachable, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_secs(20)).await;
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_worker_lane(
    lane_id: u32,
    client: Client,
    server: String,
    registered: RegisterResponse,
    interval_ms: u64,
    max_tasks: u32,
    real: bool,
    output: String,
    proxy_url: Option<String>,
    metrics: WorkerMetricsTracker,
    task_quota: Arc<AtomicU32>,
    process_cancel: Arc<AtomicBool>,
    online: Arc<AtomicBool>,
    group_queue: Arc<tokio::sync::Mutex<VecDeque<WorkerTask>>>,
    download_clients: Arc<PanoidDownloadClients>,
) -> anyhow::Result<()> {
    let mut consecutive_failures = 0_u32;
    loop {
        if process_cancel.load(Ordering::SeqCst) {
            return Ok(());
        }

        let heartbeat = match send_heartbeat(
            &client,
            &server,
            &registered,
            "idle",
            None,
            &metrics.snapshot(),
        )
        .await
        {
            Ok(response) => { consecutive_failures = 0; response },
            Err(error) => {
                consecutive_failures += 1;
                if consecutive_failures >= 3 || permanent_connection_error(&error) || error.to_string().contains("invalid_worker_token") || error.to_string().contains("worker_not_found") || error.to_string().contains("worker_left") {
                    return Err(error.context("controller connection lost; rediscover and register again"));
                }
                eprintln!("worker lane {lane_id} heartbeat retry: {error}");
                tokio::time::sleep(Duration::from_millis(interval_ms.clamp(250, 5_000))).await;
                continue;
            }
        };
        if heartbeat.controller.pauses() {
            tokio::time::sleep(Duration::from_millis(
                heartbeat
                    .controller
                    .retry_after_millis
                    .unwrap_or(interval_ms)
                    .clamp(100, 5_000),
            ))
            .await;
            continue;
        }
        let Some(reservation) = TaskQuotaReservation::reserve(Arc::clone(&task_quota), max_tasks) else {
            return Ok(());
        };

        let default_proxy_online = online.load(Ordering::SeqCst);
        let lease_result = if real { pull_group_task(&client, &server, &registered, &group_queue, &output, default_proxy_online).await }
            else { pull_lease(&client, &server, &registered, default_proxy_online).await };
        let lease = match lease_result {
            Ok(lease) => lease,
            Err(error) => {
                eprintln!("worker lane {lane_id} lease retry: {error}");
                return Err(error.context("worker lease connection lost"));
            }
        };
        let Some(task) = lease.task else {
            drop(reservation);
            tokio::time::sleep(Duration::from_millis(
                lease.retry_after_millis.unwrap_or(interval_ms).max(100),
            ))
            .await;
            continue;
        };

        let current = WorkerCurrent {
            job_id: task.job_id.clone(),
            task_id: task.task_id.clone(),
            panoid: task.payload.panoid.clone(),
        };
        let heartbeat = match send_heartbeat(
            &client,
            &server,
            &registered,
            "running",
            Some(current.clone()),
            &metrics.snapshot(),
        )
        .await
        {
            Ok(response) => response,
            Err(error) => {
                drop(reservation);
                eprintln!(
                    "worker lane {lane_id} could not confirm task {}: {error}",
                    task.task_id
                );
                tokio::time::sleep(Duration::from_millis(interval_ms.clamp(250, 5_000))).await;
                continue;
            }
        };
        if heartbeat_cancels(&heartbeat, &current) {
            continue;
        }

        let task_cancel = Arc::new(AtomicBool::new(false));
        let monitor = monitor_controller_cancellation(
            client.clone(),
            server.clone(),
            registered.clone(),
            current,
            metrics.clone(),
            Arc::clone(&process_cancel),
            Arc::clone(&task_cancel),
            interval_ms,
        );
        let completion = async {
            let submitted = if real {
                match complete_real_task(
                    &client,
                    &download_clients,
                    &server,
                    &registered,
                    &task,
                    &output,
                    proxy_url.as_deref(),
                    &metrics,
                    task_cancel.as_ref(),
                )
                .await
                {
                    Ok(submitted) => submitted,
                    Err(error) => {
                        metrics.record_failure();
                        eprintln!(
                            "real task {} could not be finalized; it will be retried: {error}",
                            task.task_id
                        );
                        false
                    }
                }
            } else {
                complete_mock_task(&client, &server, &registered, &task, &metrics).await?;
                true
            };
            Ok::<bool, anyhow::Error>(submitted)
        };
        tokio::pin!(monitor, completion);
        // Keep the monitor in the lane's scope. Losing its error would renew a
        // cancelled, started lease if the controller recovered before the next
        // idle heartbeat. Returning here forces leave + fresh registration.
        let submitted = tokio::select! {
            biased;
            monitored = &mut monitor => {
                monitored.context("controller connection lost during task; register again")?;
                completion.await?
            },
            completed = &mut completion => completed?,
        };
        if !submitted {
            continue;
        }
        reservation.commit();
        println!(
            "completed {} lane={} task={} type={} panoid={}",
            if real { "real" } else { "mock" },
            lane_id,
            task.task_id,
            task.task_type,
            task.payload.panoid
        );
    }
}

/// A reservation becomes a completed-task count only after a confirmed result.
/// Aborting a lane or dropping a reconnect session refunds in-flight attempts.
struct TaskQuotaReservation {
    task_quota: Arc<AtomicU32>,
    refundable: bool,
}

impl TaskQuotaReservation {
    fn reserve(task_quota: Arc<AtomicU32>, max_tasks: u32) -> Option<Self> {
        // A compare-and-swap loop instead of fetch_update, which newer Rust
        // deprecates; this builds without warnings on every toolchain.
        let reserved = max_tasks == 0 || {
            let mut current = task_quota.load(Ordering::SeqCst);
            loop {
                if current >= max_tasks { break false; }
                match task_quota.compare_exchange_weak(current, current + 1, Ordering::SeqCst, Ordering::SeqCst) {
                    Ok(_) => break true,
                    Err(actual) => current = actual,
                }
            }
        };
        reserved.then(|| Self { task_quota, refundable: max_tasks > 0 })
    }

    fn commit(mut self) {
        self.refundable = false;
    }
}

impl Drop for TaskQuotaReservation {
    fn drop(&mut self) {
        if self.refundable {
            self.task_quota.fetch_sub(1, Ordering::SeqCst);
        }
    }
}

fn worker_http_client() -> anyhow::Result<Client> {
    Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(120))
        .build()
        .context("failed to build LAN worker HTTP client")
}

fn permanent_connection_error(error: &anyhow::Error) -> bool {
    let text = format!("{error:#}");
    ["invalid_pairing_code", "pairing_code_required", "incompatible_worker_version", "controller_identity_changed", "worker_identity_in_use"]
        .iter().any(|code| text.contains(code))
}

async fn connect_controller(client: &Client, server: &str, pairing_code: &str, expected_id: Option<&str>) -> anyhow::Result<ConnectResponse> {
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let response = client.post(endpoint(server, "/v1/distributed/connect"))
        .timeout(Duration::from_secs(6))
        .json(&ConnectRequest { pairing_code: pairing_code.to_string(), client_nonce: nonce.clone(),
            version: WORKER_VERSION.to_string(), protocol_version: WORKER_PROTOCOL_VERSION.to_string(),
            expected_controller_id: expected_id.map(str::to_string) })
        .send().await.context("controller handshake timed out or could not connect")?;
    let result: ConnectResponse = parse_json_response(response).await?;
    verify_controller_handshake(&result, &nonce, expected_id)?;
    Ok(result)
}

fn verify_controller_handshake(result: &ConnectResponse, nonce: &str, expected_id: Option<&str>) -> anyhow::Result<()> {
    let actual_id = result.controller.as_ref().and_then(|controller| controller.id.as_deref()).filter(|id| !id.is_empty());
    if let Some(expected) = expected_id {
        anyhow::ensure!(actual_id == Some(expected), "controller_identity_changed");
    }
    // Identified controllers implement the nonce handshake. Legacy controllers
    // without an identity may omit it, but any supplied handshake must validate.
    if actual_id.is_some() || result.handshake.is_some() {
        let handshake = result.handshake.as_ref().context("controller handshake response does not match this connection attempt")?;
        anyhow::ensure!(handshake.status.as_deref() == Some("accepted") && handshake.client_nonce.as_deref() == Some(nonce),
            "controller handshake response does not match this connection attempt");
    }
    if let Some(controller) = &result.controller {
        anyhow::ensure!(controller.protocol_version.as_deref().is_none_or(|protocol| protocol == WORKER_PROTOCOL_VERSION), "incompatible_worker_version");
    }
    Ok(())
}

async fn leave_worker(client: &Client, server: &str, registered: &RegisterResponse) -> anyhow::Result<()> {
    let response = client.post(endpoint(server, &format!("/v1/distributed/workers/{}/leave", registered.node_id)))
        .timeout(Duration::from_secs(1))
        .header("x-panoon-node-token", &registered.node_token)
        .json(&serde_json::json!({"reason":"worker-stopped"})).send().await?;
    ensure_success(response).await
}

async fn measure_channel_speed(client: &Client, server: &str) -> Option<u64> {
    let mut fastest = None;
    for sample in 0..2 {
        let started = Instant::now();
        let response = client
            .get(endpoint(
                server,
                &format!(
                    "/v1/distributed/channel-probe?bytes={CHANNEL_PROBE_BYTES}&sample={sample}"
                ),
            ))
            .timeout(Duration::from_secs(3))
            .send()
            .await
            .ok()?;
        if !response.status().is_success() {
            return None;
        }
        let received = response.bytes().await.ok()?.len() as u64;
        if received < 64 * 1024 {
            return None;
        }
        let elapsed = started.elapsed().as_secs_f64().max(0.001);
        let bytes_per_second = (received as f64 / elapsed) as u64;
        fastest = Some(fastest.unwrap_or(0).max(bytes_per_second));
    }
    fastest
}

fn format_channel_speed(bytes_per_second: Option<u64>) -> String {
    bytes_per_second
        .map(|value| format!("{:.1} Mbps", value as f64 * 8.0 / 1_000_000.0))
        .unwrap_or_else(|| "not measured".to_string())
}

async fn monitor_controller_cancellation(
    client: Client,
    server: String,
    registered: RegisterResponse,
    current: WorkerCurrent,
    metrics: WorkerMetricsTracker,
    process_cancel: Arc<AtomicBool>,
    task_cancel: Arc<AtomicBool>,
    interval_ms: u64,
) -> anyhow::Result<()> {
    let mut delay_millis = 0_u64;
    let mut failures = 0_u32;
    loop {
        if process_cancel.load(Ordering::SeqCst) {
            task_cancel.store(true, Ordering::SeqCst);
            return Ok(());
        }
        if delay_millis > 0 {
            let mut waited = 0_u64;
            while waited < delay_millis {
                let step = (delay_millis - waited).min(50);
                tokio::time::sleep(Duration::from_millis(step)).await;
                waited += step;
                if process_cancel.load(Ordering::SeqCst) {
                    task_cancel.store(true, Ordering::SeqCst);
                    return Ok(());
                }
            }
        }
        match send_heartbeat(
            &client,
            &server,
            &registered,
            "running",
            Some(current.clone()),
            &metrics.snapshot(),
        )
        .await
        {
            Ok(heartbeat) => {
                failures = 0;
                if heartbeat_cancels(&heartbeat, &current) {
                    task_cancel.store(true, Ordering::SeqCst);
                    return Ok(());
                }
                delay_millis = heartbeat
                    .controller
                    .retry_after_millis
                    .unwrap_or(interval_ms)
                    .clamp(100, 5_000);
            }
            Err(error) => {
                failures += 1;
                if failures >= 3 {
                    // The controller may have reassigned this lease. Stop the
                    // local attempt before it can submit a late result; the
                    // lane propagates this error to start a fresh registration.
                    task_cancel.store(true, Ordering::SeqCst);
                    return Err(error.context("controller heartbeat lost"));
                }
                eprintln!("worker heartbeat retry: {error}");
                delay_millis = interval_ms.clamp(250, 5_000);
            }
        }
    }
}

fn heartbeat_cancels(heartbeat: &HeartbeatResponse, current: &WorkerCurrent) -> bool {
    heartbeat.controller.cancels(current)
        || heartbeat
            .controllers
            .iter()
            .any(|directive| directive.cancels(current))
}

fn install_cancel_handler(cancel: Arc<AtomicBool>) {
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            cancel.store(true, Ordering::SeqCst);
        }
    });
}

async fn register_worker(
    client: &Client,
    server: &str,
    pairing_code: &str,
    name: &str,
    workers: u32,
    max_bytes_per_second: Option<u64>,
    node_token: Option<&str>,
) -> anyhow::Result<RegisterResponse> {
    let response = client
        .post(endpoint(server, "/v1/distributed/workers/register"))
        .timeout(Duration::from_secs(6))
        .json(&RegisterRequest {
            node_id: std::env::var("PANOON_WORKER_NODE_ID").ok().filter(|value| !value.is_empty()),
            node_token: node_token.map(str::to_owned),
            diagnostics: diagnostics_capability()?,
            providers: vec!["google".to_string(), "mapillary".to_string()],
            features: vec!["task-network-v1".to_string()],
            pairing_code: pairing_code.to_string(),
            name: name.to_string(),
            version: WORKER_VERSION.to_string(),
            protocol_version: WORKER_PROTOCOL_VERSION.to_string(),
            state: "idle".to_string(),
            capacity: WorkerCapacity {
                max_workers: workers.max(1),
                max_bytes_per_second,
            },
            metrics: WorkerMetrics::default(),
            proxy_route: worker_proxy_route(),
        })
        .send()
        .await
        .context("failed to register worker")?;
    let registered: RegisterResponse = parse_json_response(response).await?;
    panoon_lib::observability::redaction::register_secret(&registered.node_token);
    Ok(registered)
}

async fn send_heartbeat(
    client: &Client,
    server: &str,
    registered: &RegisterResponse,
    state: &str,
    current: Option<WorkerCurrent>,
    metrics: &WorkerMetrics,
) -> anyhow::Result<HeartbeatResponse> {
    let response = client
        .post(endpoint(server, &registered.endpoints.heartbeat))
        .timeout(Duration::from_secs(4))
        .header("x-panoon-node-token", &registered.node_token)
        .json(&HeartbeatRequest {
            version: WORKER_VERSION.to_string(),
            protocol_version: WORKER_PROTOCOL_VERSION.to_string(),
            state: state.to_string(),
            current,
            metrics: metrics.clone(),
            proxy_route: worker_proxy_route(),
        })
        .send()
        .await
        .context("failed to send worker heartbeat")?;
    let document: serde_json::Value = parse_json_response(response).await?;
    if let Some(requests) = document["diagnosticsRequests"].as_array() {
        for request in requests.iter().take(8) {
            let request = request.clone();
            let client = client.clone();
            let server = server.to_owned();
            let registered = registered.clone();
            tokio::spawn(async move {
                if let Err(error) = upload_task_diagnostics(&client, &server, &registered, &request).await {
                    let logger = panoon_lib::observability::global().expect("运行日志不可用");
                    logger.record("warn", "diagnostics.remote.failed", "远程诊断传输失败", serde_json::json!({"outcome": "unreachable"}),
                        serde_json::json!({}), Some(panoon_lib::observability::event::normalize_error(&error, "DIAGNOSTICS_REMOTE_FAILED", "worker"))).expect("无法保存远程诊断状态");
                }
            });
        }
    }
    serde_json::from_value(document).context("Worker heartbeat 响应格式无效")
}

fn diagnostics_capability() -> anyhow::Result<serde_json::Value> {
    let logger = panoon_lib::observability::global()?;
    Ok(serde_json::json!({"schemaVersion": 1, "hostId": logger.identity.host_id, "runId": logger.identity.run_id,
        "processInstanceId": logger.identity.process_instance_id}))
}

async fn upload_task_diagnostics(client: &Client, server: &str, registered: &RegisterResponse, request: &serde_json::Value) -> anyhow::Result<()> {
    static ACTIVE: std::sync::OnceLock<Mutex<std::collections::HashSet<String>>> = std::sync::OnceLock::new();
    let id = request["requestId"].as_str().context("诊断请求缺少 requestId")?;
    uuid::Uuid::parse_str(id)?;
    let task_id = request["taskId"].as_str().context("诊断请求缺少 taskId")?;
    let job_id = request["jobId"].as_str().context("诊断请求缺少 jobId")?;
    let active = ACTIVE.get_or_init(|| Mutex::new(std::collections::HashSet::new()));
    if !active.lock().unwrap().insert(id.to_owned()) { return Ok(()); }
    let result = async {
        let logger = panoon_lib::observability::global()?;
        let mut after = request["afterSequence"].as_u64().unwrap_or(0);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            let log = Arc::clone(&logger);
            let job = job_id.to_owned(); let task = task_id.to_owned();
            let mut page = tokio::task::spawn_blocking(move || panoon_lib::observability::remote::task_page(&log, &job, &task, after)).await??;
            page["requestId"] = serde_json::json!(id);
            page["leaseId"] = request["leaseId"].clone();
            let path = format!("/v1/distributed/workers/{}/tasks/{}/diagnostics", registered.node_id, encode_path_segment(task_id));
            let response = client.post(endpoint(server, &path)).header("x-panoon-node-token", &registered.node_token)
                .timeout(Duration::from_secs(3)).json(&page).send().await?;
            ensure_success(response).await?;
            if page["complete"] == true { return Ok(()); }
            let next = page["nextSequence"].as_u64().context("诊断分页缺少后续位置")?;
            anyhow::ensure!(next > after && tokio::time::Instant::now() < deadline, "远程诊断收集超过时间限制");
            after = next;
        }
    }.await;
    active.lock().unwrap().remove(id);
    result
}

async fn pull_lease(
    client: &Client,
    server: &str,
    registered: &RegisterResponse,
    default_proxy_online: bool,
) -> anyhow::Result<LeaseResponse> {
    let response = client
        .post(endpoint(server, &registered.endpoints.lease))
        .timeout(Duration::from_secs(6))
        .header("x-panoon-node-token", &registered.node_token)
        .json(&serde_json::json!({"defaultProxyOnline": default_proxy_online}))
        .send()
        .await
        .context("failed to pull worker task lease")?;
    parse_json_response(response).await
}

async fn pull_group_task(client: &Client, server: &str, registered: &RegisterResponse,
    queue: &tokio::sync::Mutex<VecDeque<WorkerTask>>, output: &str, default_proxy_online: bool) -> anyhow::Result<LeaseResponse> {
    let mut pending = queue.lock().await;
    if !pending.iter().any(|task| default_proxy_online || !task_uses_default_google_proxy(task)) {
        let path = format!("/v1/distributed/workers/{}/groups/lease", registered.node_id);
        let response = client.post(endpoint(server, &path)).timeout(Duration::from_secs(6)).header("x-panoon-node-token", &registered.node_token)
            .json(&serde_json::json!({"defaultProxyOnline": default_proxy_online})).send().await?;
        let document: serde_json::Value = parse_json_response(response).await?;
        if document["group"].is_null() { return Ok(LeaseResponse { task: None, retry_after_millis: Some(1000) }); }
        let input_path = document["group"]["inputPath"].as_str().context("分组文件缺少下载地址")?;
        let group_id = document["group"]["groupId"].as_str().context("分组缺少编号")?;
        if !group_id.chars().all(|value| value.is_ascii_hexdigit() || value == '-') { return Err(anyhow!("分组编号无效")); }
        let response = client.get(endpoint(server, input_path)).timeout(Duration::from_secs(30)).header("x-panoon-node-token", &registered.node_token).send().await?;
        let bytes = response.error_for_status()?.bytes().await?;
        let input: serde_json::Value = serde_json::from_slice(&bytes)?;
        let tasks: Vec<WorkerTask> = serde_json::from_value(input["tasks"].clone())?;
        let root = if output.is_empty() { env::current_dir()?.join(".panoon-worker-cache") } else { PathBuf::from(output) };
        let directory = root.join("groups").join(group_id);
        tokio::fs::create_dir_all(&directory).await?;
        tokio::fs::write(directory.join("input.json"), &bytes).await?;
        for task in tasks {
            if !pending.iter().any(|queued| queued.task_id == task.task_id) { pending.push_back(task); }
        }
    }
    loop {
        let task = pending.iter().position(|task| default_proxy_online || !task_uses_default_google_proxy(task))
            .and_then(|index| pending.remove(index));
        let Some(task) = task else {
            return Ok(LeaseResponse { task: None, retry_after_millis: Some(1000) });
        };
        drop(pending);
        let path = format!("/v1/distributed/workers/{}/tasks/{}/start", registered.node_id, task.task_id);
        let response = client.post(endpoint(server, &path)).timeout(Duration::from_secs(6)).header("x-panoon-node-token", &registered.node_token)
            .json(&serde_json::json!({ "leaseId": task.lease_id })).send().await?;
        if response.status() == reqwest::StatusCode::CONFLICT {
            pending = queue.lock().await;
            continue;
        }
        response.error_for_status()?;
        return Ok(LeaseResponse { task: Some(task), retry_after_millis: None });
    }
}

async fn complete_mock_task(
    client: &Client,
    server: &str,
    registered: &RegisterResponse,
    task: &WorkerTask,
    metrics: &WorkerMetricsTracker,
) -> anyhow::Result<()> {
    metrics.record_success(0);
    let metrics_snapshot = metrics.snapshot();
    let result_endpoint = registered
        .endpoints
        .result
        .replace("{taskId}", &task.task_id);
    let response = client
        .post(endpoint(server, &result_endpoint))
        .header("x-panoon-node-token", &registered.node_token)
        .json(&TaskResultRequest {
            lease_id: task.lease_id.clone(),
            status: "success".to_string(),
            bytes_written: 0,
            output_path: String::new(),
            artifacts: Vec::new(),
            error: String::new(),
            started_at_millis: 0,
            finished_at_millis: 0,
            metrics: metrics_snapshot,
            row: None,
        })
        .send()
        .await
        .context("failed to submit mock task result")?;
    ensure_success(response).await
}

async fn complete_real_task(
    client: &Client,
    download_clients: &PanoidDownloadClients,
    server: &str,
    registered: &RegisterResponse,
    task: &WorkerTask,
    output_override: &str,
    proxy_url: Option<&str>,
    metrics: &WorkerMetricsTracker,
    cancel: &AtomicBool,
) -> anyhow::Result<bool> {
    let logger = panoon_lib::observability::global()?;
    let context = serde_json::json!({"traceId": uuid::Uuid::new_v4().to_string(), "operationId": uuid::Uuid::new_v4().to_string(),
        "jobId": task.job_id, "taskId": task.task_id, "workerId": registered.node_id});
    panoon_lib::observability::context::scope(context.clone(), async {
        logger.record("info", "operation.started", "Worker 任务开始", serde_json::json!({"action": "worker.download"}), context.clone(), None)?;
        let result = complete_real_task_operation(
            client, download_clients, server, registered, task, output_override, proxy_url, metrics, cancel,
        ).await;
        let result = panoon_lib::observability::observe("worker.download", context, result);
        // Keep failure diagnostics, while normal completions are already recorded
        // locally and can be requested through the heartbeat protocol.
        if matches!(&result, Ok(Some(false)) | Err(_)) {
            let request = serde_json::json!({"requestId": uuid::Uuid::new_v4().to_string(), "jobId": task.job_id, "taskId": task.task_id,
                "leaseId": task.lease_id, "afterSequence": 0});
            if let Err(error) = upload_task_diagnostics(client, server, registered, &request).await {
                logger.record("warn", "diagnostics.remote.failed", "任务诊断传输失败", serde_json::json!({"outcome": "unreachable"}), serde_json::json!({}),
                    Some(panoon_lib::observability::event::normalize_error(&error, "DIAGNOSTICS_REMOTE_FAILED", "worker")))?;
            }
        }
        result.map(|outcome| outcome.is_some())
    }).await
}

async fn complete_real_task_operation(
    client: &Client, download_clients: &PanoidDownloadClients, server: &str, registered: &RegisterResponse, task: &WorkerTask, output_override: &str,
    proxy_url: Option<&str>, metrics: &WorkerMetricsTracker, cancel: &AtomicBool,
) -> anyhow::Result<Option<bool>> {
    let config = match job_config_from_task(task, output_override, proxy_url) {
        Ok(config) => config,
        Err(error) => {
            eprintln!("real download failed for task {}: {error}", task.task_id);
            record_worker_failure(&error)?;
            metrics.record_failure();
            let metrics_snapshot = metrics.snapshot();
            submit_task_failure(
                client,
                server,
                registered,
                task,
                &error.to_string(),
                &metrics_snapshot,
            )
            .await?;
            return Ok(Some(false));
        }
    };
    let result = panoon_lib::observability::network::with_transfer_counter(Arc::clone(&metrics.downloaded_bytes),
        download_panoid_task(download_clients, &config, &task.payload.panoid, cancel)).await;
    match result {
        Ok(row) => {
            if cancel.load(Ordering::SeqCst) {
                return Ok(None);
            }
            let success = matches!(row.status.as_str(), "success" | "exists");
            let uploaded_artifacts = if task.payload.output_mode == "upload-back"
                && matches!(row.status.as_str(), "success" | "exists")
                && !row.filename.is_empty()
            {
                upload_task_artifacts(client, server, registered, task, &config, &row, metrics).await?
            } else {
                Vec::new()
            };
            let output_path = if row.filename.is_empty() {
                String::new()
            } else {
                PathBuf::from(&config.output_dir)
                    .join(&row.filename)
                    .to_string_lossy()
                    .to_string()
            };
            if success {
                metrics.record_success(output_file_size(&output_path));
            } else {
                metrics.record_failure();
                record_worker_failure(&anyhow!("{}", row.error))?;
            }
            let metrics_snapshot = metrics.snapshot();
            submit_task_row(
                client,
                server,
                registered,
                task,
                &config,
                &row,
                &metrics_snapshot,
                uploaded_artifacts,
            )
            .await?;
            cleanup_upload_back_task_dir(task, &config);
            Ok(Some(success))
        }
        Err(error) => {
            if cancel.load(Ordering::SeqCst) {
                return Ok(None);
            }
            record_worker_failure(&error)?;
            metrics.record_failure();
            let metrics_snapshot = metrics.snapshot();
            submit_task_failure(
                client,
                server,
                registered,
                task,
                &error.to_string(),
                &metrics_snapshot,
            )
            .await?;
            Ok(Some(false))
        }
    }
}

async fn submit_task_row(
    client: &Client,
    server: &str,
    registered: &RegisterResponse,
    task: &WorkerTask,
    config: &JobConfig,
    row: &ManifestRow,
    metrics: &WorkerMetrics,
    uploaded_artifacts: Vec<String>,
) -> anyhow::Result<()> {
    let result_endpoint = registered
        .endpoints
        .result
        .replace("{taskId}", &task.task_id);
    let output_path = if row.filename.is_empty() {
        String::new()
    } else {
        PathBuf::from(&config.output_dir)
            .join(&row.filename)
            .to_string_lossy()
            .to_string()
    };
    let status = if matches!(row.status.as_str(), "success" | "exists") {
        "success"
    } else {
        "failed"
    };
    let artifacts = if uploaded_artifacts.is_empty() {
        if output_path.is_empty() {
            Vec::new()
        } else {
            vec![output_path.clone()]
        }
    } else {
        uploaded_artifacts
    };
    let response = client
        .post(endpoint(server, &result_endpoint))
        .header("x-panoon-node-token", &registered.node_token)
        .json(&TaskResultRequest {
            lease_id: task.lease_id.clone(),
            status: status.to_string(),
            bytes_written: output_file_size(&output_path),
            output_path: output_path.clone(),
            artifacts,
            error: row.error.clone(),
            started_at_millis: 0,
            finished_at_millis: 0,
            metrics: metrics.clone(),
            row: Some(row.clone()),
        })
        .send()
        .await
        .context("failed to submit real task result")?;
    ensure_success(response).await
}

fn record_worker_failure(error: &anyhow::Error) -> anyhow::Result<()> {
    panoon_lib::observability::global()?.record("error", "operation.task.failed", "Worker 下载任务失败",
        serde_json::json!({"outcome": "failed", "action": "worker.download"}), serde_json::json!({}),
        Some(panoon_lib::observability::event::normalize_error(error, "WORKER_TASK_FAILED", "worker")))?;
    Ok(())
}

async fn upload_task_artifacts(
    client: &Client,
    server: &str,
    registered: &RegisterResponse,
    task: &WorkerTask,
    config: &JobConfig,
    row: &ManifestRow,
    metrics: &WorkerMetricsTracker,
) -> anyhow::Result<Vec<String>> {
    let mut artifacts = Vec::new();
    artifacts.push(
        upload_task_artifact_path(
            client,
            server,
            registered,
            task,
            &config.output_dir,
            &row.filename,
            metrics,
        )
        .await?,
    );
    if row.depth_map_status == "saved" && !row.depth_map_path.is_empty() {
        artifacts.push(
            upload_task_artifact_path(
                client,
                server,
                registered,
                task,
                &config.output_dir,
                &row.depth_map_path,
                metrics,
            )
            .await?,
        );
    }
    let depth_metadata_path = depth_map_metadata_relative_path(&row.filename);
    if config.save_depth_map_metadata && PathBuf::from(&config.output_dir).join(&depth_metadata_path).is_file() {
        artifacts.push(
            upload_task_artifact_path(
                client,
                server,
                registered,
                task,
                &config.output_dir,
                &depth_metadata_path,
                metrics,
            )
            .await?,
        );
    }
    Ok(artifacts)
}

async fn upload_task_artifact_path(
    client: &Client,
    server: &str,
    registered: &RegisterResponse,
    task: &WorkerTask,
    output_dir: &str,
    artifact_name: &str,
    metrics: &WorkerMetricsTracker,
) -> anyhow::Result<String> {
    let local_path = PathBuf::from(output_dir).join(artifact_name);
    let bytes = fs::read(&local_path).with_context(|| {
        format!(
            "failed to read upload-back artifact {}",
            local_path.display()
        )
    })?;
    let artifact_url = endpoint(
        server,
        &format!(
            "/v1/distributed/workers/{}/tasks/{}/artifacts/{}",
            registered.node_id,
            task.task_id,
            encode_path_segment(artifact_name)
        ),
    );
    let byte_count = bytes.len() as u64;
    let response = client
        .put(artifact_url)
        .header("x-panoon-node-token", &registered.node_token)
        .header("x-panoon-lease-id", task.lease_id.as_deref().unwrap_or(""))
        .body(bytes)
        .send()
        .await
        .context("failed to upload worker artifact")?;
    let uploaded: UploadArtifactResponse = parse_json_response(response).await?;
    metrics.record_upload_bytes(byte_count);
    Ok(uploaded.artifact.path)
}

fn cleanup_upload_back_task_dir(task: &WorkerTask, config: &JobConfig) {
    if task.payload.output_mode != "upload-back" {
        return;
    }
    let task_dir = PathBuf::from(&config.output_dir);
    if task_dir.file_name().and_then(|value| value.to_str()) != Some(task.task_id.as_str()) {
        eprintln!(
            "refusing to clean unexpected upload-back directory {}",
            task_dir.display()
        );
        return;
    }
    if let Err(error) = fs::remove_dir_all(&task_dir) {
        if error.kind() != std::io::ErrorKind::NotFound {
            eprintln!(
                "could not clean upload-back directory {}: {error}",
                task_dir.display()
            );
        }
    }
}

fn depth_map_metadata_relative_path(filename: &str) -> String {
    let path = PathBuf::from(filename);
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or("panorama")
        .to_string();
    path.with_file_name(format!("{stem}.depthmap.json"))
        .to_string_lossy()
        .replace('\\', "/")
}

async fn submit_task_failure(
    client: &Client,
    server: &str,
    registered: &RegisterResponse,
    task: &WorkerTask,
    error: &str,
    metrics: &WorkerMetrics,
) -> anyhow::Result<()> {
    let result_endpoint = registered
        .endpoints
        .result
        .replace("{taskId}", &task.task_id);
    let response = client
        .post(endpoint(server, &result_endpoint))
        .header("x-panoon-node-token", &registered.node_token)
        .json(&serde_json::json!({
            "status": "failed",
            "leaseId": task.lease_id,
            "bytesWritten": 0_u64,
            "outputPath": "",
            "artifacts": [],
            "error": error,
            "startedAtMillis": 0_u64,
            "finishedAtMillis": 0_u64,
            "metrics": metrics,
        }))
        .send()
        .await
        .context("failed to submit real task failure")?;
    ensure_success(response).await
}

fn job_config_from_task(
    task: &WorkerTask,
    output_override: &str,
    proxy_url: Option<&str>,
) -> anyhow::Result<JobConfig> {
    let output_dir = if task.payload.output_mode == "upload-back" {
        let root = if output_override.trim().is_empty() {
            std::env::current_dir().expect("无法读取 Worker 当前目录").join(".panoon-worker-cache")
        } else {
            PathBuf::from(output_override.trim())
        };
        root.join(&task.task_id).to_string_lossy().to_string()
    } else if !task.payload.output_dir.trim().is_empty() {
        task.payload.output_dir.trim().to_string()
    } else if !output_override.trim().is_empty() {
        output_override.trim().to_string()
    } else {
        return Err(anyhow!(
            "real worker tasks require --output or payload.outputDir"
        ));
    };
    let image = &task.payload.image;
    let effective_proxy = match task.payload.network.as_ref() {
        None => proxy_url.map(str::to_string),
        Some(network) => match network.mode.as_str() {
            "direct" => None,
            "auto" => proxy_url.map(str::to_string),
            "manual" => Some(panoon_lib::network::validate_proxy(&network.url)?),
            _ => return Err(anyhow!("无效的任务代理模式")),
        },
    };
    Ok(JobConfig {
        indexed_output: false,
        diagnostics_context: serde_json::json!({"taskId": task.task_id, "jobId": task.job_id}),
        provider: task.payload.provider.clone(),
        mapillary: task.payload.mapillary.clone(),
        input_paths: Vec::new(),
        inline_panoids: task.payload.panoid.clone(),
        output_dir,
        source_size_mode: if image.source_size_mode.is_empty() { panoon_lib::core::default_source_size_mode() } else { image.source_size_mode.clone() },
        zoom: image.zoom.unwrap_or(3).clamp(1, 5),
        resize_width: image.width.unwrap_or_else(|| (task.payload.provider == "google").then_some(2048)).filter(|value| *value > 0),
        resize_height: image.height.unwrap_or_else(|| (task.payload.provider == "google").then_some(1024)).filter(|value| *value > 0),
        workers: 1,
        auto_workers: false,
        overwrite: image.overwrite.unwrap_or(false),
        metadata_retries: image.metadata_retries.unwrap_or(6),
        tile_retries: image.tile_retries.unwrap_or(4),
        request_timeout_secs: image.timeout_secs.unwrap_or(20),
        jpeg_quality: image.jpeg_quality.unwrap_or(95).clamp(50, 100),
        panorama_metadata: image.panorama_metadata.clone().unwrap_or_default(),
        save_depth_maps: image.save_depth_maps.unwrap_or(false),
        save_depth_map_metadata: image.save_depth_map_metadata.or(image.save_depth_maps).unwrap_or(false),
        naming_template: if task.payload.naming_template.trim().is_empty() {
            "{lat},{lon}_{year}-{month}_{panoid}_d{heading}_z{zoom}.jpg".to_string()
        } else {
            task.payload.naming_template.clone()
        },
        proxy_url: effective_proxy,
        no_proxy: task.payload.network.as_ref().and_then(|network| network.no_proxy.clone()),
    })
}

fn output_file_size(path: &str) -> u64 {
    if path.is_empty() {
        return 0;
    }
    std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0)
}

fn encode_path_segment(value: &str) -> String {
    let mut encoded = String::new();
    for byte in value.as_bytes() {
        match *byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' => {
                encoded.push(*byte as char)
            }
            other => encoded.push_str(&format!("%{other:02X}")),
        }
    }
    encoded
}

async fn parse_json_response<T: for<'de> Deserialize<'de>>(
    response: reqwest::Response,
) -> anyhow::Result<T> {
    let status = response.status();
    let text = response.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(anyhow!("server returned {status}: {text}"));
    }
    serde_json::from_str(&text).with_context(|| format!("failed to parse server response: {text}"))
}

async fn ensure_success(response: reqwest::Response) -> anyhow::Result<()> {
    let status = response.status();
    if status.is_success() {
        return Ok(());
    }
    let text = response.text().await.unwrap_or_default();
    Err(anyhow!("server returned {status}: {text}"))
}

fn endpoint(server: &str, path: &str) -> String {
    format!(
        "{}/{}",
        server.trim_end_matches('/'),
        path.trim_start_matches('/')
    )
}

#[cfg(test)]
mod tests {
    use super::{
        endpoint, heartbeat_cancels, job_config_from_task, monitor_controller_cancellation,
        worker_http_client, Cli, Compatibility,
        ControllerDirective, HeartbeatResponse, RegisterResponse, WorkerCurrent, WorkerEndpoints,
        WorkerMetricsTracker, WorkerTask, WorkerTaskImage, WorkerTaskPayload,
        WORKER_PROTOCOL_VERSION, register_worker, pull_group_task, pull_lease, upload_task_artifacts, upload_task_artifact_path,
        ManifestRow,
    };
    use clap::Parser;
    use std::{
        collections::VecDeque,
        env, fs,
        path::PathBuf,
        io::{Read, Write},
        net::TcpListener,
        sync::{
            atomic::{AtomicBool, AtomicU32, Ordering},
            Arc,
        },
        thread,
        time::{Duration, Instant},
    };

    fn mock_network_controller(responses: Vec<serde_json::Value>) -> (String, thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();
        let server = thread::spawn(move || {
            let mut requests = Vec::new();
            let deadline = Instant::now() + Duration::from_secs(8);
            for response in responses {
                let mut stream = loop {
                    match listener.accept() {
                        Ok((stream, _)) => break stream,
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock && Instant::now() < deadline => {
                            thread::sleep(Duration::from_millis(5));
                        }
                        Err(error) => panic!("network test controller did not receive its request: {error}"),
                    }
                };
                // Windows may inherit the listener's nonblocking mode. The
                // fixture's bounded read timeout applies only in blocking mode.
                stream.set_nonblocking(false).unwrap();
                stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                let mut request = Vec::new();
                let mut buffer = [0_u8; 2048];
                loop {
                    let read = stream.read(&mut buffer).unwrap();
                    assert_ne!(read, 0, "request ended before its HTTP body");
                    request.extend_from_slice(&buffer[..read]);
                    if let Some(header_end) = request.windows(4).position(|window| window == b"\r\n\r\n") {
                        let headers = String::from_utf8_lossy(&request[..header_end]);
                        let length = headers.lines().find_map(|line| {
                            let (name, value) = line.split_once(':')?;
                            name.eq_ignore_ascii_case("content-length").then(|| value.trim().parse::<usize>().unwrap())
                        }).unwrap_or(0);
                        if request.len() >= header_end + 4 + length { break; }
                    }
                }
                let body = response.to_string();
                write!(stream, "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}", body.len(), body).unwrap();
                requests.push(String::from_utf8(request).unwrap());
            }
            requests
        });
        (format!("http://{address}"), server)
    }

    fn network_test_registration() -> RegisterResponse {
        serde_json::from_value(serde_json::json!({
            "nodeId": "node_network", "nodeToken": "network-test-token",
            "endpoints": {"heartbeat": "/heartbeat", "lease": "/lease", "result": "/result/{taskId}"},
            "compatibility": {"groupedInputs": true, "protocolVersion": WORKER_PROTOCOL_VERSION, "compatible": true}
        })).unwrap()
    }

    #[test]
    fn handshake_requires_the_pinned_controller_identity_even_when_controller_is_missing() {
        let verify = |document: serde_json::Value| {
            let response: super::ConnectResponse = serde_json::from_value(document).unwrap();
            super::verify_controller_handshake(&response, "this-nonce", Some("controller-pinned"))
        };
        for document in [
            serde_json::json!({}),
            serde_json::json!({"controller":{"protocolVersion":"p3.2"}}),
            serde_json::json!({"controller":{"id":"other-controller","protocolVersion":"p3.2"}, "handshake":{"status":"accepted","clientNonce":"this-nonce"}}),
        ] {
            assert!(verify(document).unwrap_err().to_string().contains("controller_identity_changed"));
        }
        verify(serde_json::json!({"controller":{"id":"controller-pinned","protocolVersion":"p3.2"},
            "handshake":{"status":"accepted","clientNonce":"this-nonce"}})).unwrap();
    }

    #[test]
    fn handshake_requires_an_accepted_matching_nonce_for_identified_controllers() {
        let verify = |document: serde_json::Value| {
            let response: super::ConnectResponse = serde_json::from_value(document).unwrap();
            super::verify_controller_handshake(&response, "this-nonce", None)
        };
        for handshake in [
            serde_json::Value::Null,
            serde_json::json!({"status":"accepted"}),
            serde_json::json!({"status":"pending","clientNonce":"this-nonce"}),
            serde_json::json!({"status":"accepted","clientNonce":"previous-nonce"}),
        ] {
            assert!(verify(serde_json::json!({"controller":{"id":"controller-identified","protocolVersion":"p3.2"}, "handshake":handshake})).is_err());
        }
        verify(serde_json::json!({"controller":{"id":"controller-identified","protocolVersion":"p3.2"},
            "handshake":{"status":"accepted","clientNonce":"this-nonce"}})).unwrap();
        // Old direct-address controllers can lack a stable identity/nonce pair.
        verify(serde_json::json!({"controller":{"name":"Legacy controller","protocolVersion":"p3.2"}})).unwrap();
        assert!(verify(serde_json::json!({"controller":{"protocolVersion":"p3.2"},
            "handshake":{"status":"accepted","clientNonce":"wrong-nonce"}})).is_err());
    }

    #[tokio::test]
    async fn upload_acknowledges_each_artifact_before_a_later_artifact_fails() {
        let directory = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../.integration/worker-artifact-ack").join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&directory).unwrap();
        fs::write(directory.join("image.jpg"), [1_u8; 127]).unwrap();
        fs::write(directory.join("depth.png"), [2_u8; 251]).unwrap();
        let (server, requests) = mock_network_controller(vec![
            serde_json::json!({"artifact":{"path":"controller/image.jpg"}}),
            serde_json::json!({"error":"artifact_not_acknowledged"}),
        ]);
        let task: WorkerTask = serde_json::from_value(serde_json::json!({
            "taskId":"task_upload_ack","jobId":"dist_upload_ack","type":"panoid-image",
            "leaseId":"lease-upload","payload":{"panoid":"image-upload"}
        })).unwrap();
        let config = super::JobConfig { output_dir: directory.to_string_lossy().to_string(), ..super::JobConfig::default() };
        let row: ManifestRow = serde_json::from_value(serde_json::json!({
            "panoid":"image-upload","status":"success","filename":"image.jpg",
            "depthMapStatus":"saved","depthMapPath":"depth.png"
        })).unwrap();
        let metrics = WorkerMetricsTracker::default();
        let result = upload_task_artifacts(&worker_http_client().unwrap(), &server, &network_test_registration(), &task, &config, &row, &metrics).await;
        assert!(result.is_err());
        assert_eq!(metrics.snapshot().uploaded_bytes, 127, "an acknowledged image must remain counted when its later depth artifact fails");
        assert_eq!(requests.join().unwrap().len(), 2);
        fs::remove_dir_all(directory).unwrap();
    }

    #[tokio::test]
    async fn upload_accepts_sanitized_and_legacy_receipts_and_counts_only_acknowledged_bytes() {
        let directory = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../.integration/worker-artifact-receipt").join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&directory).unwrap();
        fs::write(directory.join("image.jpg"), [1_u8; 127]).unwrap();
        let (server, requests) = mock_network_controller(vec![
            serde_json::json!({"accepted":true,"artifact":{"name":"images/image.jpg","bytes":127}}),
            serde_json::json!({"accepted":true,"artifact":{"path":"controller/image.jpg"}}),
            serde_json::json!({"accepted":true,"artifact":{"bytes":127}}),
        ]);
        let task: WorkerTask = serde_json::from_value(serde_json::json!({
            "taskId":"task_upload_receipt","jobId":"dist_upload_receipt","type":"panoid-image",
            "leaseId":"lease-upload","payload":{"panoid":"image-upload"}
        })).unwrap();
        let metrics = WorkerMetricsTracker::default();
        let client = worker_http_client().unwrap();
        let registered = network_test_registration();
        let upload = || upload_task_artifact_path(&client, &server, &registered, &task,
            directory.to_str().unwrap(), "image.jpg", &metrics);
        assert_eq!(upload().await.unwrap(), "images/image.jpg");
        assert_eq!(metrics.snapshot().uploaded_bytes, 127);
        assert_eq!(upload().await.unwrap(), "controller/image.jpg");
        assert_eq!(metrics.snapshot().uploaded_bytes, 254);
        assert!(upload().await.unwrap_err().to_string().contains("failed to parse server response"));
        assert_eq!(metrics.snapshot().uploaded_bytes, 254, "a response without an artifact reference must not acknowledge more bytes");
        assert_eq!(requests.join().unwrap().len(), 3);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn upload_receipt_rejects_missing_or_blank_artifact_references() {
        for receipt in [
            serde_json::json!({"artifact":{}}),
            serde_json::json!({"artifact":{"path":" ","name":""}}),
        ] {
            assert!(serde_json::from_value::<super::UploadArtifactResponse>(receipt).is_err());
        }
    }

    fn network_request_body(request: &str) -> serde_json::Value {
        serde_json::from_str(request.split_once("\r\n\r\n").unwrap().1).unwrap()
    }

    #[tokio::test]
    async fn network_offline_pending_google_fetches_direct_group_and_recovers_without_duplicates() {
        let blocked = serde_json::json!({"taskId":"task_blocked", "jobId":"dist_default", "type":"panoid-image",
            "leaseId":"lease-default", "payload":{"panoid":"default-google"}});
        let direct = serde_json::json!({"taskId":"task_direct", "jobId":"dist_direct", "type":"panoid-image",
            "leaseId":"lease-direct", "payload":{"panoid":"direct-google", "network":{"mode":"direct"}}});
        let (server_url, server) = mock_network_controller(vec![
            serde_json::json!({"group":{"groupId":"abcd-1234", "inputPath":"/group/input.json"}}),
            serde_json::json!({"tasks":[blocked.clone(), direct.clone(), direct]}),
            serde_json::json!({"ok":true}), serde_json::json!({"ok":true}),
        ]);
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../.integration/worker-network").join(uuid::Uuid::new_v4().to_string());
        let queue = tokio::sync::Mutex::new(VecDeque::from([serde_json::from_value::<WorkerTask>(blocked).unwrap()]));
        let client = worker_http_client().unwrap();
        let registration = network_test_registration();
        let offline = pull_group_task(&client, &server_url, &registration, &queue, root.to_str().unwrap(), false).await.unwrap();
        assert_eq!(offline.task.unwrap().task_id, "task_direct");
        {
            let pending = queue.lock().await;
            assert_eq!(pending.len(), 1, "refetching a group must not duplicate a queued task");
            assert_eq!(pending.front().unwrap().task_id, "task_blocked");
        }
        assert!(root.join("groups/abcd-1234/input.json").is_file());
        let recovered = pull_group_task(&client, &server_url, &registration, &queue, root.to_str().unwrap(), true).await.unwrap();
        assert_eq!(recovered.task.unwrap().task_id, "task_blocked");
        assert!(queue.lock().await.is_empty());
        let requests = server.join().unwrap();
        assert_eq!(requests.len(), 4);
        assert!(requests[0].starts_with("POST /v1/distributed/workers/node_network/groups/lease HTTP/1.1"));
        assert_eq!(network_request_body(&requests[0])["defaultProxyOnline"], false);
        assert!(requests[1].starts_with("GET /group/input.json HTTP/1.1"));
        assert!(requests[2].starts_with("POST /v1/distributed/workers/node_network/tasks/task_direct/start HTTP/1.1"));
        assert_eq!(network_request_body(&requests[2])["leaseId"], "lease-direct");
        assert!(requests[3].starts_with("POST /v1/distributed/workers/node_network/tasks/task_blocked/start HTTP/1.1"));
        assert_eq!(network_request_body(&requests[3])["leaseId"], "lease-default");
        assert!(requests.iter().all(|request| request.to_ascii_lowercase().contains("x-panoon-node-token: network-test-token")));
    }

    #[tokio::test]
    async fn network_offline_empty_group_keeps_default_google_pending() {
        let blocked: WorkerTask = serde_json::from_value(serde_json::json!({
            "taskId":"task_auto", "jobId":"dist_auto", "type":"panoid-image",
            "payload":{"panoid":"auto-google", "network":{"mode":"auto"}}
        })).unwrap();
        let queue = tokio::sync::Mutex::new(VecDeque::from([blocked]));
        let (server_url, server) = mock_network_controller(vec![serde_json::json!({"group":null})]);
        let lease = pull_group_task(&worker_http_client().unwrap(), &server_url, &network_test_registration(), &queue, "", false).await.unwrap();
        assert!(lease.task.is_none());
        assert_eq!(queue.lock().await.len(), 1);
        let requests = server.join().unwrap();
        assert_eq!(network_request_body(&requests[0])["defaultProxyOnline"], false);
    }

    #[tokio::test]
    async fn network_registration_advertises_task_network_and_single_leases_report_proxy_health() {
        let (server_url, server) = mock_network_controller(vec![
            serde_json::json!({"nodeId":"node_network", "nodeToken":"network-test-token",
                "endpoints":{"heartbeat":"/heartbeat", "lease":"/lease", "result":"/result/{taskId}"},
                "compatibility":{"groupedInputs":true, "protocolVersion":WORKER_PROTOCOL_VERSION, "compatible":true}}),
            serde_json::json!({"task":null}), serde_json::json!({"task":null}),
        ]);
        let client = worker_http_client().unwrap();
        let registered = register_worker(&client, &server_url, "pairing-test", "Network contract test", 2, None, None).await.unwrap();
        assert!(pull_lease(&client, &server_url, &registered, false).await.unwrap().task.is_none());
        assert!(pull_lease(&client, &server_url, &registered, true).await.unwrap().task.is_none());
        let requests = server.join().unwrap();
        let registration = network_request_body(&requests[0]);
        assert_eq!(registration["features"], serde_json::json!(["task-network-v1"]));
        assert_eq!(registration["providers"], serde_json::json!(["google", "mapillary"]));
        assert_eq!(registration["protocolVersion"], WORKER_PROTOCOL_VERSION);
        assert!(registration.get("nodeToken").is_none());
        assert_eq!(network_request_body(&requests[1])["defaultProxyOnline"], false);
        assert_eq!(network_request_body(&requests[2])["defaultProxyOnline"], true);
    }

    #[tokio::test]
    async fn network_re_registration_keeps_the_private_worker_credential() {
        let (server_url, server) = mock_network_controller(vec![
            serde_json::json!({"nodeId":"node_network", "nodeToken":"network-reconnected-token",
                "endpoints":{"heartbeat":"/heartbeat", "lease":"/lease", "result":"/result/{taskId}"},
                "compatibility":{"groupedInputs":true, "protocolVersion":WORKER_PROTOCOL_VERSION, "compatible":true}}),
        ]);
        let registration = register_worker(&worker_http_client().unwrap(), &server_url,
            "pairing-test", "Reconnect contract test", 2, None, Some("network-existing-token")).await.unwrap();
        let requests = server.join().unwrap();
        let request = network_request_body(&requests[0]);
        assert_eq!(request["nodeToken"], "network-existing-token");
        assert_eq!(registration.node_token, "network-reconnected-token");
        assert!(super::permanent_connection_error(&anyhow::anyhow!("worker_identity_in_use")));
    }

    #[test]
    fn joins_server_and_relative_endpoint() {
        assert_eq!(WORKER_PROTOCOL_VERSION, "p3.2");
        assert_eq!(
            endpoint("http://127.0.0.1:8787/", "/v1/distributed/workers/register"),
            "http://127.0.0.1:8787/v1/distributed/workers/register"
        );
    }

    #[test]
    fn worker_rates_refresh_and_expire_without_finishing_another_image() {
        let tracker = WorkerMetricsTracker::default();
        tracker.downloaded_bytes.store(20_000, Ordering::Relaxed);
        tracker.uploaded_bytes.store(8_000, Ordering::Relaxed);
        tracker.traffic_samples.lock().unwrap().push_back((Instant::now() - Duration::from_secs(2), 0, 0));
        let live = tracker.snapshot();
        assert_eq!(live.downloaded_bytes, 20_000);
        assert_eq!(live.uploaded_bytes, 8_000);
        assert!((9_000..=10_000).contains(&live.download_bytes_per_second));
        assert!((3_000..=4_000).contains(&live.upload_bytes_per_second));
        {
            let mut samples = tracker.traffic_samples.lock().unwrap();
            samples.clear();
            samples.push_back((Instant::now() - Duration::from_secs(8), 20_000, 8_000));
            samples.push_back((Instant::now() - Duration::from_secs(7), 20_000, 8_000));
        }
        let idle = tracker.snapshot();
        assert_eq!(idle.download_bytes_per_second, 0);
        assert_eq!(idle.upload_bytes_per_second, 0);
    }

    #[test]
    fn worker_cli_can_discover_by_code_and_accepts_desktop_stop_identity() {
        let cli = Cli::try_parse_from(["panoon-worker", "run", "--pairing-code", "ABCD2345",
            "--controller-id", "controller-identity", "--node-id", "node_fixture", "--stop-file", "stop.signal"]).unwrap();
        match cli.command {
            super::Commands::Run { server, controller_id, node_id, stop_file, .. } => {
                assert!(server.is_empty());
                assert_eq!(controller_id, "controller-identity");
                assert_eq!(node_id, "node_fixture");
                assert_eq!(stop_file, "stop.signal");
            },
            _ => panic!("expected worker run command"),
        }
    }

    #[test]
    fn controller_cancel_directive_matches_only_the_active_task() {
        let current = WorkerCurrent {
            job_id: "dist_1".to_string(),
            task_id: "task_1".to_string(),
            panoid: "panoid_1".to_string(),
        };
        let matching = ControllerDirective {
            action: "cancel-current-task".to_string(),
            job_id: Some("dist_1".to_string()),
            task_id: Some("task_1".to_string()),
            retry_after_millis: Some(250),
        };
        assert!(matching.cancels(&current));

        let wrong_task = ControllerDirective {
            task_id: Some("task_2".to_string()),
            ..matching.clone()
        };
        assert!(!wrong_task.cancels(&current));

        let missing_task = ControllerDirective {
            task_id: None,
            ..matching.clone()
        };
        assert!(!missing_task.cancels(&current));

        let continue_work = ControllerDirective {
            action: "continue".to_string(),
            job_id: None,
            task_id: None,
            retry_after_millis: Some(1000),
        };
        assert!(!continue_work.cancels(&current));

        let pause_idle = ControllerDirective {
            action: "pause-worker".to_string(),
            job_id: None,
            task_id: None,
            retry_after_millis: Some(250),
        };
        assert!(pause_idle.pauses());
        assert!(!pause_idle.cancels(&current));

        let pause_after_current = ControllerDirective {
            action: "finish-current-then-pause".to_string(),
            job_id: None,
            task_id: None,
            retry_after_millis: Some(1000),
        };
        assert!(pause_after_current.pauses());
        assert!(!pause_after_current.cancels(&current));
        assert!(!continue_work.pauses());
    }

    #[test]
    fn controller_directive_list_can_cancel_any_concurrent_task() {
        let current = WorkerCurrent {
            job_id: "job_2".to_string(),
            task_id: "task_2".to_string(),
            panoid: "panoid_2".to_string(),
        };
        let heartbeat = HeartbeatResponse {
            controller: ControllerDirective {
                action: "continue".to_string(),
                job_id: None,
                task_id: None,
                retry_after_millis: Some(1000),
            },
            controllers: vec![ControllerDirective {
                action: "cancel-current-task".to_string(),
                job_id: Some("job_2".to_string()),
                task_id: Some("task_2".to_string()),
                retry_after_millis: Some(250),
            }],
        };
        assert!(heartbeat_cancels(&heartbeat, &current));
    }

    #[test]
    fn task_quota_bounds_concurrent_leases_and_releases_failed_reservations() {
        let quota = Arc::new(AtomicU32::new(0));
        let first = super::TaskQuotaReservation::reserve(Arc::clone(&quota), 2).unwrap();
        let second = super::TaskQuotaReservation::reserve(Arc::clone(&quota), 2).unwrap();
        assert!(super::TaskQuotaReservation::reserve(Arc::clone(&quota), 2).is_none());
        assert_eq!(quota.load(Ordering::SeqCst), 2);
        drop(first);
        assert_eq!(quota.load(Ordering::SeqCst), 1);
        let replacement = super::TaskQuotaReservation::reserve(Arc::clone(&quota), 2).unwrap();
        second.commit();
        replacement.commit();
        assert_eq!(quota.load(Ordering::SeqCst), 2, "committed completions retain their count");
        assert!(super::TaskQuotaReservation::reserve(Arc::clone(&quota), 2).is_none());
    }

    #[tokio::test]
    async fn task_quota_is_refunded_when_an_inflight_lane_is_cancelled() {
        let quota = Arc::new(AtomicU32::new(0));
        let reserved = Arc::clone(&quota);
        let (started, running) = tokio::sync::oneshot::channel();
        let lane = tokio::spawn(async move {
            let reservation = super::TaskQuotaReservation::reserve(reserved, 1).unwrap();
            started.send(()).unwrap();
            std::future::pending::<()>().await;
            reservation.commit();
        });
        running.await.unwrap();
        assert_eq!(quota.load(Ordering::SeqCst), 1);
        lane.abort();
        assert!(lane.await.unwrap_err().is_cancelled());
        assert_eq!(quota.load(Ordering::SeqCst), 0);
        assert!(super::TaskQuotaReservation::reserve(Arc::clone(&quota), 1).is_some());
    }

    #[test]
    fn task_quota_unlimited_reservations_never_mutate_the_counter() {
        let quota = Arc::new(AtomicU32::new(0));
        drop(super::TaskQuotaReservation::reserve(Arc::clone(&quota), 0).unwrap());
        super::TaskQuotaReservation::reserve(Arc::clone(&quota), 0).unwrap().commit();
        assert_eq!(quota.load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn worker_monitor_applies_controller_cancellation_from_heartbeat() {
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
                let Some(header_end) = request.windows(4).position(|window| window == b"\r\n\r\n")
                else {
                    continue;
                };
                let headers = String::from_utf8_lossy(&request[..header_end]);
                let content_length = headers
                    .lines()
                    .find_map(|line| {
                        line.strip_prefix("content-length: ")
                            .or_else(|| line.strip_prefix("Content-Length: "))
                    })
                    .and_then(|value| value.parse::<usize>().ok())
                    .unwrap_or(0);
                if request.len() >= header_end + 4 + content_length {
                    break;
                }
            }
            let response_body = r#"{"controller":{"action":"cancel-current-task","jobId":"dist_1","taskId":"task_1","retryAfterMillis":250}}"#;
            write!(
                stream,
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
                response_body.len(),
                response_body
            )
            .unwrap();
            String::from_utf8(request).unwrap()
        });

        let registered = RegisterResponse {
            node_id: "node_test".to_string(),
            node_token: "token_test".to_string(),
            endpoints: WorkerEndpoints {
                heartbeat: "/heartbeat".to_string(),
                lease: "/lease".to_string(),
                result: "/result/{taskId}".to_string(),
            },
            compatibility: Compatibility {
                grouped_inputs: true,
                protocol_version: WORKER_PROTOCOL_VERSION.to_string(),
                compatible: Some(true),
            },
        };
        let process_cancel = Arc::new(AtomicBool::new(false));
        let task_cancel = Arc::new(AtomicBool::new(false));
        monitor_controller_cancellation(
            worker_http_client().unwrap(),
            format!("http://{address}"),
            registered,
            WorkerCurrent {
                job_id: "dist_1".to_string(),
                task_id: "task_1".to_string(),
                panoid: "panoid_1".to_string(),
            },
            WorkerMetricsTracker::default(),
            process_cancel,
            Arc::clone(&task_cancel),
            100,
        )
        .await
        .unwrap();

        assert!(task_cancel.load(Ordering::SeqCst));
        let request = server.join().unwrap();
        assert!(request.contains("POST /heartbeat HTTP/1.1"));
        assert!(request.contains("\"protocolVersion\":\"p3.2\""));
        assert!(request.contains("\"jobId\":\"dist_1\""));
        assert!(request.contains("\"taskId\":\"task_1\""));
    }

    #[test]
    fn builds_real_download_config_from_task_payload() {
        let task = WorkerTask {
            lease_id: None,
            task_id: "task_1".to_string(),
            job_id: "job_1".to_string(),
            task_type: "panoid-image".to_string(),
            payload: WorkerTaskPayload {
                provider: "google".to_string(),
                mapillary: Default::default(),
                panoid: "panoid_1".to_string(),
                output_mode: "shared-folder".to_string(),
                output_dir: "D:/out".to_string(),
                naming_template: "{panoid}_z{zoom}.jpg".to_string(),
                network: None,
                image: WorkerTaskImage {
                    source_size_mode: "manual".to_string(),
                    zoom: Some(5),
                    width: Some(Some(4096)),
                    height: Some(Some(2048)),
                    jpeg_quality: Some(99),
                    save_depth_maps: Some(true),
                    save_depth_map_metadata: None,
                    panorama_metadata: None,
                    overwrite: Some(true),
                    metadata_retries: Some(2),
                    tile_retries: Some(3),
                    timeout_secs: Some(30),
                },
            },
        };
        let config = job_config_from_task(&task, "", Some("http://127.0.0.1:7890")).unwrap();
        assert_eq!(config.output_dir, "D:/out");
        assert_eq!(config.zoom, 5);
        assert_eq!(config.resize_width, Some(4096));
        assert_eq!(config.resize_height, Some(2048));
        assert_eq!(config.jpeg_quality, 99);
        assert!(config.save_depth_maps);
        assert!(config.overwrite);
        assert_eq!(config.naming_template, "{panoid}_z{zoom}.jpg");
        assert_eq!(config.proxy_url.as_deref(), Some("http://127.0.0.1:7890"));
    }

    #[test]
    fn real_worker_accepts_automatic_and_manual_proxy_settings() {
        let missing = Cli::try_parse_from([
            "panoon-worker",
            "run",
            "--server",
            "http://127.0.0.1:8787",
            "--pairing-code",
            "PAIR",
            "--real",
        ]);
        assert!(missing.is_ok());

        let configured = Cli::try_parse_from([
            "panoon-worker",
            "run",
            "--server",
            "http://127.0.0.1:8787",
            "--pairing-code",
            "PAIR",
            "--real",
            "--proxy-port",
            "7890",
        ]);
        assert!(configured.is_ok());
    }

    #[test]
    fn requires_output_for_real_download_config() {
        let task = WorkerTask {
            lease_id: None,
            task_id: "task_1".to_string(),
            job_id: "job_1".to_string(),
            task_type: "panoid-image".to_string(),
            payload: WorkerTaskPayload {
                provider: "google".to_string(),
                mapillary: Default::default(),
                panoid: "panoid_1".to_string(),
                output_mode: "shared-folder".to_string(),
                output_dir: String::new(),
                naming_template: String::new(),
                image: WorkerTaskImage::default(),
                network: None,
            },
        };
        assert!(job_config_from_task(&task, "", None).is_err());
        assert_eq!(
            job_config_from_task(&task, "D:/fallback", None)
                .unwrap()
                .output_dir,
            "D:/fallback"
        );
    }

    #[test]
    fn upload_back_real_download_uses_worker_temp_dir_when_no_output_is_set() {
        let task = WorkerTask {
            lease_id: None,
            task_id: "task_upload".to_string(),
            job_id: "job_1".to_string(),
            task_type: "panoid-image".to_string(),
            payload: WorkerTaskPayload {
                provider: "google".to_string(),
                mapillary: Default::default(),
                panoid: "panoid_1".to_string(),
                output_mode: "upload-back".to_string(),
                output_dir: String::new(),
                naming_template: String::new(),
                image: WorkerTaskImage::default(),
                network: None,
            },
        };
        let config = job_config_from_task(&task, "", None).unwrap();
        assert!(config.output_dir.contains(".panoon-worker-cache"));
        assert!(config.output_dir.contains("task_upload"));
    }

    #[test]
    fn upload_back_ignores_the_controller_output_dir() {
        let task = WorkerTask {
            lease_id: None,
            task_id: "task_remote".to_string(),
            job_id: "job_1".to_string(),
            task_type: "panoid-image".to_string(),
            payload: WorkerTaskPayload {
                provider: "google".to_string(),
                mapillary: Default::default(),
                panoid: "panoid_1".to_string(),
                output_mode: "upload-back".to_string(),
                output_dir: "C:/controller-only".to_string(),
                naming_template: String::new(),
                image: WorkerTaskImage::default(),
                network: None,
            },
        };
        let config = job_config_from_task(&task, "", None).unwrap();
        assert_ne!(config.output_dir, "C:/controller-only");
        assert!(config.output_dir.contains(".panoon-worker-cache"));
        assert!(config.output_dir.contains("task_remote"));
    }

    #[test]
    fn encodes_artifact_names_for_upload_back_endpoint() {
        assert_eq!(
            super::encode_path_segment("folder/panoid 1.jpg"),
            "folder%2Fpanoid%201.jpg"
        );
    }

    #[test]
    fn task_network_overrides_process_proxy_and_preserves_bypass() {
        let mut task: WorkerTask = serde_json::from_value(serde_json::json!({
            "taskId": "task_net", "jobId": "job_net", "type": "panoid-image",
            "payload": {"panoid": "panoid_1", "outputDir": "D:/out"}
        })).unwrap();
        let inherited = Some("http://127.0.0.1:7890");
        assert_eq!(job_config_from_task(&task, "", inherited).unwrap().proxy_url.as_deref(), inherited);
        assert!(super::task_uses_default_google_proxy(&task));
        task.payload.network = Some(serde_json::from_value(serde_json::json!({"mode":"direct", "noProxy":"example.org"})).unwrap());
        let config = job_config_from_task(&task, "", inherited).unwrap();
        assert!(config.proxy_url.is_none());
        assert_eq!(config.no_proxy.as_deref(), Some("example.org"));
        assert!(!super::task_uses_default_google_proxy(&task));
        task.payload.network = Some(serde_json::from_value(serde_json::json!({"mode":"manual", "url":"http://127.0.0.1:7897"})).unwrap());
        assert_eq!(job_config_from_task(&task, "", inherited).unwrap().proxy_url.as_deref(), Some("http://127.0.0.1:7897"));
        task.payload.network.as_mut().unwrap().url = "not a proxy".into();
        assert!(job_config_from_task(&task, "", inherited).is_err());
        task.payload.network.as_mut().unwrap().mode = "unknown".into();
        assert!(job_config_from_task(&task, "", inherited).is_err());
        task.payload.network.as_mut().unwrap().mode = "auto".into();
        assert_eq!(job_config_from_task(&task, "", inherited).unwrap().proxy_url.as_deref(), inherited);
        assert!(super::task_uses_default_google_proxy(&task));
        task.payload.provider = "mapillary".into();
        assert!(!super::task_uses_default_google_proxy(&task));
    }

    #[test]
    fn derives_depth_map_sidecar_artifact_name() {
        assert_eq!(
            super::depth_map_metadata_relative_path("folder/pano.jpg"),
            "folder/pano.depthmap.json"
        );
    }
}
