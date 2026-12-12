//! PanoOne terminal downloader and CLI console.
//!
//! Covers the desktop GUI's core workflows from the terminal:
//!   parse, download (+resume/retry/depth maps), status,
//!   area jobs (start/poll/cancel/result), distributed workers console,
//!   approvals (design §15.4), community plugins (§16.2), config, and local
//!   history.
//!
//! Built with `--no-default-features` it links zero GUI libraries, so it runs
//! on headless Linux servers.

use std::{
    collections::VecDeque,
    env, fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use chrono::{TimeZone, Utc};
use clap::{Parser, Subcommand};
use indicatif::{ProgressBar, ProgressStyle};
use panoon_lib::cli_config::{self, CliConfig, HistoryEntry};
use panoon_lib::core::{
    loopback_proxy_url, parse_panoids_from_config, run_download,
    FailedRetryEntry, JobConfig, JobSnapshot,
};
use panoon_lib::kernel_api;
#[path = "../bin_tui/acquisition.rs"]
mod acquisition;
#[path = "../bin_tui/gsv_download.rs"]
mod gsv_download;
use panoon_lib::service::{self, normalize_server_url, AreaMetadataRequest, AreaPoint};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const DEFAULT_TEMPLATE: &str = "{lat},{lon}_{year}-{month}_{panoid}_d{heading}_z{zoom}.jpg";

/// The terminal console mirrors the controller web console: speed is sampled
/// from the cumulative completed count between polls and averaged over a short
/// window, then converted to MB/s with the same average image size.
const SPEED_SAMPLE_WINDOW: usize = 5;
const AVERAGE_IMAGE_MEGABYTES: f64 = 0.53;

#[derive(Parser)]
#[command(
    name = "panoon-tui",
    version,
    about = "PanoOne terminal downloader and backend console"
)]
struct Cli {
    /// Backend service URL (overrides config and PANOON_SERVICE_URL).
    #[arg(long, global = true, value_name = "URL")]
    server: Option<String>,
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// 通过本机控制服务采集项目版本并管理任务。
    Acquisition {
        #[command(subcommand)]
        command: acquisition::AcquisitionCommands,
    },
    /// 查看日志状态、历史报告或导出诊断 JSON。
    Diagnostics {
        #[command(subcommand)]
        command: DiagnosticsCommands,
    },
    /// 校验工作流模板并解析参数。
    Workflow {
        #[arg(value_parser = ["validate"])]
        action: String,
        path: PathBuf,
        #[arg(long = "param", value_name = "NAME=JSON")]
        parameters: Vec<String>,
    },
    /// 从本地备份恢复旧项目清单，并归档当前清单。
    RestoreProjectManifest {
        workspace: PathBuf,
        #[arg(long, value_parser = ["2", "3"])]
        version: String,
    },
    /// 校验本地传输计划。路径为 - 时读取标准输入。
    ValidateTransferPlan {
        path: PathBuf,
    },
    /// 获取、导入、处理和查看元信息，管理自定义扩展。
    Metadata {
        #[arg(value_parser = ["fetch", "import", "process", "inspect", "operations", "validate", "preview", "export",
            "session-create", "session-import", "session-inspect", "session-process", "session-preview", "session-validate", "session-export",
            "extension-install", "extension-list", "extension-validate", "flow-import", "flow-export"])]
        action: String,
        #[arg(long)]
        workspace: Option<String>,
        /// 使用桌面 session 目录。
        #[arg(long)]
        session: bool,
        #[arg(long, value_parser = ["google", "mapillary"])]
        provider: Option<String>,
        #[arg(long)]
        name: Option<String>,
        #[arg(long = "operation-module")]
        operation_modules: Vec<String>,
        #[arg(long = "extension")]
        extensions: Vec<String>,
        #[arg(long)]
        extensions_dir: Option<String>,
        #[arg(long)]
        extension_path: Option<String>,
        #[arg(long)]
        extension_python: Option<String>,
        #[arg(long)]
        create_environment: bool,
        #[arg(long)]
        install_dependencies: bool,
        #[arg(long)]
        output_dir: Option<String>,
        #[arg(long)]
        output_file: Option<String>,
        #[arg(long, value_delimiter = ',', default_value = "json,csv,geojson,ids")]
        formats: Vec<String>,
        #[arg(long, value_delimiter = ',', num_args = 1, allow_hyphen_values = true)]
        bbox: Vec<f64>,
        #[arg(long)]
        input: Vec<String>,
        #[arg(long)]
        recipe: Option<String>,
        #[arg(long, default_value = "raw")]
        revision: String,
        #[arg(long, default_value_t = 1)]
        page: usize,
        #[arg(long, default_value_t = 8)]
        workers: usize,
        #[arg(long)]
        proxy_port: Option<u16>,
        #[arg(long, default_value_t = 20)]
        timeout_secs: u64,
        #[arg(long, default_value_t = 6)]
        retries: u32,
        #[arg(long, default_value_t = 0)]
        cancel_after_ms: u64,
    },
    /// Parse GSV pano IDs from files and inline text with the GSV plugin of
    /// the local service (`--server`).
    Parse {
        #[arg(short, long)]
        input: Vec<String>,
        #[arg(long, default_value = "")]
        inline: String,
    },
    /// 核验已登记的下载文件并更新索引。
    VerifyDownloadIndex {
        #[arg(long)]
        output_dir: PathBuf,
    },
    /// Download panoramas by ID. GSV downloads run as acquisition tasks on the
    /// local service (`--server`); Mapillary downloads run in this process.
    Download {
        #[arg(long, default_value = "google", value_parser = ["google", "mapillary"])]
        provider: String,
        #[arg(long, default_value = "2048", value_parser = ["256", "1024", "2048", "original"])]
        mapillary_size: String,
        #[arg(long)]
        mapillary_metadata_dir: Option<String>,
        #[arg(long)]
        mapillary_metadata_file: Option<String>,
        #[arg(long, default_value = "mapillary", value_parser = ["mapillary", "images/mapillary"])]
        mapillary_image_subdir: String,
        #[arg(long, default_value = "manual", value_parser = ["manual", "auto"])]
        source_size_mode: String,
        #[arg(long, value_delimiter = ',', num_args = 1, allow_hyphen_values = true)]
        bbox: Vec<f64>,
        #[arg(short, long)]
        input: Vec<String>,
        #[arg(short, long)]
        output: String,
        #[arg(long, default_value = "")]
        inline: String,
        #[arg(long, default_value_t = 3)]
        zoom: u8,
        #[arg(long, default_value = "2048x1024", default_value_if("provider", "mapillary", "none"))]
        resize: String,
        #[arg(short, long, default_value_t = 16)]
        workers: usize,
        /// Adapt worker count to network health instead of a fixed count.
        #[arg(long)]
        auto_workers: bool,
        #[arg(long, default_value_t = false)]
        overwrite: bool,
        #[arg(long, default_value_t = 6)]
        metadata_retries: u32,
        #[arg(long, default_value_t = 4)]
        tile_retries: u32,
        #[arg(long, default_value_t = 20)]
        timeout_secs: u64,
        /// Loopback HTTP/mixed proxy port. GSV downloads hand it to the service as
        /// the task's network route.
        #[arg(long, value_name = "PORT")]
        proxy_port: Option<u16>,
        #[arg(long, default_value_t = 95)]
        jpeg_quality: u8,
        /// 保存 Google 深度灰度预览 PNG。
        #[arg(long)]
        depth_maps: bool,
        /// 保存深度描述 JSON；省略时沿用 --depth-maps 的值。
        #[arg(long, action = clap::ArgAction::Set, num_args = 0..=1, default_missing_value = "true")]
        depth_map_metadata: Option<bool>,
        #[arg(long, default_value = DEFAULT_TEMPLATE)]
        naming_template: String,
        #[arg(long, default_value_t = 0)]
        cancel_after_ms: u64,
        /// 按已保存的输入计划继续下载。
        #[arg(long)]
        resume: bool,
        /// Retry panoids from the failed list of a previous run in the output dir.
        #[arg(long)]
        retry_failed: bool,
        /// Comma-separated failure categories to retry (only with --retry-failed).
        #[arg(long, value_name = "CATS")]
        categories: Option<String>,
    },
    /// Show backend service health, version, and capabilities.
    Status {},
    /// Area metadata collection through background backend jobs.
    Area {
        #[command(subcommand)]
        command: AreaCommands,
    },
    /// Distributed worker console (list, pause/resume, shared jobs).
    Workers {
        #[command(subcommand)]
        command: WorkersCommands,
    },
    /// Approve or deny privileged actions that MCP clients and plugins request.
    Approvals {
        #[command(subcommand)]
        command: ApprovalsCommands,
    },
    /// Install, confirm, list and uninstall community plugins.
    Plugin {
        #[command(subcommand)]
        command: PluginCommands,
    },
    /// Check, save, or clear the Mapillary credential on the local controller.
    Credentials {
        #[command(subcommand)]
        command: CredentialCommands,
    },
    /// CLI configuration (server URL, pairing code).
    Config {
        #[command(subcommand)]
        command: ConfigCommands,
    },
    /// Show locally recorded run history.
    History {
        #[arg(long, default_value_t = 20)]
        limit: usize,
    },
}

#[derive(Subcommand)]
enum AreaCommands {
    /// List available collection strategies from the backend.
    Strategy {
        #[command(subcommand)]
        command: StrategyCommands,
    },
    /// Show the deterministic polygon tiling plan for a bounds polygon.
    TilesPlan {
        #[arg(long, value_name = "LAT,LNG;...", allow_hyphen_values = true)]
        bounds: Option<String>,
        #[arg(long, value_name = "FILE")]
        bounds_file: Option<String>,
    },
    /// Start a background area metadata job.
    Start {
        #[arg(long, value_name = "LAT,LNG;...", allow_hyphen_values = true)]
        bounds: Option<String>,
        #[arg(long, value_name = "FILE")]
        bounds_file: Option<String>,
        #[arg(long, value_name = "STRATEGY")]
        strategy: Option<String>,
        /// Search mode paired with the strategy (geophoto, rpc, or race). Defaults to geophoto.
        #[arg(long, value_name = "MODE")]
        search_mode: Option<String>,
        /// Keep the StreetViewDownload-compatible legacy grid. Defaults to true; pass --legacy-compatibility=false to disable.
        #[arg(long, value_name = "BOOL", action = clap::ArgAction::Set, num_args = 0..=1, default_missing_value = "true")]
        legacy_compatibility: Option<bool>,
        #[arg(long, value_name = "M")]
        distance_m: Option<f64>,
        #[arg(long, value_name = "sparse|medium|dense")]
        density: Option<String>,
        #[arg(long, value_name = "YYYY-MM")]
        date_from: Option<String>,
        #[arg(long, value_name = "YYYY-MM")]
        date_to: Option<String>,
        #[arg(long, value_name = "TEXT")]
        copyright: Option<String>,
        #[arg(long, value_name = "N")]
        sample_size: Option<usize>,
        /// Include indoor captures (default is outdoor only).
        #[arg(long)]
        include_indoor: bool,
        #[arg(long, value_name = "FILE")]
        seed_file: Option<String>,
    },
    /// Poll a job until it reaches a terminal state.
    Poll {
        job_id: String,
        #[arg(long, default_value_t = 1000)]
        interval_ms: u64,
    },
    /// Cancel a running area job.
    Cancel { job_id: String },
    /// Download a finished job's result files into an output directory.
    Result {
        job_id: String,
        #[arg(short, long)]
        output: String,
    },
}

#[derive(Subcommand)]
enum StrategyCommands {
    List {},
}

#[derive(Subcommand)]
enum WorkersCommands {
    /// List and control p4 executors registered on the local controller.
    P4 {
        #[command(subcommand)]
        command: WorkerP4Commands,
    },
    /// Open or close the p4 pairing window on the local controller.
    Pairing {
        #[command(subcommand)]
        command: WorkerPairingCommands,
    },
    /// List registered worker nodes.
    List {},
    /// Pause a worker node.
    Pause { node_id: String },
    /// Resume a paused worker node.
    Resume { node_id: String },
    /// Create a distributed download job for connected workers.
    Job {
        #[command(subcommand)]
        command: WorkerJobCommands,
    },
}

#[derive(Subcommand)]
enum WorkerP4Commands {
    List,
    Control {
        node_id: String,
        #[arg(value_parser = ["pause", "resume", "drain", "stop"])]
        directive: String,
    },
}

#[derive(Subcommand)]
enum WorkerPairingCommands {
    Open,
    Close,
}

#[derive(Subcommand)]
enum WorkerJobCommands {
    /// List the newest distributed jobs from the controller.
    List {
        #[arg(long, default_value_t = 10)]
        limit: usize,
    },
    /// Retired: the legacy LAN job carried GSV downloads, which now run as
    /// acquisition tasks (`download`). The command says so and stops.
    Create {
        #[arg(short, long)]
        input: Vec<String>,
        #[arg(long, default_value = "")]
        inline: String,
        /// Final output directory on the controller. Workers always upload artifacts back.
        #[arg(short, long, default_value = "")]
        output: String,
        #[arg(long, default_value_t = 3)]
        zoom: u8,
        #[arg(long, default_value = "2048x1024")]
        resize: String,
        #[arg(long, default_value_t = 95)]
        jpeg_quality: u8,
        #[arg(long)]
        overwrite: bool,
        #[arg(long)]
        depth_maps: bool,
        #[arg(long, action = clap::ArgAction::Set, num_args = 0..=1, default_missing_value = "true")]
        depth_map_metadata: Option<bool>,
        #[arg(long, default_value = DEFAULT_TEMPLATE)]
        naming_template: String,
        /// Optional task name (max 120 chars) shown in job dashboards and summaries.
        #[arg(long, default_value = "")]
        name: String,
    },
    /// Poll a distributed job until terminal.
    Poll {
        job_id: String,
        #[arg(long, default_value_t = 1000)]
        interval_ms: u64,
    },
    /// Cancel a distributed job.
    Cancel { job_id: String },
}

#[derive(Subcommand)]
enum ApprovalsCommands {
    /// List pending approvals, or every approval of this service run with --all.
    List {
        #[arg(long)]
        all: bool,
        #[arg(long)]
        json: bool,
    },
    /// Approve one, after confirming on this terminal.
    Approve { id: String },
    /// Deny one.
    Deny { id: String },
    /// List the approvals kept across requests (code modules approved by SHA-256) and the trusted directories.
    Recorded {
        #[arg(long)]
        json: bool,
    },
    /// Withdraw a recorded module approval; the next request to load that file asks again.
    Withdraw { sha256: String },
    /// Put an edited approvals.yml in force, after confirming its diff on this terminal.
    Reload {},
}

#[derive(Subcommand)]
enum PluginCommands {
    /// Install from github:<owner>/<repo>[@<tag>] or a .panoplugin file, after showing the install warning.
    Install {
        source: String,
        /// Accept the install warning without asking, for scripted lab setups.
        #[arg(long)]
        accept_warning: bool,
    },
    /// Show and accept an install that an MCP client or another session asked for.
    Confirm { install_id: String },
    /// List installed community plugins with their state, and pending installs.
    List {
        #[arg(long)]
        json: bool,
    },
    /// Enable a plugin disabled from the app or with `plugin disable`.
    Enable { id: String },
    /// Disable a plugin. Running calls finish first, unless --now cancels them.
    Disable {
        id: String,
        #[arg(long)]
        now: bool,
    },
    /// Uninstall a plugin, or one version of it.
    Uninstall {
        id: String,
        #[arg(long)]
        version: Option<String>,
    },
}

#[derive(Subcommand)]
enum CredentialCommands {
    /// Show Mapillary credential presence on the local controller.
    Status,
    /// Ask the local controller to validate the configured credential with Mapillary.
    Check,
    /// Save the Mapillary token from a local environment variable to the desktop keychain.
    Set {
        #[arg(long, value_name = "VARIABLE")]
        from_env: String,
    },
    /// Clear the Mapillary token stored in the desktop keychain.
    Clear,
}

#[derive(Subcommand)]
enum ConfigCommands {
    Show {},
    Set {
        #[command(subcommand)]
        command: ConfigSetCommands,
    },
}

#[derive(Subcommand)]
enum ConfigSetCommands {
    ServerUrl { value: String },
    PairingCode { value: String },
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();
    let logger = match panoon_lib::observability::initialize("cli") {
        Ok(logger) => logger,
        Err(error) => { eprintln!("PanoOn LOG_INITIALIZATION_FAILED: {}", panoon_lib::observability::redaction::text(&error.to_string())); std::process::exit(74); }
    };
    let result = run_cli(cli).await;
    let result = panoon_lib::observability::observe("cli", json!({}), result);
    let closed = logger.close();
    if let Err(error) = result { eprintln!("{}", panoon_lib::observability::event::render_error(error)); std::process::exit(1); }
    if let Err(error) = closed { eprintln!("PanoOn LOG_CLOSE_FAILED: {}", panoon_lib::observability::redaction::text(&error.to_string())); std::process::exit(74); }
    Ok(())
}

#[derive(Subcommand)]
enum DiagnosticsCommands {
    Status,
    List,
    Export {
        #[arg(long, conflicts_with = "incident_id")]
        run_id: Option<String>,
        #[arg(long, conflicts_with = "run_id")]
        incident_id: Option<String>,
        #[arg(long)]
        output: PathBuf,
    },
}

async fn run_cli(cli: Cli) -> anyhow::Result<()> {
    match &cli.command {
        Commands::Acquisition { command } => {
            acquisition::run(&resolve_server(&cli), command).await?;
        }
        Commands::Diagnostics { command } => {
            let logger = panoon_lib::observability::global()?;
            let result = match command {
                DiagnosticsCommands::Status => logger.status()?,
                DiagnosticsCommands::List => panoon_lib::observability::export::list_reports(&logger.root, 0, 100)?,
                DiagnosticsCommands::Export { run_id, incident_id, output } => {
                    if !output.is_absolute() { anyhow::bail!("--output 必须为绝对路径"); }
                    logger.flush()?;
                    let report = panoon_lib::observability::export::create_report(&logger.root, &logger.identity, json!({}),
                        panoon_lib::observability::export::ReportScope { scope: if incident_id.is_some() {"incident"} else {"run"}.into(),
                            run_id: run_id.clone(), incident_id: incident_id.clone(), ..Default::default() })?;
                    panoon_lib::observability::export::save_report(&logger.root, report["reportId"].as_str().ok_or_else(|| anyhow::anyhow!("报告缺少标识"))?, output)?;
                    json!({"path": output, "reportId": report["reportId"], "completeForRequestedScope": report["completeForRequestedScope"]})
                }
            };
            println!("{}", serde_json::to_string_pretty(&result)?);
        }
        Commands::Metadata { action, workspace, session, provider, name, operation_modules, extensions,
            extensions_dir, extension_path, extension_python, create_environment, install_dependencies,
            output_dir, output_file, formats, bbox, input, recipe, revision, page, workers, proxy_port, timeout_secs, retries, cancel_after_ms } => {
            let document: Value = match recipe {
                Some(path) => serde_json::from_slice(&fs::read(path)?)?,
                None if ["process", "preview", "validate", "session-process", "session-preview", "session-validate", "flow-import", "flow-export"].contains(&action.as_str()) => anyhow::bail!("处理或验证元信息需要 --recipe JSON 文件"),
                None => json!([]),
            };
            let is_flow = document["format"] == "panoon-flow" || document["format"] == "panoone-flow";
            let document_provider = document.get("provider").and_then(Value::as_str);
            let request_provider = provider.as_deref().or(document_provider).or_else(|| (!is_flow).then_some("mapillary"));
            let steps = if document.is_array() { document.clone() } else {
                document.get("steps").filter(|value| value.is_array()).cloned()
                    .ok_or_else(|| anyhow::anyhow!("recipe 需要使用步骤数组或包含 steps 的流程对象"))?
            };
            let mut selected_modules = if is_flow { vec![] } else { document.get("operationModules").and_then(Value::as_array).cloned().unwrap_or_default() };
            if let Some(path) = recipe {
                let parent = fs::canonicalize(path)?.parent().map(PathBuf::from)
                    .ok_or_else(|| anyhow::anyhow!("流程文件没有有效的父目录"))?;
                for module in &mut selected_modules {
                    let value = module.as_str().ok_or_else(|| anyhow::anyhow!("operationModules 需要使用文件路径数组"))?;
                    if !PathBuf::from(value).is_absolute() { *module = json!(parent.join(value)); }
                }
            }
            selected_modules.extend(operation_modules.iter().map(|path| json!(path)));
            let mut selected_extensions = if is_flow { vec![] } else { document.get("extensions").and_then(Value::as_array).cloned().unwrap_or_default() };
            selected_extensions.extend(extensions.iter().map(|value| json!(value)));
            let mut request_action = action.replace('-', "_");
            if request_action == "export" { request_action = "session_export".to_string(); }
            if *session && ["import", "inspect", "process", "preview", "validate"].contains(&request_action.as_str()) {
                request_action = format!("session_{request_action}");
            }
            if workspace.is_none() && !["operations", "extension_install", "extension_list", "extension_validate", "flow_import", "flow_export"].contains(&request_action.as_str()) {
                anyhow::bail!("此元信息操作需要 --workspace 指定目录");
            }
            if request_action == "session_export" && output_dir.is_none() { anyhow::bail!("导出结果需要 --output-dir"); }
            if request_action == "flow_export" && output_file.is_none() { anyhow::bail!("导出流程需要 --output-file"); }
            let recipe_path = recipe.as_ref().map(fs::canonicalize).transpose()?;
            let flow_path = if is_flow && request_action != "flow_import" { recipe_path.clone() } else { None };
            let file_path = if request_action == "flow_import" { recipe_path.clone() } else { output_file.as_ref().map(PathBuf::from) };
            let session_target = workspace.as_ref().map(PathBuf::from);
            let parent_dir = if request_action == "session_create" {
                let target = session_target.as_ref().expect("session_create 已验证 workspace");
                if !target.is_absolute() { anyhow::bail!("新 session 的 --workspace 需要使用绝对目录"); }
                Some(target.parent().ok_or_else(|| anyhow::anyhow!("session 目录没有有效的父目录"))?)
            } else { None };
            let result_name = name.clone().or_else(|| if request_action == "session_create" {
                session_target.as_ref().and_then(|path| path.file_name()).map(|value| value.to_string_lossy().to_string())
            } else { None });
            let mut flow_document = if document.is_object() { document.clone() } else {
                json!({"format": "panoon-flow", "schemaVersion": 1, "provider": request_provider,
                    "name": result_name.as_deref().unwrap_or("元信息流程"), "steps": steps})
            };
            if request_action == "flow_export" && !is_flow {
                flow_document["operationModules"] = json!(selected_modules);
                flow_document["extensions"] = json!(selected_extensions);
                flow_document["extensionsDir"] = json!(extensions_dir);
                flow_document["extensionPython"] = json!(extension_python);
            }
            let cancel = Arc::new(AtomicBool::new(false));
            let interrupt = cancel.clone();
            let cancel_delay = *cancel_after_ms;
            let listener = tokio::spawn(async move {
                tokio::select! {
                    result = tokio::signal::ctrl_c() => { if result.is_ok() { interrupt.store(true, Ordering::SeqCst); } },
                    _ = tokio::time::sleep(Duration::from_millis(cancel_delay)), if cancel_delay > 0 => { interrupt.store(true, Ordering::SeqCst); },
                }
            });
            let result = panoon_lib::metadata::run_metadata(json!({
                "action": request_action, "workspaceDir": workspace, "bbox": bbox, "inputPaths": input,
                "steps": steps, "revision": revision, "page": page, "workers": workers,
                "provider": request_provider, "name": result_name, "parentDir": parent_dir,
                "flowPath": flow_path, "path": file_path, "flow": flow_document,
                "outputDir": output_dir, "formats": formats,
                "operationModules": selected_modules, "extensions": selected_extensions,
                "extensionsDir": extensions_dir, "extensionPath": extension_path, "extensionPython": extension_python,
                "createEnvironment": create_environment, "installDependencies": install_dependencies,
                "timeoutSecs": timeout_secs, "retries": retries,
                "proxyUrl": proxy_port.map(|port| format!("http://127.0.0.1:{port}")),
            }), &cancel, |event| { eprintln!("{event}"); }).await;
            listener.abort();
            println!("{}", serde_json::to_string_pretty(&result?)?);
        }
        Commands::Workflow { action, path, parameters } => {
            let mut values = serde_json::Map::new();
            for parameter in parameters {
                let (name, encoded) = parameter.split_once('=')
                    .ok_or_else(|| anyhow::anyhow!("--param 需要使用 NAME=JSON"))?;
                let value = serde_json::from_str(encoded)
                    .unwrap_or_else(|_| Value::String(encoded.to_owned()));
                if values.insert(name.to_owned(), value).is_some() {
                    anyhow::bail!("重复的工作流参数 {name}");
                }
            }
            let result = panoon_lib::metadata::run_metadata(json!({
                "action": format!("workflow_{action}"), "path": path, "parameters": values,
            }), &AtomicBool::new(false), |event| { eprintln!("{event}"); }).await?;
            println!("{}", serde_json::to_string_pretty(&result)?);
        }
        Commands::RestoreProjectManifest { workspace, version } => {
            let version = version.parse::<u8>()?;
            let result = panoon_lib::metadata::run_metadata(json!({
                "action": "session_restore_manifest", "workspaceDir": workspace, "version": version,
            }), &AtomicBool::new(false), |event| { eprintln!("{event}"); }).await?;
            println!("{}", serde_json::to_string_pretty(&result)?);
        }
        Commands::ValidateTransferPlan { path } => {
            use panoon_lib::core::transfer_plan::TransferPlan;
            let plan = if path.as_os_str() == "-" {
                TransferPlan::read(std::io::stdin().lock())?
            } else {
                TransferPlan::read(fs::File::open(path)?)?
            };
            println!("{}", json!({"valid": true, "asset": plan.document()["asset"]["kind"]}));
        }
        Commands::Parse { input, inline } => {
            let client = kernel_api::KernelClient::for_cli(&resolve_server(&cli)).map_err(errstr)?;
            let parsed = gsv_download::parse_inputs(&client, input, inline).await?;
            println!("unique panoids: {}", parsed.ids.len());
            println!("duplicates: {}", parsed.duplicates);
            for panoid in parsed.ids.iter().take(8) {
                println!("  {panoid}");
            }
        }
        Commands::VerifyDownloadIndex { output_dir } => {
            if !output_dir.is_absolute() || !panoon_lib::core::DownloadIndex::path(output_dir).is_file() {
                anyhow::bail!("--output-dir 需要指定包含下载索引的绝对输出目录");
            }
            let report = panoon_lib::core::DownloadIndex::open(output_dir)?.verify_assets()?;
            println!("{}", serde_json::to_string(&report)?);
        }
        Commands::Download {
            provider,
            mapillary_size,
            mapillary_metadata_dir,
            mapillary_metadata_file,
            mapillary_image_subdir,
            source_size_mode,
            bbox,
            input,
            output,
            inline,
            zoom,
            resize,
            workers,
            auto_workers,
            overwrite,
            metadata_retries,
            tile_retries,
            timeout_secs,
            proxy_port,
            jpeg_quality,
            depth_maps,
            depth_map_metadata,
            naming_template,
            cancel_after_ms,
            resume,
            retry_failed,
            categories,
        } => {
            run_download_command(
                &cli,
                &DownloadArgs {
                    provider: provider.clone(),
                    mapillary_size: mapillary_size.clone(),
                    mapillary_metadata_dir: mapillary_metadata_dir.clone(),
                    mapillary_metadata_file: mapillary_metadata_file.clone(),
                    mapillary_image_subdir: mapillary_image_subdir.clone(),
                    source_size_mode: source_size_mode.clone(),
                    bbox: bbox.clone(),
                    input: clone(input),
                    output: output.clone(),
                    inline: inline.clone(),
                    zoom: *zoom,
                    resize: resize.clone(),
                    workers: *workers,
                    auto_workers: *auto_workers,
                    overwrite: *overwrite,
                    metadata_retries: *metadata_retries,
                    tile_retries: *tile_retries,
                    timeout_secs: *timeout_secs,
                    proxy_port: *proxy_port,
                    jpeg_quality: *jpeg_quality,
                    depth_maps: *depth_maps,
                    depth_map_metadata: *depth_map_metadata,
                    naming_template: naming_template.clone(),
                    cancel_after_ms: *cancel_after_ms,
                    resume: *resume,
                    retry_failed: *retry_failed,
                    categories: categories.clone(),
                },
            )
            .await?;
        }
        Commands::Status {} => {
            let server_url = resolve_server(&cli);
            let status = service::check_service_status(&server_url)
                .await
                .map_err(errstr)?;
            print_service_status(&status);
        }
        Commands::Area { command } => match command {
            AreaCommands::Strategy {
                command: StrategyCommands::List {},
            } => {
                run_area_strategy_list(&cli).await?;
            }
            AreaCommands::TilesPlan {
                bounds,
                bounds_file,
            } => {
                run_area_tiles_plan(&cli, bounds.as_ref(), bounds_file.as_ref()).await?;
            }
            AreaCommands::Start {
                bounds,
                bounds_file,
                strategy,
                search_mode,
                legacy_compatibility,
                distance_m,
                density,
                date_from,
                date_to,
                copyright,
                sample_size,
                include_indoor,
                seed_file,
            } => {
                run_area_start(
                    &cli,
                    bounds.as_ref(),
                    bounds_file.as_ref(),
                    strategy.as_ref(),
                    search_mode.as_ref(),
                    *legacy_compatibility,
                    *distance_m,
                    density.as_ref(),
                    date_from.as_ref(),
                    date_to.as_ref(),
                    copyright.as_ref(),
                    *sample_size,
                    *include_indoor,
                    seed_file.as_ref(),
                )
                .await?;
            }
            AreaCommands::Poll {
                job_id,
                interval_ms,
            } => {
                run_area_poll(&cli, job_id, *interval_ms).await?;
            }
            AreaCommands::Cancel { job_id } => {
                run_area_cancel(&cli, job_id).await?;
            }
            AreaCommands::Result { job_id, output } => {
                run_area_result(&cli, job_id, output).await?;
            }
        },
        Commands::Workers { command } => match command {
            WorkersCommands::P4 { command } => {
                let client = kernel_api::KernelClient::for_cli(&resolve_server(&cli)).map_err(errstr)?;
                let reply = match command {
                    WorkerP4Commands::List => client.get("/v2/nodes/executors").await,
                    WorkerP4Commands::Control { node_id, directive } => {
                        anyhow::ensure!(!node_id.is_empty() && node_id.len() <= 128
                            && node_id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')),
                            "invalid p4 executor ID");
                        client.post(&format!("/v2/nodes/executors/{node_id}/{directive}"), &json!({})).await
                    }
                }.map_err(errstr)?;
                println!("{}", serde_json::to_string_pretty(&reply)?);
            }
            WorkersCommands::Pairing { command } => {
                let action = match command {
                    WorkerPairingCommands::Open => "open",
                    WorkerPairingCommands::Close => "close",
                };
                let client = kernel_api::KernelClient::for_cli(&resolve_server(&cli)).map_err(errstr)?;
                let reply = client.post(&format!("/v2/nodes/pairing/{action}"), &serde_json::json!({})).await.map_err(errstr)?;
                println!("{}", serde_json::to_string_pretty(&reply)?);
            }
            WorkersCommands::List {} => run_workers_list(&cli).await?,
            WorkersCommands::Pause { node_id } => run_worker_pause(&cli, node_id, true).await?,
            WorkersCommands::Resume { node_id } => run_worker_pause(&cli, node_id, false).await?,
            WorkersCommands::Job { command } => match command {
                WorkerJobCommands::List { limit } => run_worker_job_list(&cli, *limit).await?,
                WorkerJobCommands::Create { .. } => {
                    anyhow::bail!("{}；请改用 panoon-tui download", panoon_lib::core::GSV_ACQUISITION_ONLY);
                }
                WorkerJobCommands::Poll {
                    job_id,
                    interval_ms,
                } => {
                    run_worker_job_poll(&cli, job_id, *interval_ms).await?;
                }
                WorkerJobCommands::Cancel { job_id } => {
                    run_worker_job_cancel(&cli, job_id).await?;
                }
            },
        },
        Commands::Config { command } => match command {
            ConfigCommands::Show {} => {
                let config = cli_config::load()?;
                print_config(&config, &cli);
            }
            ConfigCommands::Set { command } => {
                let mut config = cli_config::load()?;
                match command {
                    ConfigSetCommands::ServerUrl { value } => {
                        config.server_url = normalize_server_url(value);
                    }
                    ConfigSetCommands::PairingCode { value } => {
                        config.pairing_code.clone_from(value);
                    }
                }
                cli_config::save(&config)?;
                println!("config updated");
            }
        },
        Commands::Approvals { command } => run_approvals(&cli, command).await?,
        Commands::Plugin { command } => run_plugin(&cli, command).await?,
        Commands::Credentials { command } => run_credentials(&cli, command).await?,
        Commands::History { limit } => {
            let config = cli_config::load()?;
            let list = config.history.iter().take(*limit);
            if list.clone().count() == 0 {
                println!("no recent history");
                return Ok(());
            }
            for entry in list {
                println!(
                    "{:>4} {:<12} {:<24} {:<12} {}",
                    format_timestamp(entry.started_at_millis),
                    entry.kind,
                    entry.state,
                    entry.id,
                    entry.summary.as_deref().unwrap_or("")
                );
            }
        }
    }
    Ok(())
}

struct DownloadArgs {
    provider: String,
    mapillary_size: String,
    mapillary_metadata_dir: Option<String>,
    mapillary_metadata_file: Option<String>,
    mapillary_image_subdir: String,
    source_size_mode: String,
    bbox: Vec<f64>,
    input: Vec<String>,
    output: String,
    inline: String,
    zoom: u8,
    resize: String,
    workers: usize,
    auto_workers: bool,
    overwrite: bool,
    metadata_retries: u32,
    tile_retries: u32,
    timeout_secs: u64,
    proxy_port: Option<u16>,
    jpeg_quality: u8,
    depth_maps: bool,
    depth_map_metadata: Option<bool>,
    naming_template: String,
    cancel_after_ms: u64,
    resume: bool,
    retry_failed: bool,
    categories: Option<String>,
}

async fn run_download_command(cli: &Cli, args: &DownloadArgs) -> anyhow::Result<()> {
    // GSV downloads have no in-process engine since M5.
    if args.provider == "google" {
        return gsv_download::run(&resolve_server(cli), args).await;
    }
    let proxy_url = match args.proxy_port {
        Some(port) => Some(loopback_proxy_url(port)?),
        None => None,
    };
    let (resize_width, resize_height) = parse_resize(&args.resize)?;
    let mut input_paths = args.input.clone();
    let mut inline = args.inline.clone();

    if args.retry_failed {
        let categories = args
            .categories
            .as_deref()
            .map(|value| {
                value
                    .split(',')
                    .map(|part| part.trim().to_string())
                    .filter(|part| !part.is_empty())
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let path = find_failed_list(&args.output)?;
        if path.extension().and_then(|ext| ext.to_str()) == Some("json") {
            let text = fs::read_to_string(&path)?;
            let entries: Vec<FailedRetryEntry> = serde_json::from_str(&text)?;
            if entries.iter().any(|entry| entry.provider != args.provider) {
                anyhow::bail!("重试记录的数据来源与 --provider 不一致");
            }
            let panoids = entries
                .into_iter()
                .filter(|entry| categories.is_empty() || categories.contains(&entry.category))
                .map(|entry| entry.panoid)
                .collect::<Vec<_>>();
            let categories_summary = numbers_of_categories(&categories);
            if panoids.is_empty() {
                anyhow::bail!(
                    "no failed panoids matched the retry filters{categories_summary}; rerun to confirm"
                );
            }
            inline = panoids.join("\n");
            input_paths.clear();
        } else {
            input_paths = vec![path.to_string_lossy().to_string()];
            inline.clear();
        }
    }

    let config = JobConfig {
        indexed_output: false,
        diagnostics_context: serde_json::json!({}),
        provider: args.provider.clone(),
        mapillary: panoon_lib::core::MapillaryOptions {
            image_size: args.mapillary_size.clone(),
            metadata_dir: args.mapillary_metadata_dir.clone(),
            metadata_file: args.mapillary_metadata_file.clone(),
            image_subdir: args.mapillary_image_subdir.clone(),
            bbox: if args.bbox.is_empty() || args.retry_failed { None } else {
                Some(args.bbox.clone().try_into().map_err(|_| anyhow::anyhow!("bbox 需要 west,south,east,north"))?)
            },
            ..Default::default()
        },
        input_paths,
        inline_panoids: inline,
        output_dir: args.output.clone(),
        source_size_mode: args.source_size_mode.clone(),
        zoom: args.zoom,
        resize_width,
        resize_height,
        workers: args.workers,
        auto_workers: args.auto_workers,
        overwrite: args.overwrite,
        metadata_retries: args.metadata_retries,
        tile_retries: args.tile_retries,
        request_timeout_secs: args.timeout_secs,
        jpeg_quality: args.jpeg_quality,
        panorama_metadata: Default::default(),
        save_depth_maps: args.depth_maps,
        save_depth_map_metadata: args.depth_map_metadata.unwrap_or(args.depth_maps),
        naming_template: args.naming_template.clone(),
        proxy_url,
        no_proxy: None,
    };

    let (config, panoids, initial_snapshot) = if args.resume {
        let restored = panoon_lib::core::prepare_indexed_resume(config, None)?;
        (restored.config, Vec::new(), restored.snapshot)
    } else {
        panoon_lib::core::validate_download_source(&config)?;
        let parsed = parse_panoids_from_config(&config)?;
        if parsed.count == 0 && config.mapillary.bbox.is_none() {
            anyhow::bail!("no panoids to download");
        }
        let snapshot = JobSnapshot::new(format!("tui-{}", uuid::Uuid::new_v4()), parsed.count, args.output.clone());
        (config, parsed.panoids, snapshot)
    };

    if args.retry_failed || args.resume {
        println!("source panoids: {}", initial_snapshot.total);
    }

    let total = initial_snapshot.total;
    let snapshot = Arc::new(Mutex::new(initial_snapshot));
    let cancel = Arc::new(AtomicBool::new(false));
    let interrupt = Arc::clone(&cancel);
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() { interrupt.store(true, Ordering::SeqCst); }
    });
    if args.cancel_after_ms > 0 {
        let cancel_for_timer = Arc::clone(&cancel);
        let snapshot_for_timer = Arc::clone(&snapshot);
        let cancel_after_ms = args.cancel_after_ms;
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(cancel_after_ms)).await;
            cancel_for_timer.store(true, Ordering::SeqCst);
            let mut snap = snapshot_for_timer.lock().unwrap();
            if !matches!(snap.state.as_str(), "completed" | "cancelled" | "failed") {
                snap.state = "cancelling".to_string();
            }
            if snap.cancelling_started_at_millis.is_none() {
                snap.cancelling_started_at_millis = Some(Utc::now().timestamp_millis());
            }
            snap.last_cancel_check_millis = Some(Utc::now().timestamp_millis());
        });
    }
    let progress = ProgressBar::new(total as u64);
    progress.set_style(
        ProgressStyle::with_template(
            "{spinner:.green} [{elapsed_precise}] {wide_bar:.green/white} {pos}/{len} {msg}",
        )?
        .progress_chars("=>-"),
    );

    let poll_snapshot = Arc::clone(&snapshot);
    let poll_bar = progress.clone();
    let poller = tokio::spawn(async move {
        loop {
            let snap = poll_snapshot.lock().unwrap().clone();
            poll_bar.set_length(snap.total as u64);
            poll_bar.set_position(snap.completed as u64);
            if snap.total == 0 && snap.stage == "metadata" {
                let discovery = snap.stage_progress.iter().find(|stage| stage.key == "metadata");
                poll_bar.set_message(discovery.map(|stage| format!("Mapillary 元信息 {}/{}", stage.completed, stage.total)).unwrap_or_default());
            } else {
                poll_bar.set_message(format!(
                    "{:.1} img/min restored={} run_success={} success={} failed={} exists={}",
                    snap.images_per_minute, snap.restored_completed, snap.run_success, snap.success, snap.failed, snap.exists
                ));
            }
            if matches!(snap.state.as_str(), "completed" | "cancelled" | "failed") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
    });

    run_download(config, panoids, Arc::clone(&snapshot), cancel).await;
    let _ = poller.await;
    progress.finish();
    let snap = snapshot.lock().unwrap().clone();
    println!(
        "done state={} success={} failed={} exists={} no_metadata={} no_streetview={}",
        snap.state, snap.success, snap.failed, snap.exists, snap.no_metadata, snap.no_streetview
    );
    if let (Some(requested_at), Some(finished_at)) =
        (snap.cancelling_started_at_millis, snap.finished_at_millis)
    {
        println!(
            "cancel_timing requested_at_millis={} finished_at_millis={} latency_millis={}",
            requested_at,
            finished_at,
            finished_at.saturating_sub(requested_at)
        );
    }
    if let Some(path) = snap.manifest_path {
        println!("manifest: {path}");
    }
    if let Some(path) = snap.failed_list_path {
        println!("failed list: {path}");
    }
    if let Some(path) = snap.failed_retry_path {
        println!("failed retries: {path}");
    }

    record_history_best_effort(HistoryEntry {
        kind: "download".to_string(),
        id: snap.id.clone(),
        command: "download".to_string(),
        state: snap.state.clone(),
        started_at_millis: snap.started_at_millis,
        finished_at_millis: snap.finished_at_millis,
        output_dir: Some(args.output.clone()),
        summary: Some(format!(
            "success={} failed={} exists={}",
            snap.success, snap.failed, snap.exists
        )),
    });
    for error in &snap.recent_errors { eprintln!("{error}"); }
    if snap.state == "failed" || snap.failed > 0 {
        anyhow::bail!("下载任务包含失败记录，请查看错误信息和重试清单");
    }
    Ok(())
}

fn find_failed_list(output_dir: &str) -> anyhow::Result<PathBuf> {
    let dir = PathBuf::from(output_dir);
    let retries = dir.join("failed_retries.json");
    if retries.exists() {
        return Ok(retries);
    }
    let plain = dir.join("failed_panoids.txt");
    if plain.exists() {
        return Ok(plain);
    }
    anyhow::bail!(
        "no failed panoid list found in {} (expected failed_retries.json or failed_panoids.txt)",
        output_dir
    )
}

fn numbers_of_categories(categories: &[String]) -> String {
    if categories.is_empty() {
        String::new()
    } else {
        format!(" for categories [{}]", categories.join(", "))
    }
}

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

fn print_service_status(status: &Value) {
    println!("server:  {}", status["serverUrl"].as_str().unwrap_or(""));
    println!(
        "ok:      {}  health={}  version={}  latency={}ms",
        status["ok"].as_bool().unwrap_or(false),
        status["healthOk"].as_bool().unwrap_or(false),
        status["versionOk"].as_bool().unwrap_or(false),
        status["latencyMs"].as_u64().unwrap_or(0)
    );
    println!("message: {}", status["message"].as_str().unwrap_or(""));
    let version = &status["version"];
    if version.is_object() {
        println!(
            "backend: {} {}",
            version["name"].as_str().unwrap_or(""),
            version["version"].as_str().unwrap_or("")
        );
        if let Some(build) = version["buildId"].as_str() {
            if !build.is_empty() {
                println!("build:   {build}");
            }
        }
        if let Some(features) = version["features"].as_array() {
            println!(
                "features: {}",
                features
                    .iter()
                    .map(|f| f.as_str().unwrap_or(""))
                    .collect::<Vec<_>>()
                    .join(", ")
            );
        }
        if let Some(area) = version["areaMetadata"].as_object() {
            println!(
                "area:    concurrency={} fetchTimeoutMs={}",
                area["concurrency"].as_u64().unwrap_or(0),
                area["fetchTimeoutMs"].as_u64().unwrap_or(0)
            );
            if let Some(items) = area.get("strategies").and_then(Value::as_array) {
                let strategies = items
                    .iter()
                    .map(|item| {
                        item["key"]
                            .as_str()
                            .or_else(|| item.as_str())
                            .unwrap_or("?")
                            .to_string()
                    })
                    .collect::<Vec<_>>();
                println!("strategies: {}", strategies.join(", "));
            }
        }
        if let Some(distributed) = version["distributed"].as_object() {
            println!(
                "workers: protocol={}",
                distributed["protocolVersion"].as_str().unwrap_or("")
            );
        }
    }
}

// ---------------------------------------------------------------------------
// area
// ---------------------------------------------------------------------------

async fn run_area_strategy_list(cli: &Cli) -> anyhow::Result<()> {
    let server_url = resolve_server(cli);
    let status = service::check_service_status(&server_url)
        .await
        .map_err(errstr)?;
    let strategies = status["version"]["areaMetadata"]["strategies"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    if strategies.is_empty() {
        anyhow::bail!(
            "backend did not advertise area strategies (is the local service new enough?)"
        );
    }
    println!("{:<18} {}", "key", "label");
    for strategy in strategies {
        let key = strategy["key"]
            .as_str()
            .or_else(|| strategy.as_str())
            .unwrap_or("?");
        println!("{:<18} {}", key, strategy["name"].as_str().unwrap_or(""));
    }
    Ok(())
}

async fn run_area_tiles_plan(
    cli: &Cli,
    bounds: Option<&String>,
    bounds_file: Option<&String>,
) -> anyhow::Result<()> {
    let region = parse_bounds(bounds, bounds_file)?;
    let server_url = resolve_server(cli);
    let plan = service::tiles_plan(&server_url, serde_json::to_value(region)?)
        .await
        .map_err(errstr)?;
    println!("{}", serde_json::to_string_pretty(&plan)?);
    Ok(())
}

/// Area options start from the shared legacy policy defaults; the CLI only
/// overrides the fields the operator passed explicitly.
fn area_metadata_options(
    include_indoor: bool,
    search_mode: Option<&String>,
    legacy_compatibility: Option<bool>,
) -> service::AreaMetadataOptions {
    let mut options = service::AreaMetadataOptions::default();
    options.outdoor_only = !include_indoor;
    if let Some(mode) = search_mode {
        options.search_mode = mode.clone();
    }
    if let Some(legacy) = legacy_compatibility {
        options.legacy_compatibility = legacy;
    }
    options
}

async fn run_area_start(
    cli: &Cli,
    bounds: Option<&String>,
    bounds_file: Option<&String>,
    strategy: Option<&String>,
    search_mode: Option<&String>,
    legacy_compatibility: Option<bool>,
    distance_m: Option<f64>,
    density: Option<&String>,
    date_from: Option<&String>,
    date_to: Option<&String>,
    copyright: Option<&String>,
    sample_size: Option<usize>,
    include_indoor: bool,
    seed_file: Option<&String>,
) -> anyhow::Result<()> {
    let region = parse_bounds(bounds, bounds_file)?;
    let distance = match (distance_m, density) {
        (Some(m), _) => m,
        (None, Some(name)) => density_to_meters(name)?,
        (None, None) => 463.0,
    };
    let seed_points = if let Some(path) = seed_file {
        Some(parse_seed_file(path)?)
    } else {
        None
    };
    let options = area_metadata_options(include_indoor, search_mode, legacy_compatibility);
    let request = AreaMetadataRequest {
        collection: Default::default(),
        strategy: strategy.map(|value| value.to_string()),
        bounds_coordinates: region.bounds_coordinates,
        region_geometry: region.region_geometry,
        bbox: region.bbox,
        crawling_distance_meters: distance,
        options: options.clone(),
        filters: service::AreaMetadataFilters {
            date: service::AreaDateFilter {
                from: date_from.cloned().unwrap_or_default(),
                to: date_to.cloned().unwrap_or_default(),
            },
            copyright: copyright.cloned().unwrap_or_default(),
            sample_size: sample_size.unwrap_or(0),
        },
        seed_points,
    };
    let started = Utc::now().timestamp_millis();
    let server_url = resolve_server(cli);
    let snapshot = service::area_job_start(&server_url, &request)
        .await
        .map_err(errstr)?;
    let job_id = snapshot["jobId"]
        .as_str()
        .map(|value| value.to_string())
        .ok_or_else(|| anyhow::anyhow!("backend did not return a job id: {snapshot}"))?;
    println!("started area job {job_id}");
    print_area_snapshot(&snapshot);

    record_history_best_effort(HistoryEntry {
        kind: "area".to_string(),
        id: job_id.clone(),
        command: "area-start".to_string(),
        state: snapshot["state"].as_str().unwrap_or("running").to_string(),
        started_at_millis: started,
        finished_at_millis: None,
        output_dir: None,
        summary: Some(format!(
            "strategy={} searchMode={} legacyCompatibility={} distance={distance}m",
            strategy
                .map(|s| s.to_string())
                .unwrap_or_else(|| "default".to_string()),
            options.search_mode,
            options.legacy_compatibility
        )),
    });
    Ok(())
}

async fn run_area_poll(cli: &Cli, job_id: &str, interval_ms: u64) -> anyhow::Result<()> {
    let server_url = resolve_server(cli);
    loop {
        let snapshot = service::area_job_snapshot(&server_url, job_id)
            .await
            .map_err(errstr)?;
        print_area_snapshot(&snapshot);
        let state = snapshot["state"].as_str().unwrap_or("unknown");
        if matches!(
            state,
            "completed" | "completed_with_errors" | "failed" | "cancelled"
        ) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(interval_ms)).await;
    }
    Ok(())
}

async fn run_area_cancel(cli: &Cli, job_id: &str) -> anyhow::Result<()> {
    let server_url = resolve_server(cli);
    let snapshot = service::area_job_cancel(&server_url, job_id)
        .await
        .map_err(errstr)?;
    println!("cancelled area job {job_id}");
    print_area_snapshot(&snapshot);
    Ok(())
}

async fn run_area_result(cli: &Cli, job_id: &str, output: &str) -> anyhow::Result<()> {
    let server_url = resolve_server(cli);
    let result = service::area_job_result(&server_url, job_id)
        .await
        .map_err(errstr)?;
    let written = service::write_area_result(&result, output).map_err(errstr)?;
    println!("saved area result {} into {}", job_id, written.output_path);
    println!(
        "counts: checked={} success={} errors={} uniquePanoids={}",
        written.checked_locations,
        written.success_count,
        written.error_count,
        written.unique_pano_ids
    );
    for (kind, path) in written.files {
        println!("  {kind}: {path}");
    }
    Ok(())
}

fn print_area_snapshot(snapshot: &Value) {
    let state = snapshot["state"].as_str().unwrap_or("unknown");
    let stage = snapshot["stage"].as_str().unwrap_or("");
    let progress = &snapshot["progress"];
    let checked = progress["checkedLocations"].as_u64().unwrap_or(0);
    let total = progress["totalLocations"].as_u64().unwrap_or(0);
    let mut line = format!("area job state={state}");
    if !stage.is_empty() {
        line.push_str(&format!(" stage={stage}"));
    }
    line.push_str(&format!(" checked={checked}"));
    if total > 0 {
        line.push_str(&format!("/{total}"));
    }
    line.push_str(&format!(
        " unique={} errors={}",
        progress["uniquePanoIds"].as_u64().unwrap_or(0),
        progress["errorCount"].as_u64().unwrap_or(0)
    ));
    if let Some(elapsed) = progress["elapsedMillis"].as_u64() {
        line.push_str(&format!(" elapsed={}s", elapsed / 1000));
    }
    if let Some(rps) = progress["requestsPerSecond"].as_f64() {
        line.push_str(&format!(" {rps:.1} req/s"));
    }
    if let Some(concurrency) = progress["concurrency"].as_u64() {
        line.push_str(&format!(" concurrency={concurrency}"));
    }
    if let Some(msg) = snapshot["message"].as_str() {
        if !msg.is_empty() {
            line.push_str(&format!(" message={msg}"));
        }
    }
    println!("{line}");
}

// ---------------------------------------------------------------------------
// workers
// ---------------------------------------------------------------------------

async fn run_workers_list(cli: &Cli) -> anyhow::Result<()> {
    let server_url = resolve_server(cli);
    let payload = service::list_distributed_workers(&server_url)
        .await
        .map_err(errstr)?;
    let workers = payload["workers"].as_array().cloned().unwrap_or_default();
    if workers.is_empty() {
        println!("no workers registered");
        return Ok(());
    }
    println!(
        "{:<14} {:<10} {:<24} {:<10} {:<18} {}",
        "node", "state", "name", "capacity", "current", "protocol"
    );
    for worker in workers {
        println!(
            "{:<14} {:<10} {:<24} {:<10} {:<18} {}",
            worker["nodeId"].as_str().unwrap_or(""),
            worker["state"].as_str().unwrap_or(""),
            worker["name"].as_str().unwrap_or(""),
            worker["capacity"]["maxWorkers"].as_u64().unwrap_or(0),
            format_worker_current(&worker),
            worker["protocolVersion"].as_str().unwrap_or("")
        );
        if let Some(metrics) = worker["metrics"].as_object() {
            println!(
                "  metrics: ok={} failed={} {:.0} img/min",
                metrics["success"].as_u64().unwrap_or(0),
                metrics["failed"].as_u64().unwrap_or(0),
                metrics["imagesPerMinute"].as_f64().unwrap_or(0.0)
            );
        }
    }
    Ok(())
}

fn format_worker_current(worker: &Value) -> String {
    let current = &worker["current"];
    if current.is_null() || current["panoid"].as_str().is_none() {
        "idle".to_string()
    } else {
        format!(
            "{}/{}",
            current["jobId"].as_str().unwrap_or(""),
            current["panoid"].as_str().unwrap_or("")
        )
    }
}

async fn run_worker_pause(cli: &Cli, node_id: &str, paused: bool) -> anyhow::Result<()> {
    let server_url = resolve_server(cli);
    let pairing_code = resolve_remote_pairing_code(&server_url)?;
    let payload = service::set_distributed_worker_paused(
        &server_url,
        node_id,
        paused,
        pairing_code.as_deref(),
    )
    .await
    .map_err(errstr)?;
    let action = if paused { "paused" } else { "resumed" };
    println!(
        "worker {node_id} {action} (state={})",
        payload["worker"]["state"].as_str().unwrap_or("?")
    );
    Ok(())
}

async fn run_worker_job_list(cli: &Cli, limit: usize) -> anyhow::Result<()> {
    let server_url = resolve_server(cli);
    let payload = service::distributed_jobs(&server_url, limit)
        .await
        .map_err(errstr)?;
    let jobs = payload["jobs"].as_array().cloned().unwrap_or_default();
    if jobs.is_empty() {
        println!("no distributed jobs recorded on {server_url}");
        return Ok(());
    }
    println!(
        "{:<22} {:<22} {:>10} {:<12} {:>7} {}",
        "JOB", "STATE", "DONE", "FAILED", "PCT", "CITY"
    );
    for job in jobs {
        let job_id = job["jobId"].as_str().unwrap_or("-");
        let state = job["state"].as_str().unwrap_or("unknown");
        let progress = &job["progress"];
        let total = progress["total"].as_u64().unwrap_or(0);
        let completed = progress["completed"].as_u64().unwrap_or(0);
        let failed = progress["failed"].as_u64().unwrap_or(0);
        let skipped = progress["skippedExisting"].as_u64().unwrap_or(0);
        let output = job["options"]["outputDir"].as_str().unwrap_or("");
        println!(
            "{job_id:<22} {state:<22} {:>4}/{:<5} {:<12} {:>6.1}% {}",
            completed,
            total,
            format!("{failed} (skip {skipped})"),
            job_percent(completed, failed, total),
            job_location(output),
        );
    }
    Ok(())
}

/// Completed + failed over total, matching the controller web console.
fn job_percent(completed: u64, failed: u64, total: u64) -> f64 {
    if total == 0 {
        return 0.0;
    }
    ((completed + failed) as f64 / total as f64 * 100.0).min(100.0)
}

/// City-style label from the last two outputDir segments, like the web console.
fn job_location(output_dir: &str) -> String {
    let parts: Vec<&str> = output_dir
        .split(|c| c == '/' || c == '\\')
        .filter(|part| {
            !part.is_empty()
                && !(part.len() == 2
                    && part.as_bytes()[0].is_ascii_alphabetic()
                    && part.as_bytes()[1] == b':')
        })
        .collect();
    match parts.as_slice() {
        [] => "?".to_string(),
        [only] => (*only).to_string(),
        [.., parent, leaf] => format!("{parent}/{leaf}"),
    }
}

fn format_eta(seconds: f64) -> String {
    if !seconds.is_finite() || seconds <= 0.0 {
        return "-".to_string();
    }
    if seconds < 3600.0 {
        return format!("{} min", (seconds / 60.0).round() as i64);
    }
    if seconds < 86_400.0 {
        return format!("{:.1} h", seconds / 3600.0);
    }
    let days = (seconds / 86_400.0).floor() as i64;
    let hours = ((seconds % 86_400.0) / 3600.0).round() as i64;
    format!("{days} d {hours} h")
}

/// Sliding average of images/second sampled from the cumulative completed count.
#[derive(Default)]
struct ProgressPace {
    samples: VecDeque<f64>,
    last_at: Option<Instant>,
    last_done: u64,
}

impl ProgressPace {
    fn average(&self) -> Option<f64> {
        if self.samples.is_empty() {
            None
        } else {
            Some(self.samples.iter().sum::<f64>() / self.samples.len() as f64)
        }
    }

    fn observe(&mut self, completed: u64, now: Instant) -> Option<f64> {
        let last_at = match self.last_at {
            Some(value) => value,
            None => {
                self.last_at = Some(now);
                self.last_done = completed;
                return None;
            }
        };
        let elapsed = now.saturating_duration_since(last_at).as_secs_f64();
        if elapsed < 0.25 {
            return self.average();
        }
        let delta = completed.saturating_sub(self.last_done);
        self.last_at = Some(now);
        self.last_done = completed;
        self.samples.push_back(delta as f64 / elapsed);
        while self.samples.len() > SPEED_SAMPLE_WINDOW {
            self.samples.pop_front();
        }
        self.average()
    }
}

async fn run_worker_job_poll(cli: &Cli, job_id: &str, interval_ms: u64) -> anyhow::Result<()> {
    let server_url = resolve_server(cli);
    let mut pace = ProgressPace::default();
    loop {
        let snapshot = service::distributed_job_snapshot(&server_url, job_id, Duration::from_secs(10))
            .await
            .map_err(errstr)?;
        let completed = snapshot["progress"]["completed"].as_u64().unwrap_or(0);
        let speed = pace.observe(completed, Instant::now());
        print_distributed_snapshot(&snapshot, speed);
        let state = snapshot["state"].as_str().unwrap_or("unknown");
        if matches!(
            state,
            "completed" | "completed_with_errors" | "failed" | "cancelled"
        ) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(interval_ms)).await;
    }
    Ok(())
}

async fn run_worker_job_cancel(cli: &Cli, job_id: &str) -> anyhow::Result<()> {
    let server_url = resolve_server(cli);
    let pairing_code = resolve_remote_pairing_code(&server_url)?;
    let snapshot = service::cancel_distributed_job(&server_url, job_id, pairing_code.as_deref())
        .await
        .map_err(errstr)?;
    println!("cancelled distributed job {job_id}");
    print_distributed_snapshot(&snapshot, None);
    Ok(())
}

fn print_distributed_snapshot(snapshot: &Value, images_per_second: Option<f64>) {
    let state = snapshot["state"].as_str().unwrap_or("unknown");
    let progress = &snapshot["progress"];
    let total = progress["total"].as_u64().unwrap_or(0);
    let queued = progress["queued"].as_u64().unwrap_or(0);
    let leased = progress["leased"].as_u64().unwrap_or(0);
    let completed = progress["completed"].as_u64().unwrap_or(0);
    let failed = progress["failed"].as_u64().unwrap_or(0);
    let cancelled = progress["cancelled"].as_u64().unwrap_or(0);
    let skipped_existing = progress["skippedExisting"].as_u64().unwrap_or(0);
    let mut line = format!(
        "distributed job state={state} total={total} completed={completed} failed={failed} percent={:.1}%",
        job_percent(completed, failed, total),
    );
    if let Some(speed) = images_per_second {
        let remaining = total.saturating_sub(completed + failed);
        line.push_str(&format!(
            " speed={speed:.1} img/s est_speed={:.1} MB/s@{AVERAGE_IMAGE_MEGABYTES} MB/img",
            speed * AVERAGE_IMAGE_MEGABYTES,
        ));
        if remaining > 0 && speed > 0.0 {
            line.push_str(&format!(" eta={}", format_eta(remaining as f64 / speed)));
        }
    }
    if queued > 0 || leased > 0 {
        line.push_str(&format!(" remaining={}", queued + leased));
    }
    if cancelled > 0 {
        line.push_str(&format!(" cancelled={cancelled}"));
    }
    if skipped_existing > 0 {
        line.push_str(&format!(" skipped_existing={skipped_existing}"));
    }
    if let (Some(created), Some(now)) = (
        snapshot["createdAtMillis"].as_u64(),
        snapshot["serverTimeMillis"].as_u64(),
    ) {
        line.push_str(&format!(" elapsed={}s", now.saturating_sub(created) / 1000));
    }
    println!("{line}");
}

// ---------------------------------------------------------------------------
// config
// ---------------------------------------------------------------------------

fn record_history_best_effort(entry: HistoryEntry) {
    let result = cli_config::load().and_then(|mut config| {
        cli_config::record_history(&mut config, entry);
        cli_config::save(&config)
    });
    if let Err(error) = result {
        eprintln!("warning: operation succeeded, but CLI history could not be saved: {error}");
    }
}

fn print_config(config: &CliConfig, cli: &Cli) {
    println!(
        "config file: {}",
        cli_config::config_path()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default()
    );
    println!("server-url:  {}", config.server_url);
    println!(
        "pairing-code: {}",
        if config.pairing_code.is_empty() {
            "(none)"
        } else {
            "****"
        }
    );
    println!("history:     {} entries", config.history.len());
    println!("effective server-url: {}", resolve_server(cli));
}

// ---------------------------------------------------------------------------
// parsing helpers
// ---------------------------------------------------------------------------

/// Resolve the effective server URL: `--server` > config > `PANOON_SERVICE_URL` > default.
/// The default local endpoint follows the desktop's controller when the
/// desktop moved it off a held 8787 (see `controller_discovery`).
fn resolve_server(cli: &Cli) -> String {
    let configured = if let Some(value) = &cli.server {
        normalize_server_url(value)
    } else {
        match cli_config::load() {
            Ok(config) if !config.server_url.trim().is_empty() => {
                normalize_server_url(&config.server_url)
            }
            _ => std::env::var("PANOON_SERVICE_URL")
                .map(|value| normalize_server_url(&value))
                .unwrap_or_else(|_| service::DEFAULT_SERVER_URL.to_string()),
        }
    };
    panoon_lib::controller_discovery::follow_local_controller(&configured)
}

/// R3: loopback controllers stay code-free; remote controllers use the pairing
/// code stored by `config set pairing-code`.
fn resolve_remote_pairing_code(server_url: &str) -> anyhow::Result<Option<String>> {
    if service::server_url_is_loopback(server_url) {
        return Ok(None);
    }
    let code = cli_config::load()?.pairing_code.trim().to_string();
    if code.is_empty() {
        anyhow::bail!(
            "远程主控需要配对码：请先运行 `panoon-tui config set pairing-code <code>`"
        );
    }
    Ok(Some(code))
}

fn parse_resize(value: &str) -> anyhow::Result<(Option<u32>, Option<u32>)> {
    let lower = value.to_ascii_lowercase();
    if matches!(lower.as_str(), "none" | "original" | "no") {
        return Ok((None, None));
    }
    let Some((width, height)) = lower.split_once('x') else {
        anyhow::bail!("resize must be WIDTHxHEIGHT or none");
    };
    Ok((Some(width.parse()?), Some(height.parse()?)))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ParsedAreaRegion {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    bounds_coordinates: Vec<AreaPoint>,
    #[serde(skip_serializing_if = "Option::is_none")]
    region_geometry: Option<geojson::Geometry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bbox: Option<[f64; 4]>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum RegionPointInput {
    Object(AreaPoint),
    Pair([f64; 2]),
}

fn region_points(value: Value) -> anyhow::Result<Vec<AreaPoint>> {
    let values: Vec<RegionPointInput> = serde_json::from_value(value)?;
    if values.is_empty() {
        anyhow::bail!("坐标数组不能为空");
    }
    values.into_iter().map(|value| {
        let point = match value {
            RegionPointInput::Object(point) => point,
            RegionPointInput::Pair([lng, lat]) => AreaPoint { lat, lng },
        };
        service::validate_region_coordinate(point.lng, point.lat).map_err(errstr)?;
        Ok(point)
    }).collect()
}

fn parse_bounds(
    bounds: Option<&String>,
    bounds_file: Option<&String>,
) -> anyhow::Result<ParsedAreaRegion> {
    let mut region = if let Some(file) = bounds_file {
        read_bounds_file(file)?
    } else if let Some(text) = bounds {
        ParsedAreaRegion { bounds_coordinates: parse_bounds_text(text)?, region_geometry: None, bbox: None }
    } else {
        anyhow::bail!("area requires --bounds \"lat,lng;lat,lng;...\" or --bounds-file FILE")
    };
    if let Some(geometry) = &region.region_geometry {
        service::validate_region_geometry(geometry).map_err(errstr)?;
    } else if let Some(bounds) = region.bbox {
        service::validate_region_bbox(bounds).map_err(errstr)?;
    } else if region.bounds_coordinates.len() < 3 {
        anyhow::bail!("area bounds require at least three points");
    }
    let points = &mut region.bounds_coordinates;
    for point in points.iter() {
        service::validate_region_coordinate(point.lng, point.lat).map_err(errstr)?;
    }
    if points.len() > 1 && (points.first() != points.last()) {
        let first = points[0].clone();
        points.push(first);
    }
    Ok(region)
}

fn parse_bounds_text(text: &str) -> anyhow::Result<Vec<AreaPoint>> {
    let mut points = Vec::new();
    for (index, chunk) in text.split(';').enumerate() {
        let chunk = chunk.trim();
        if chunk.is_empty() {
            continue;
        }
        let mut parts = chunk.split(',');
        let lat = parts
            .next()
            .ok_or_else(|| anyhow::anyhow!("invalid bounds point {index}"))?
            .trim()
            .parse::<f64>()
            .map_err(|_| anyhow::anyhow!("invalid latitude in bounds point {index}"))?;
        let lng = parts
            .next()
            .ok_or_else(|| anyhow::anyhow!("invalid bounds point {index}"))?
            .trim()
            .parse::<f64>()
            .map_err(|_| anyhow::anyhow!("invalid longitude in bounds point {index}"))?;
        if parts.next().is_some() {
            anyhow::bail!("范围坐标需要一组纬度与经度：{index}");
        }
        points.push(AreaPoint { lat, lng });
    }
    Ok(points)
}

fn geojson_region(value: Value) -> anyhow::Result<geojson::Geometry> {
    let document: geojson::GeoJson = serde_json::from_value(value)?;
    let geometries = match document {
        geojson::GeoJson::Geometry(geometry) => vec![geometry],
        geojson::GeoJson::Feature(feature) => vec![feature.geometry.ok_or_else(|| anyhow::anyhow!("区域 Feature 缺少 geometry"))?],
        geojson::GeoJson::FeatureCollection(collection) => collection.features.into_iter()
            .map(|feature| feature.geometry.ok_or_else(|| anyhow::anyhow!("区域 Feature 缺少 geometry")))
            .collect::<anyhow::Result<Vec<_>>>()?,
    };
    let mut polygons = Vec::new();
    for geometry in geometries {
        service::validate_region_geometry(&geometry).map_err(errstr)?;
        match geometry.value {
            geojson::Value::Polygon(polygon) => polygons.push(polygon),
            geojson::Value::MultiPolygon(values) => polygons.extend(values),
            _ => unreachable!(),
        }
    }
    if polygons.is_empty() {
        anyhow::bail!("区域文件没有多边形");
    }
    Ok(geojson::Geometry::new(if polygons.len() == 1 {
        geojson::Value::Polygon(polygons.remove(0))
    } else {
        geojson::Value::MultiPolygon(polygons)
    }))
}

fn read_bounds_file(path: &str) -> anyhow::Result<ParsedAreaRegion> {
    let text = fs::read_to_string(path)?;
    let value: Value = serde_json::from_str(&text)
        .map_err(|error| anyhow::anyhow!("bounds file is not valid JSON: {error}"))?;
    let region_geometry = if let Some(geometry) = value.get("regionGeometry") {
        Some(geojson_region(geometry.clone())?)
    } else if value.get("type").is_some() {
        Some(geojson_region(value.clone())?)
    } else { None };
    let is_bbox_array = value.as_array().is_some_and(|values| values.len() == 4 && values.iter().all(Value::is_number));
    let bbox = if let Some(bounds) = value.get("bbox").or_else(|| value.get("bounds")) {
        Some(serde_json::from_value(bounds.clone())?)
    } else if is_bbox_array {
        Some(serde_json::from_value(value.clone())?)
    } else { None };
    let bounds_coordinates = if let Some(points) = value.get("boundsCoordinates") {
        region_points(points.clone())?
    } else if value.is_array() && !is_bbox_array {
        region_points(value)?
    } else { Vec::new() };
    if region_geometry.is_none() && bounds_coordinates.is_empty() && bbox.is_none() {
        anyhow::bail!("区域文件需要 GeoJSON Polygon、MultiPolygon 或坐标数组");
    }
    Ok(ParsedAreaRegion { bounds_coordinates, region_geometry, bbox })
}

fn parse_seed_file(path: &str) -> anyhow::Result<Vec<AreaPoint>> {
    let value: Value = serde_json::from_str(&fs::read_to_string(path)?)?;
    if let Some(points) = value.get("seedPoints").or_else(|| value.get("boundsCoordinates")) {
        return region_points(points.clone());
    }
    if value.is_array() {
        return region_points(value);
    }
    let geometry = geojson_region(value)?;
    if let geojson::Value::Polygon(rings) = geometry.value {
        if rings.len() == 1 {
            return region_points(serde_json::to_value(&rings[0])?);
        }
    }
    anyhow::bail!("seedPoints 文件需要单个坐标数组")
}

fn density_to_meters(name: &str) -> anyhow::Result<f64> {
    Ok(match name.trim() {
        "sparse" => 100.0,
        "medium" => 463.0,
        "dense" => 1000.0,
        other => anyhow::bail!("density must be sparse|medium|dense, got {other:?}"),
    })
}

fn format_timestamp(millis: i64) -> String {
    Utc.timestamp_millis_opt(millis)
        .single()
        .map(|value| value.format("%Y-%m-%d %H:%M").to_string())
        .unwrap_or_else(|| millis.to_string())
}

// ---------------------------------------------------------------------------
// approvals (design §5.5, §15.4)
// ---------------------------------------------------------------------------

async fn run_approvals(cli: &Cli, command: &ApprovalsCommands) -> anyhow::Result<()> {
    let client = kernel_api::KernelClient::for_cli(&resolve_server(cli)).map_err(errstr)?;
    match command {
        ApprovalsCommands::List { all, json } => {
            let path = if *all { "/v2/approvals" } else { "/v2/approvals?state=pending" };
            let body = client.get(path).await.map_err(errstr)?;
            let approvals = body["approvals"].as_array().cloned().unwrap_or_default();
            if *json {
                println!("{}", serde_json::to_string_pretty(&approvals)?);
            } else if approvals.is_empty() {
                println!("{}", if *all { "No approvals in this service run." } else { "No pending approvals." });
            } else {
                for approval in &approvals {
                    println!(
                        "{}  {:<8}  {:<16}  {:<24}  {}",
                        text(&approval["id"]),
                        text(&approval["state"]),
                        text(&approval["action"]),
                        format!("{} ({})", text(&approval["origin"]["label"]), text(&approval["origin"]["kind"])),
                        text(&approval["summary"]),
                    );
                }
            }
        }
        ApprovalsCommands::Approve { id } => {
            let id = approval_id(id)?;
            let approval = client.get(&format!("/v2/approvals/{id}")).await.map_err(errstr)?;
            print_approval(&approval);
            if approval["state"] != "pending" {
                anyhow::bail!("Approval {id} is already {}.", text(&approval["state"]));
            }
            confirm_on_terminal(&format!("Approve {}?", text(&approval["action"])))?;
            let result = client.post(&format!("/v2/approvals/{id}/approve"), &json!({})).await.map_err(errstr)?;
            println!("Approved {id} ({}).", text(&result["action"]));
        }
        ApprovalsCommands::Deny { id } => {
            let id = approval_id(id)?;
            let result = client.post(&format!("/v2/approvals/{id}/deny"), &json!({})).await.map_err(errstr)?;
            println!("Denied {id} ({}).", text(&result["action"]));
        }
        ApprovalsCommands::Recorded { json } => {
            let recorded = client.get("/v2/approvals/recorded").await.map_err(errstr)?;
            let policy = client.get("/v2/policy").await.map_err(errstr)?;
            if *json {
                println!("{}", serde_json::to_string_pretty(&json!({ "recorded": recorded["recorded"], "policy": policy }))?);
                return Ok(());
            }
            let records = recorded["recorded"].as_array().cloned().unwrap_or_default();
            if records.is_empty() {
                println!("No approvals are recorded.");
            }
            for record in &records {
                println!(
                    "{}  {}  approved {} by {}  {}",
                    text(&record["action"]),
                    text(&record["sha256"]),
                    text(&record["decidedAt"]),
                    text(&record["decidedBy"]),
                    text(&record["path"])
                );
            }
            let dirs = policy["active"]["trustedModuleDirs"].as_array().cloned().unwrap_or_default();
            let path = policy["file"]["path"].as_str().unwrap_or("approvals.yml");
            if dirs.is_empty() {
                println!("No trusted module directories ({path}).");
            } else {
                println!("Trusted module directories ({path}); every file in them loads without approval:");
                for dir in &dirs {
                    println!("  {}", text(dir));
                }
            }
            if policy["file"]["diff"]["changed"] == Value::Bool(true) || policy["file"]["error"].is_string() {
                println!("{path} has changes that are not in force; `panoon-tui approvals reload` shows them.");
            }
        }
        ApprovalsCommands::Withdraw { sha256 } => {
            let sha256 = sha256.trim().to_ascii_lowercase();
            if sha256.len() != 64 || !sha256.chars().all(|c| c.is_ascii_hexdigit()) {
                anyhow::bail!("{sha256} is not a SHA-256; `panoon-tui approvals recorded` lists them.");
            }
            let result = client.delete(&format!("/v2/approvals/recorded/module.load/{sha256}")).await.map_err(errstr)?;
            println!("Withdrew the approval for {} ({sha256}); PanoOne will ask before loading it again.", text(&result["path"]));
        }
        ApprovalsCommands::Reload {} => {
            let policy = client.get("/v2/policy").await.map_err(errstr)?;
            let file = &policy["file"];
            let path = file["path"].as_str().unwrap_or("approvals.yml");
            if let Some(error) = file["error"].as_str() {
                anyhow::bail!("{path} cannot be put in force: {error}");
            }
            let diff = &file["diff"];
            if !diff["changed"].as_bool().unwrap_or(false) {
                println!("{path} matches the policy in force; there is nothing to reload.");
                return Ok(());
            }
            println!("Changes in {path}{}:", if file["exists"] == false { " (the file was removed)" } else { "" });
            for dir in diff["trustedModuleDirs"]["added"].as_array().into_iter().flatten() {
                println!("  + trustedModuleDirs: {}", text(dir));
            }
            for dir in diff["trustedModuleDirs"]["removed"].as_array().into_iter().flatten() {
                println!("  - trustedModuleDirs: {}", text(dir));
            }
            for warning in diff["warnings"].as_array().into_iter().flatten() {
                println!("Warning: {}", text(warning));
            }
            confirm_on_terminal("Put this policy in force?")?;
            client.post("/v2/policy/reload", &json!({"digest": file["digest"]})).await.map_err(errstr)?;
            println!("The policy in {path} is in force.");
        }
    }
    Ok(())
}

fn text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Null => "-".to_string(),
        other => other.to_string(),
    }
}

fn approval_id(id: &str) -> anyhow::Result<String> {
    uuid_argument(id, "an approval ID; `panoon-tui approvals list` shows them")
}

fn uuid_argument(id: &str, what: &str) -> anyhow::Result<String> {
    uuid::Uuid::parse_str(id.trim())
        .map(|id| id.hyphenated().to_string())
        .map_err(|_| anyhow::anyhow!("{id} is not {what}."))
}

fn print_approval(approval: &Value) {
    println!("Approval {}", text(&approval["id"]));
    println!("  action:    {}", text(&approval["action"]));
    println!("  summary:   {}", text(&approval["summary"]));
    println!("  requested: {} ({}) at {}", text(&approval["origin"]["label"]), text(&approval["origin"]["kind"]), text(&approval["createdAt"]));
    if let Some(subject) = approval["subject"].as_object() {
        for (key, value) in subject {
            println!("  {key}: {}", text(value));
        }
    }
}

/// Privileged actions confirm on a terminal, so a script or an agent calling
/// panoon-tui cannot approve on the user's behalf (design §5.5).
fn confirm_on_terminal(question: &str) -> anyhow::Result<()> {
    if !ask_on_terminal(question)? {
        anyhow::bail!("Cancelled; nothing was changed.");
    }
    Ok(())
}

async fn run_credentials(cli: &Cli, command: &CredentialCommands) -> anyhow::Result<()> {
    const PATH: &str = "/v2/credentials/mapillary/accessToken";
    let client = kernel_api::KernelClient::for_cli(&resolve_server(cli)).map_err(errstr)?;
    let (value, message) = match command {
        CredentialCommands::Status | CredentialCommands::Check => {
            let status = match command {
                CredentialCommands::Check => client.post(&format!("{PATH}/check"), &json!({})).await,
                _ => client.get(PATH).await,
            }.map_err(errstr)?;
            match status["status"].as_str() {
                Some("present") => println!("Mapillary credential is present."),
                Some("absent") => println!("Mapillary credential is absent."),
                Some("valid") => println!("Mapillary credential is valid."),
                Some("invalid") => println!("Mapillary credential is invalid."),
                Some("unknown") => println!("Mapillary credential validity could not be determined."),
                _ => anyhow::bail!("Unexpected credential status from the local controller."),
            }
            return Ok(());
        }
        CredentialCommands::Set { from_env } => {
            let token = env::var(from_env)
                .ok()
                .filter(|token| !token.trim().is_empty())
                .ok_or_else(|| anyhow::anyhow!("The selected environment variable has no token."))?;
            confirm_on_terminal("Save the Mapillary token to the desktop keychain?")?;
            (json!(token), "Saved the Mapillary credential.")
        }
        CredentialCommands::Clear => {
            confirm_on_terminal("Clear the Mapillary token from the desktop keychain?")?;
            (Value::Null, "Cleared the Mapillary credential from the desktop keychain.")
        }
    };
    let (status, body) = client.request("PUT", PATH, Some(&json!({ "value": value }))).await.map_err(errstr)?;
    if body["error"]["code"] == "credential_store_read_only" {
        anyhow::bail!("This controller reads the Mapillary credential from its service environment.");
    }
    if status != 200 || body["written"] != true {
        anyhow::bail!("The local controller could not update the Mapillary credential (HTTP {status}).");
    }
    println!("{message}");
    Ok(())
}

/// `Ok(true)` when the person answers yes; an error without an interactive terminal.
fn ask_on_terminal(question: &str) -> anyhow::Result<bool> {
    use std::io::{IsTerminal, Write};
    if !std::io::stdin().is_terminal() || !std::io::stdout().is_terminal() {
        anyhow::bail!("This needs an interactive terminal: run it yourself, not from a script or an agent.");
    }
    print!("{question} [y/N] ");
    std::io::stdout().flush()?;
    let mut answer = String::new();
    std::io::stdin().read_line(&mut answer)?;
    Ok(matches!(answer.trim().to_ascii_lowercase().as_str(), "y" | "yes"))
}

// ---------------------------------------------------------------------------
// community plugins (design §16.2)
// ---------------------------------------------------------------------------

async fn run_plugin(cli: &Cli, command: &PluginCommands) -> anyhow::Result<()> {
    let client = kernel_api::KernelClient::for_cli(&resolve_server(cli)).map_err(errstr)?;
    match command {
        PluginCommands::Install { source, accept_warning } => {
            let source = plugin_source(source)?;
            let install = client.post("/v2/plugins/installs", &json!({ "source": source })).await.map_err(errstr)?;
            print_install_warning(&install);
            let id = text(&install["id"]);
            let accepted = if *accept_warning {
                println!("The warning was accepted with --accept-warning.");
                true
            } else {
                match ask_on_terminal(&format!("Install {} {}?", text(&install["plugin"]["id"]), text(&install["plugin"]["version"]))) {
                    Ok(answer) => answer,
                    Err(error) => {
                        let _ = client.post(&format!("/v2/plugins/installs/{id}/reject"), &json!({})).await;
                        return Err(error.context("use --accept-warning for scripted installs"));
                    }
                }
            };
            finish_install(&client, &id, accepted).await?;
        }
        PluginCommands::Confirm { install_id } => {
            let id = uuid_argument(install_id, "an install ID; `panoon-tui plugin list` shows pending installs")?;
            let install = client.get(&format!("/v2/plugins/installs/{id}")).await.map_err(errstr)?;
            if install["state"] != "pending" {
                anyhow::bail!("Install {id} is already {}.", text(&install["state"]));
            }
            print_install_warning(&install);
            println!("Requested by {} ({}).", text(&install["origin"]["label"]), text(&install["origin"]["kind"]));
            let accepted = ask_on_terminal(&format!("Install {} {}?", text(&install["plugin"]["id"]), text(&install["plugin"]["version"])))?;
            finish_install(&client, &id, accepted).await?;
        }
        PluginCommands::List { json } => {
            let plugins = client.get("/v2/plugins").await.map_err(errstr)?;
            let pending = client.get("/v2/plugins/installs?state=pending").await.map_err(errstr)?;
            if *json {
                println!("{}", serde_json::to_string_pretty(&json!({ "plugins": plugins["plugins"], "pending": pending["installs"] }))?);
                return Ok(());
            }
            let installed = plugins["plugins"].as_array().cloned().unwrap_or_default();
            if installed.is_empty() {
                println!("No community plugins installed.");
            }
            for plugin in &installed {
                println!(
                    "{} {}  {}  {}  installed {}",
                    text(&plugin["id"]),
                    text(&plugin["version"]),
                    plugin_state(plugin),
                    source_text(&plugin["source"]),
                    text(&plugin["installedAt"])
                );
                for problem in plugin["problems"].as_array().into_iter().flatten() {
                    let detail = if problem["detail"].is_string() { &problem["detail"] } else { &problem["message"] };
                    println!("  {}: {}", text(&problem["code"]), text(detail));
                }
            }
            for warning in plugins["warnings"].as_array().into_iter().flatten() {
                println!("Warning: {}", text(warning));
            }
            let waiting = pending["installs"].as_array().cloned().unwrap_or_default();
            if !waiting.is_empty() {
                println!("\nPending installs (confirm with `panoon-tui plugin confirm <install id>`):");
                for install in &waiting {
                    println!(
                        "{}  {} {}  asked by {} ({})",
                        text(&install["id"]),
                        text(&install["plugin"]["id"]),
                        text(&install["plugin"]["version"]),
                        text(&install["origin"]["label"]),
                        text(&install["origin"]["kind"])
                    );
                }
            }
        }
        PluginCommands::Enable { id } => {
            plugin_id_argument(id)?;
            let result = client.post(&format!("/v2/plugins/{id}/enable"), &json!({})).await.map_err(errstr)?;
            println!("Enabled {id}.");
            print_profile_notes(&result);
        }
        PluginCommands::Disable { id, now } => {
            plugin_id_argument(id)?;
            let mode = if *now { "pause" } else { "finish" };
            client.post(&format!("/v2/plugins/{id}/disable"), &json!({ "mode": mode })).await.map_err(errstr)?;
            println!("Disabled {id}.");
        }
        PluginCommands::Uninstall { id, version } => {
            plugin_id_argument(id)?;
            let mut path = format!("/v2/plugins/{id}");
            if let Some(version) = version {
                let mut url = reqwest::Url::parse("http://localhost/").expect("static URL");
                url.query_pairs_mut().append_pair("version", version);
                path.push('?');
                path.push_str(url.query().unwrap_or_default());
            }
            let result = client.delete(&path).await.map_err(errstr)?;
            let removed: Vec<String> = result["removed"].as_array().into_iter().flatten().map(text).collect();
            println!("Uninstalled {id} {}.", removed.join(", "));
        }
    }
    Ok(())
}

fn plugin_id_argument(id: &str) -> anyhow::Result<()> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '.' || c == '-') {
        anyhow::bail!("{id} is not a plugin ID.");
    }
    Ok(())
}

/// The state `/v2/plugins` reports, saying when the user's profile, not the app, disabled it.
fn plugin_state(plugin: &Value) -> String {
    let state = text(&plugin["state"]);
    if state == "disabled" && plugin["disabled"] != Value::Bool(true) {
        return "disabled in profiles/user.yml".to_string();
    }
    state
}

/// After enabling: a plugin that stays disabled is disabled by the user's profile.
fn print_profile_notes(result: &Value) {
    for plugin in result["plugins"].as_array().into_iter().flatten() {
        if plugin["state"] == "disabled" {
            println!("{} {} is still disabled by profiles/user.yml in PanoOne's config folder.", text(&plugin["id"]), text(&plugin["version"]));
        }
    }
}

async fn finish_install(client: &kernel_api::KernelClient, id: &str, accepted: bool) -> anyhow::Result<()> {
    if !accepted {
        client.post(&format!("/v2/plugins/installs/{id}/reject"), &json!({})).await.map_err(errstr)?;
        anyhow::bail!("Cancelled; nothing was installed.");
    }
    let installed = client.post(&format!("/v2/plugins/installs/{id}/accept"), &json!({})).await.map_err(errstr)?;
    println!("Installed {} {}.", text(&installed["plugin"]["id"]), text(&installed["plugin"]["version"]));
    Ok(())
}

/// A .panoplugin path is sent as an absolute path, since the service resolves it.
fn plugin_source(source: &str) -> anyhow::Result<String> {
    if source.starts_with("github:") {
        return Ok(source.to_string());
    }
    let path = PathBuf::from(source);
    if !path.is_file() {
        anyhow::bail!("{source} is neither github:<owner>/<repo>[@<tag>] nor a .panoplugin file.");
    }
    Ok(fs::canonicalize(&path)?.to_string_lossy().trim_start_matches(r"\\?\").to_string())
}

fn localized(value: &Value) -> String {
    match value {
        Value::Object(map) => map.get("en").or_else(|| map.values().next()).map(text).unwrap_or_default(),
        other => text(other),
    }
}

fn source_text(source: &Value) -> String {
    if source["kind"] == "github" {
        format!("github:{}@{}", text(&source["repository"]), text(&source["tag"]))
    } else {
        text(&source["path"])
    }
}

fn permission_value(value: &Value) -> String {
    match value {
        Value::Array(items) => items
            .iter()
            .map(|item| match item {
                Value::Object(_) => format!("{} ({})", text(&item["id"]), localized(&item["justification"])),
                other => text(other),
            })
            .collect::<Vec<_>>()
            .join(", "),
        Value::Bool(true) => "yes".to_string(),
        other => text(other),
    }
}

/// The install warning (design §16.2), as the desktop and browser show it.
fn print_install_warning(install: &Value) {
    let warning = &install["warning"];
    let plugin = &warning["plugin"];
    if warning["level"] == "strong" {
        println!("WARNING: read this carefully before installing.");
    }
    println!(
        "Install {} ({} {}) by {}",
        localized(&plugin["displayName"]),
        text(&plugin["id"]),
        text(&plugin["version"]),
        text(&plugin["publisher"])
    );
    let source = &warning["source"];
    if source["kind"] == "github" {
        println!("  Source:      {} ({}), released {}", source_text(source), text(&source["url"]), text(&source["releaseDate"]));
    } else {
        println!("  Source:      {}", text(&source["path"]));
    }
    println!("  License:     {}", text(&plugin["license"]));
    println!("  Package:     sha256 {}", text(&warning["packageHash"]));
    match warning["publisherKey"].as_object() {
        Some(key) => println!(
            "  Signed by:   key {}{}",
            text(&key["fingerprint"]),
            if key["known"] == true { " (the key earlier versions used)" } else { " (first seen now)" }
        ),
        None => println!("  Signed by:   not signed"),
    }
    println!("  Permissions:");
    for item in warning["permissions"].as_array().into_iter().flatten() {
        println!(
            "    {}{}: {}{}",
            if item["highRisk"] == true { "! " } else { "  " },
            text(&item["permission"]),
            permission_value(&item["value"]),
            if item["highRisk"] == true { "  (high risk)" } else { "" }
        );
    }
    let terms: Vec<&Value> = warning["terms"].as_array().into_iter().flatten().filter(|item| !item["url"].is_null()).collect();
    if !terms.is_empty() {
        println!("  Data source terms:");
        for item in terms {
            println!("    {}: {}", text(&item["namespace"]), text(&item["url"]));
        }
    }
    if let Some(update) = warning["update"].as_object() {
        println!("  This is an {} from version {}.", text(&update["direction"]), text(&update["from"]));
    }
    for notice in warning["notices"].as_array().into_iter().flatten() {
        println!("  * {}", text(&notice["message"]));
    }
}

fn errstr(error: String) -> anyhow::Error {
    anyhow::anyhow!(error)
}

fn clone(values: &[String]) -> Vec<String> {
    values.to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn download_proxy_port_is_optional() {
        let missing = Cli::try_parse_from(["panoon-tui", "download", "--output", "./out"]);
        assert!(missing.is_ok());

        // GSV downloads run on the service, which has its own network settings.
        let explicit_google =
            Cli::try_parse_from(["panoon-tui", "download", "--output", "./out", "--provider", "google"]);
        assert!(explicit_google.is_ok());

        // Mapillary runs do not require the per-user proxy port.
        let mapillary =
            Cli::try_parse_from(["panoon-tui", "download", "--output", "./out", "--provider", "mapillary"]);
        assert!(mapillary.is_ok());

        let configured = Cli::try_parse_from([
            "panoon-tui",
            "download",
            "--output",
            "./out",
            "--proxy-port",
            "7890",
        ]);
        assert!(configured.is_ok());
    }

    #[test]
    fn parses_resize_specs() {
        assert_eq!(parse_resize("2048x1024").unwrap(), (Some(2048), Some(1024)));
        assert_eq!(parse_resize("none").unwrap(), (None, None));
        assert_eq!(parse_resize("original").unwrap(), (None, None));
        assert!(parse_resize("bogus").is_err());
    }

    #[test]
    fn parses_bounds_text_and_closes_polygon() {
        let points = parse_bounds(Some(&"1.5,2.5;3.5,4.5;5.5,6.5".to_string()), None).unwrap();
        assert_eq!(points.bounds_coordinates.len(), 4);
        assert_eq!(points.bounds_coordinates.first(), points.bounds_coordinates.last());
    }

    #[test]
    fn rejects_short_bounds() {
        assert!(parse_bounds(Some(&"1,2;3,4".to_string()), None).is_err());
        assert!(parse_bounds(None, None).is_err());
    }

    #[test]
    fn reads_json_bounds_file() {
        let dir = std::env::temp_dir().join(format!("panoon-bounds-test-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let file = dir.join("polygon.json");
        fs::write(
            &file,
            r#"[{"lat":1,"lng":2},{"lat":3,"lng":4},{"lat":5,"lng":6}]"#,
        )
        .unwrap();
        let points = parse_bounds(None, Some(&file.to_string_lossy().to_string())).unwrap();
        assert!(points.bounds_coordinates.len() >= 3);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn reads_geojson_bounds_file() {
        let dir = std::env::temp_dir().join(format!("panoon-geojson-test-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let file = dir.join("polygon.geojson");
        fs::write(
            &file,
            r#"{"type":"Polygon","coordinates":[[[2,1],[4,3],[6,5],[2,1]]]}"#,
        )
        .unwrap();
        let points = parse_bounds(None, Some(&file.to_string_lossy().to_string())).unwrap();
        let geometry = points.region_geometry.unwrap();
        let geojson::Value::Polygon(rings) = geometry.value else { panic!("需要 Polygon") };
        assert_eq!(rings[0][0], vec![2.0, 1.0]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn maps_density_presets() {
        assert_eq!(density_to_meters("sparse").unwrap(), 100.0);
        assert_eq!(density_to_meters("medium").unwrap(), 463.0);
        assert_eq!(density_to_meters("dense").unwrap(), 1000.0);
        assert!(density_to_meters("ultra").is_err());
    }

    #[test]
    fn geojson_feature_collection_keeps_all_polygons_and_holes() {
        let geometry = geojson_region(json!({"type":"FeatureCollection", "features":[
            {"type":"Feature", "properties":{}, "geometry":{"type":"Polygon", "coordinates":[
                [[10,20],[11,20],[11,21],[10,21],[10,20]], [[10.2,20.2],[10.4,20.2],[10.4,20.3],[10.2,20.2]]]}},
            {"type":"Feature", "properties":{}, "geometry":{"type":"MultiPolygon", "coordinates":[
                [[[120,30],[121,30],[121,31],[120,30]]]]}}
        ]})).unwrap();
        let geojson::Value::MultiPolygon(polygons) = geometry.value else { panic!("需要 MultiPolygon") };
        assert_eq!(polygons.len(), 2);
        assert_eq!(polygons[0].len(), 2);
        assert_eq!(polygons[1][0][0], vec![120.0,30.0]);
    }

    #[test]
    fn geojson_region_rejects_non_polygon_features() {
        assert!(geojson_region(json!({"type":"FeatureCollection", "features":[
            {"type":"Feature", "properties":{}, "geometry":{"type":"Point", "coordinates":[10,20]}}
        ]})).is_err());
        assert!(region_points(json!([{ "lat": 20 }])).is_err());
    }

    #[test]
    fn finds_failed_lists_only_when_present() {
        let dir = std::env::temp_dir().join(format!("panoon-failed-test-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        assert!(find_failed_list(&dir.to_string_lossy()).is_err());
        fs::write(dir.join("failed_retries.json"), "[]").unwrap();
        let path = find_failed_list(&dir.to_string_lossy()).unwrap();
        assert!(path.ends_with("failed_retries.json"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn formats_worker_current() {
        let worker = json!({
            "current": {"jobId": "dist_1", "panoid": "AB12"},
        });
        assert_eq!(format_worker_current(&worker), "dist_1/AB12");
        let idle = json!({ "current": null });
        assert_eq!(format_worker_current(&idle), "idle");
        let absent = json!({});
        assert_eq!(format_worker_current(&absent), "idle");
    }

    #[test]
    fn formats_job_city_labels() {
        assert_eq!(job_location("/data/panoon/images/beijing"), "images/beijing");
        assert_eq!(job_location("D:\\PanoOn\\output\\shanghai"), "output/shanghai");
        assert_eq!(job_location("/data/panoon"), "data/panoon");
        assert_eq!(job_location("panoon"), "panoon");
        assert_eq!(job_location(""), "?");
    }

    #[test]
    fn formats_eta_ranges() {
        assert_eq!(format_eta(120.0), "2 min");
        assert_eq!(format_eta(7200.0), "2.0 h");
        assert_eq!(format_eta(90_000.0), "1 d 1 h");
        assert_eq!(format_eta(0.0), "-");
    }

    #[test]
    fn computes_job_percentages() {
        assert_eq!(job_percent(4, 1, 10), 50.0);
        assert_eq!(job_percent(0, 0, 0), 0.0);
        assert_eq!(job_percent(9, 5, 10), 100.0);
    }

    #[test]
    fn averages_progress_pace_samples() {
        let start = Instant::now();
        let mut pace = ProgressPace::default();
        assert_eq!(pace.observe(0, start), None);
        assert_eq!(pace.observe(10, start + Duration::from_secs(2)), Some(5.0));
        assert_eq!(pace.observe(20, start + Duration::from_secs(4)), Some(5.0));
        assert_eq!(pace.observe(24, start + Duration::from_secs(6)), Some(4.0));
    }

    #[test]
    fn area_options_default_to_the_legacy_policy() {
        let options = area_metadata_options(false, None, None);
        assert_eq!(options.search_type, "SVV_TILE_RPC_PHOTO");
        assert_eq!(options.search_mode, "geophoto");
        assert_eq!(options.legacy_compatibility, true);
        assert_eq!(options.outdoor_only, true);
        assert_eq!(area_metadata_options(true, None, None).outdoor_only, false);
    }

    #[test]
    fn area_options_honor_explicit_policy_flags() {
        let search_mode = "rpc".to_string();
        let options = area_metadata_options(false, Some(&search_mode), Some(false));
        assert_eq!(options.search_mode, "rpc");
        assert_eq!(options.legacy_compatibility, false);
    }

    #[test]
    fn area_start_parses_policy_flags() {
        assert!(Cli::try_parse_from([
            "panoon-tui",
            "area",
            "start",
            "--bounds",
            "1.5,2.5;3.5,4.5;5.5,6.5",
            "--search-mode",
            "rpc",
            "--legacy-compatibility=false",
        ])
        .is_ok());
        assert!(Cli::try_parse_from([
            "panoon-tui",
            "area",
            "start",
            "--bounds",
            "1.5,2.5;3.5,4.5;5.5,6.5",
            "--legacy-compatibility",
            "maybe",
        ])
        .is_err());
    }
}
