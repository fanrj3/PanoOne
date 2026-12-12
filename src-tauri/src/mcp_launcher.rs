//! The installed application's stdio entry point. Resource validation is kept
//! separate from service startup so `mcp --check` and the settings page are pure
//! installation checks and never create a controller or a GUI.

use std::collections::HashSet;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::app_state::{cleanup_finished_node_processes, stop_managed_process, AppState};
use crate::runtime::{service_supervisor, sidecars::configure_background_process};

const DEFAULT_PORT: u16 = 8787;
const MIN_NODE_MAJOR: u64 = 24;
const MCP_LOG_COMPONENT: &str = "mcp";
const SERVICE_HOST_LOG_COMPONENT: &str = "controller";
// A cold portable start includes controller imports and its logging worker.
const SERVICE_HOST_STARTUP_TIMEOUT: Duration = Duration::from_secs(30);
// Allow the host's resource/logger setup and its bounded controller startup.
const MCP_CONTROLLER_STARTUP_TIMEOUT: Duration = Duration::from_secs(35);
// Controller health can briefly block while a large distributed-job
// checkpoint is serialized. Keep the probe within the startup budget while
// allowing an existing service to finish that synchronous write.
const CONTROLLER_HEALTH_TIMEOUT: Duration = Duration::from_secs(15);
// Older applications can still own 8787 and have active jobs. A new MCP
// client must leave that controller alone and use a compatible local service.
pub(crate) const MCP_FALLBACK_PORTS: std::ops::Range<u16> = 18787..18803;
const REQUIRED_MCP_SERVICE_FEATURES: &[&str] = &[
    "service-network-proxy-v1",
    "task-network-v1",
    "integrated-local-worker",
    "area-jobs",
    "metadata-desktop-flow-v1",
];

// One-shot coding clients must not own the desktop conversation's service.
// A native owner survives the CLI exiting between turns and is outside its
// cancellation process tree. It uses independent state so Agent readiness
// never stops a controller selected by the Nodes page.
static AGENT_SERVICE_STATE: OnceLock<AppState> = OnceLock::new();
static AGENT_SERVICE_LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();

pub(crate) async fn ensure_agent_service() -> Result<String, String> {
    let _guard = AGENT_SERVICE_LOCK.get_or_init(|| tokio::sync::Mutex::new(())).lock().await;
    let state = AGENT_SERVICE_STATE.get_or_init(AppState::default);
    let preferred = preferred_service_port()?;
    // Prefer this Agent owner's existing port when recovering a dead process,
    // preserving its checkpoint and all previously returned job IDs. An
    // external controller belongs to the desktop/another owner; its in-memory
    // connection marker can outlive the process, so it must go through the
    // normal preferred/fallback probe instead of pinning Agent recovery to a
    // stale port.
    let previous = {
        let mut runtime = state.node_runtime.lock().map_err(|_| "Agent service state unavailable")?;
        // A controller can exit between turns while its bookkeeping remains
        // in memory. Do not pin recovery to that stale port.
        cleanup_finished_node_processes(&mut runtime);
        runtime.controller.as_ref().map(|process| process.port)
    };
    let pinned = std::env::var("PANOON_SERVICE_PINNED").as_deref() == Ok("1");
    let port = select_agent_service_port(previous, preferred, pinned).await?;
    let lease = acquire_controller_lease(port)?;
    let isolated = requires_isolated_checkpoint(port, preferred);
    let checkpoint = if isolated {
        fallback_checkpoint(port)?
    } else { controller_checkpoint()? };
    if isolated {
        service_supervisor::ensure_controller_at_checkpoint(state, checkpoint, port).await?;
    } else {
        service_supervisor::ensure_controller(state, checkpoint, port, None, None, None).await?;
    }
    *state.local_controller_lease.lock().map_err(|_| "Agent service lease unavailable")? = Some(lease);
    Ok(format!("http://127.0.0.1:{port}"))
}

#[cfg(feature = "desktop")]
pub(crate) async fn desktop_flow_service() -> Result<(String, reqwest::Client), String> {
    let service = ensure_agent_service().await?;
    let supplied = crate::service::controller_pairing_code(&service, None)?;
    let code = match supplied {
        Some(code) => code,
        None => {
            let port = service_port(Some(&service))?;
            let preferred = preferred_service_port()?;
            let checkpoint = if requires_isolated_checkpoint(port, preferred) {
                fallback_checkpoint(port)?
            } else if let Some(path) = std::env::var_os("PANOON_AREA_JOB_STATE_FILE") {
                PathBuf::from(path)
            } else { controller_checkpoint()? };
            let path = std::env::var_os("PANOON_CONTROLLER_CREDENTIALS_FILE").map(PathBuf::from)
                .unwrap_or_else(|| checkpoint.with_file_name("controller-credentials.json"));
            let value: serde_json::Value = serde_json::from_slice(&fs::read(&path).map_err(|error|
                format!("无法读取本机控制服务凭据：{error}"))?).map_err(|error| error.to_string())?;
            value["pairingCode"].as_str().filter(|value| !value.is_empty())
                .ok_or("本机控制服务凭据缺少 pairingCode。")?.to_owned()
        }
    };
    let client = crate::service::area_http_client(&service, Some(&code), Some(Duration::from_secs(8)))?;
    Ok((service, client))
}

async fn select_agent_service_port(previous: Option<u16>, preferred: u16, pinned: bool) -> Result<u16, String> {
    if let Some(port) = previous {
        // A free previous port means recovery, not permission to join a
        // different controller whose queue cannot contain this session's jobs.
        return select_compatible_mcp_port(&[port]).await.map_err(|error|
            format!("既有 Agent 服务（端口 {port}）暂时不可用，任务状态已保留。请稍后重试：{error}"));
    }
    // A caller can pin its verified endpoint before any native preflight too.
    // Do not attach it to a different queue just because that service is live.
    let candidates = mcp_port_candidates(preferred, pinned);
    select_compatible_mcp_port(&candidates).await
}

pub(crate) async fn stop_agent_service() -> Result<(), String> {
    let _guard = tokio::time::timeout(Duration::from_secs(35),
        AGENT_SERVICE_LOCK.get_or_init(|| tokio::sync::Mutex::new(())).lock()).await
        .map_err(|_| "等待 Agent 本机服务准备结束超时；现有任务和服务均已保留，请稍后重试关闭".to_string())?;
    if let Some(state) = AGENT_SERVICE_STATE.get() {
        release_agent_service(state).await?;
    }
    Ok(())
}

async fn release_agent_service(state: &AppState) -> Result<(), String> {
    stop_owned_controller(state).await?;
    let mut runtime = state.node_runtime.lock().map_err(|_| "Agent service state unavailable")?;
    // An independently owned controller keeps running. Only this desktop's
    // connection metadata and lease are released.
    runtime.external_controller_url = None;
    runtime.external_controller_pid = None;
    runtime.external_controller_instance_id = None;
    *state.local_controller_lease.lock().map_err(|_| "Agent service lease unavailable")? = None;
    Ok(())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpIntegrationStatus {
    pub app_version: String,
    pub mcp_version: String,
    pub transport: &'static str,
    pub command: String,
    pub args: Vec<String>,
    pub platform: &'static str,
    pub node_version: String,
    pub ready: bool,
    pub missing: Vec<String>,
    pub tools: Vec<String>,
    pub service_url: String,
    pub resource_dir: String,
}

#[derive(Deserialize)]
struct IntegrationManifest {
    version: String,
    tools: Vec<String>,
}

#[derive(Clone)]
struct BundleLayout {
    resource_dir: PathBuf,
    mcp_dir: PathBuf,
    service_dir: PathBuf,
    node_binary: PathBuf,
    worker_binary: PathBuf,
    /// The bundled CPython and the data engine it runs (scripts/python-runtime/build.mjs).
    metadata_binary: PathBuf,
    metadata_script: PathBuf,
}

fn bundled_python(runtime: &Path) -> PathBuf {
    if cfg!(windows) {
        runtime.join("python").join("python.exe")
    } else {
        runtime.join("python").join("bin").join("python3")
    }
}

fn node_compatible_path(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::{OsStrExt, OsStringExt};
        use std::path::{Component, Prefix};
        let Some(Component::Prefix(component)) = path.components().next() else {
            return path.to_path_buf();
        };
        // Node's realpathSync can reject Tauri's verbatim Windows resource
        // paths. Replace only the namespace prefix, retaining every UTF-16
        // code unit in server/share names and the remaining path.
        let mut ordinary = match component.kind() {
            Prefix::VerbatimDisk(drive) => OsString::from(format!("{}:", char::from(drive))),
            Prefix::VerbatimUNC(server, share) => {
                let mut prefix = OsString::from(r"\\");
                prefix.push(server);
                prefix.push(r"\");
                prefix.push(share);
                prefix
            }
            _ => return path.to_path_buf(),
        };
        let prefix_length = component.as_os_str().encode_wide().count();
        let suffix: Vec<_> = path.as_os_str().encode_wide().skip(prefix_length).collect();
        ordinary.push(OsString::from_wide(&suffix));
        PathBuf::from(ordinary)
    }
    #[cfg(not(windows))]
    path.to_path_buf()
}

impl BundleLayout {
    fn packaged(resource_dir: PathBuf, binary_dir: &Path) -> Self {
        let resource_dir = node_compatible_path(&resource_dir);
        let binary_dir = node_compatible_path(binary_dir);
        Self {
            mcp_dir: resource_dir.join("mcp"),
            service_dir: resource_dir.join("service-runtime"),
            node_binary: binary_dir.join(binary_name("panoon-service-runtime")),
            worker_binary: binary_dir.join(binary_name("panoon-worker")),
            metadata_binary: bundled_python(&resource_dir.join("python-runtime")),
            metadata_script: resource_dir.join("python-runtime").join("mapillary-runtime").join("fetch.py"),
            resource_dir,
        }
    }

    #[cfg(debug_assertions)]
    fn development(root: PathBuf) -> Self {
        let root = node_compatible_path(&root);
        let tauri_dir = root.join("src-tauri");
        let choose_binary = |name: &str| {
            let candidates = [
                tauri_dir.join("target/debug").join(binary_name(name)),
                tauri_dir.join("target/release").join(binary_name(name)),
                tauri_dir
                    .join("binaries")
                    .join(binary_name(&format!("{name}-{}", target_triple()))),
            ];
            candidates
                .iter()
                .find(|path| path.is_file())
                .cloned()
                .unwrap_or_else(|| candidates[0].clone())
        };
        Self {
            // Only use the built distribution. A source checkout must never
            // appear ready because its development dependencies happen to exist.
            mcp_dir: root.join("mcp/dist"),
            service_dir: root.join("service-runtime"),
            node_binary: choose_binary("panoon-service-runtime"),
            worker_binary: choose_binary("panoon-worker"),
            metadata_binary: bundled_python(&tauri_dir.join("binaries/python-runtime")),
            metadata_script: tauri_dir.join("binaries/python-runtime/mapillary-runtime/fetch.py"),
            resource_dir: root,
        }
    }
}

fn binary_name(name: &str) -> String {
    format!("{name}{}", if cfg!(windows) { ".exe" } else { "" })
}

#[cfg(debug_assertions)]
fn target_triple() -> String {
    let arch = std::env::consts::ARCH;
    let suffix = if cfg!(windows) {
        "pc-windows-msvc"
    } else if cfg!(target_os = "macos") {
        "apple-darwin"
    } else {
        "unknown-linux-gnu"
    };
    format!("{arch}-{suffix}")
}

fn platform() -> &'static str {
    if cfg!(windows) {
        "windows"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "linux"
    }
}

#[cfg(feature = "desktop")]
fn tauri_resource_dir() -> Option<PathBuf> {
    // Match Tauri's generated PackageInfo without creating a Context, webview,
    // logger, or event loop. In particular Linux uses the product name here.
    let config: serde_json::Value =
        serde_json::from_str(include_str!("../tauri.conf.json")).ok()?;
    let package = tauri::PackageInfo {
        name: config["productName"]
            .as_str()
            .unwrap_or(env!("CARGO_PKG_NAME"))
            .to_owned(),
        version: env!("CARGO_PKG_VERSION").parse().ok()?,
        authors: env!("CARGO_PKG_AUTHORS"),
        description: env!("CARGO_PKG_DESCRIPTION"),
        crate_name: env!("CARGO_PKG_NAME"),
    };
    tauri::utils::platform::resource_dir(&package, &tauri::Env::default()).ok()
}

fn resource_layouts(executable: &Path) -> Vec<BundleLayout> {
    let binary_dir = executable.parent().unwrap_or_else(|| Path::new("."));
    let mut roots = Vec::new();
    #[cfg(feature = "desktop")]
    if let Some(root) = tauri_resource_dir() {
        roots.push(node_compatible_path(&root));
    }
    // Portable installations keep resources beside the launcher. This also
    // supports the headless binary, where Tauri is not linked.
    if !roots.iter().any(|root| root == binary_dir) {
        roots.push(binary_dir.to_path_buf());
    }
    // Only debug builds append the development layout below.
    #[cfg_attr(not(debug_assertions), allow(unused_mut))]
    let mut layouts: Vec<_> = roots
        .into_iter()
        .map(|root| BundleLayout::packaged(root, binary_dir))
        .collect();
    #[cfg(debug_assertions)]
    if let Some(root) = Path::new(env!("CARGO_MANIFEST_DIR")).parent() {
        if is_development_executable(executable, &root.join("src-tauri/target")) {
            layouts.push(BundleLayout::development(root.to_path_buf()));
        }
    }
    layouts
}

#[cfg(debug_assertions)]
fn is_development_executable(executable: &Path, target: &Path) -> bool {
    let (Ok(executable), Ok(target)) = (executable.canonicalize(), target.canonicalize()) else {
        return false;
    };
    let Ok(relative) = executable.strip_prefix(target) else {
        return false;
    };
    let parts: Vec<_> = relative.iter().collect();
    matches!(parts.len(), 2 | 3)
        && parts
            .last()
            .is_some_and(|name| *name == std::ffi::OsStr::new(&binary_name(env!("CARGO_PKG_NAME"))))
        && parts
            .get(parts.len() - 2)
            .is_some_and(|profile| *profile == "debug" || *profile == "release")
}

/// PANOON_SERVICE_URL's port. An unpinned default endpoint follows the
/// desktop's controller when the desktop moved it off a held 8787.
fn preferred_service_port() -> Result<u16, String> {
    let configured = std::env::var("PANOON_SERVICE_URL").ok().filter(|value| !value.trim().is_empty());
    if std::env::var("PANOON_SERVICE_PINNED").as_deref() == Ok("1") {
        return service_port(configured.as_deref());
    }
    let url = configured.unwrap_or_else(|| crate::service::DEFAULT_SERVER_URL.to_string());
    service_port(Some(&crate::controller_discovery::follow_local_controller(&url)))
}

fn service_port(value: Option<&str>) -> Result<u16, String> {
    let Some(value) = value.filter(|value| !value.trim().is_empty()) else {
        return Ok(DEFAULT_PORT);
    };
    let url = reqwest::Url::parse(value)
        .map_err(|_| "PANOON_SERVICE_URL must be a local HTTP URL".to_string())?;
    let loopback = matches!(
        url.host_str(),
        Some("127.0.0.1" | "localhost" | "[::1]" | "::1")
    );
    if url.scheme() != "http"
        || !loopback
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(
            "PANOON_SERVICE_URL must be an HTTP loopback origin without credentials or a path"
                .to_string(),
        );
    }
    let port = url.port_or_known_default().unwrap_or(DEFAULT_PORT);
    if port < 1024 {
        return Err("PANOON_SERVICE_URL port must be between 1024 and 65535".to_string());
    }
    Ok(port)
}

fn read_json(path: &Path) -> Result<serde_json::Value, String> {
    serde_json::from_slice(&fs::read(path).map_err(|error| format!("{}: {error}", path.display()))?)
        .map_err(|error| format!("{}: {error}", path.display()))
}

fn require_file(path: &Path, missing: &mut Vec<String>) {
    if !path.is_file() {
        missing.push(format!("Missing file: {}", path.display()));
    }
}

fn verify_package(directory: &Path, missing: &mut Vec<String>) -> Option<serde_json::Value> {
    let package = match read_json(&directory.join("package.json")) {
        Ok(package) => package,
        Err(error) => {
            missing.push(format!("Invalid package: {error}"));
            return None;
        }
    };
    if let Some(dependencies) = package["dependencies"].as_object() {
        for name in dependencies.keys() {
            require_file(
                &directory
                    .join("node_modules")
                    .join(name)
                    .join("package.json"),
                missing,
            );
        }
    }
    Some(package)
}

fn parse_node_major(version: &str) -> Option<u64> {
    let version = version.trim().strip_prefix('v').unwrap_or(version.trim());
    let mut parts = version.split('.');
    let major = parts.next()?.parse().ok()?;
    parts.next()?.parse::<u64>().ok()?;
    parts.next()?.split('-').next()?.parse::<u64>().ok()?;
    Some(major)
}

fn probe_node(path: &Path) -> Result<String, String> {
    let mut command = Command::new(path);
    command.arg("--version");
    probe_node_command(command, Duration::from_secs(3))
        .map_err(|error| format!("Bundled Node {}: {error}", path.display()))
}

async fn read_node_version(stdout: impl tokio::io::AsyncRead + Unpin) -> Result<String, String> {
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
    // Node prints one short line. Never wait for pipe EOF: a descendant may
    // inherit stdout after Node exits. Take before buffering bounds allocation
    // even when a broken runtime writes an arbitrarily long line.
    let mut output = Vec::new();
    BufReader::new(stdout.take(257))
        .read_until(b'\n', &mut output)
        .await
        .map_err(|error| format!("cannot read version output: {error}"))?;
    if output.len() > 256 {
        return Err("version output exceeds 256 bytes".to_owned());
    }
    String::from_utf8(output)
        .map(|version| version.trim().to_owned())
        .map_err(|error| format!("invalid version output: {error}"))
}

async fn stop_node_probe(child: &mut tokio::process::Child) -> Result<(), String> {
    if child.try_wait().map_err(|error| error.to_string())?.is_none() {
        child.start_kill().map_err(|error| format!("cannot stop runtime: {error}"))?;
    }
    child.wait().await.map(|_| ())
        .map_err(|error| format!("cannot reap runtime: {error}"))
}

async fn collect_node_probe(child: &mut tokio::process::Child, timeout: Duration) -> Result<String, String> {
    let result = tokio::time::timeout(timeout, async {
        let stdout = child.stdout.take().ok_or("version check has no stdout")?;
        let version = read_node_version(stdout).await?;
        let exit = child.wait().await.map_err(|error| format!("version check failed: {error}"))?;
        if !exit.success() {
            return Err(format!("version check failed: {exit}"));
        }
        Ok(version)
    }).await.unwrap_or_else(|_| Err("version check timed out".to_owned()));
    match result {
        Ok(version) => Ok(version),
        Err(error) => match stop_node_probe(child).await {
            Ok(()) => Err(error),
            Err(cleanup) => Err(format!("{error}; {cleanup}")),
        },
    }
}

fn probe_node_command(mut command: Command, timeout: Duration) -> Result<String, String> {
    // A client's inherited TEMP/TMP may be unwritable. Version detection only
    // needs a bounded pipe, never a scratch file in that client's directory.
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    configure_background_process(&mut command);
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build()
        .map_err(|error| format!("cannot prepare version check: {error}"))?;
    runtime.block_on(async {
        let mut command = tokio::process::Command::from(command);
        command.kill_on_drop(true);
        #[cfg(windows)]
        let mut handles = {
            use std::os::windows::io::AsRawHandle;
            StandardHandleInheritance::clear(&[
                std::io::stdin().as_raw_handle(),
                std::io::stdout().as_raw_handle(),
                std::io::stderr().as_raw_handle(),
            ])?
        };
        let spawned = command.spawn();
        #[cfg(windows)]
        let restored = handles.restore();
        let mut child = spawned.map_err(|error| format!("cannot run version check: {error}"))?;
        #[cfg(windows)]
        if let Err(error) = restored {
            return match stop_node_probe(&mut child).await {
                Ok(()) => Err(error),
                Err(cleanup) => Err(format!("{error}; {cleanup}")),
            };
        }
        collect_node_probe(&mut child, timeout).await
    })
}

fn inspect_layout(
    layout: &BundleLayout,
    executable: &Path,
    port: &Result<u16, String>,
    node_probe: &impl Fn(&Path) -> Result<String, String>,
) -> McpIntegrationStatus {
    let mut missing = Vec::new();
    // The client must launch this exact executable. Resource readiness alone
    // is insufficient when a stale or moved launcher path was supplied.
    require_file(executable, &mut missing);
    let mut mcp_version = String::new();
    let mut tools = Vec::new();
    let manifest_path = layout.mcp_dir.join("integration.json");
    match fs::read(&manifest_path)
        .map_err(|error| error.to_string())
        .and_then(|source| {
            serde_json::from_slice::<IntegrationManifest>(&source)
                .map_err(|error| error.to_string())
        }) {
        Ok(manifest) => {
            mcp_version = manifest.version;
            tools = manifest.tools;
            let unique: HashSet<_> = tools.iter().collect();
            if mcp_version.trim().is_empty()
                || tools.is_empty()
                || unique.len() != tools.len()
                || tools.iter().any(|name| name.trim().is_empty())
            {
                missing.push(format!("Invalid MCP manifest: {}", manifest_path.display()));
            }
        }
        Err(error) => missing.push(format!("MCP manifest {}: {error}", manifest_path.display())),
    }
    for path in [
        "panoon-mcp.mjs",
        "src/server.bundle.mjs",
        "vendor/runtime-logging/logger.js",
        "vendor/runtime-logging/logger-worker.js",
        "vendor/runtime-logging/runtime-event.schema.json",
    ] {
        require_file(&layout.mcp_dir.join(path), &mut missing);
    }
    if let Some(package) = verify_package(&layout.mcp_dir, &mut missing) {
        if package["version"].as_str() != Some(mcp_version.as_str()) {
            missing.push("MCP manifest version does not match mcp/package.json".to_string());
        }
    }
    for path in [
        "server.js",
        "server-runtime.js",
        "discovery-relay.js",
        "observability/logger.js",
        "distributed/worker-process.js",
    ] {
        require_file(&layout.service_dir.join(path), &mut missing);
    }
    verify_package(&layout.service_dir, &mut missing);
    require_file(&layout.worker_binary, &mut missing);
    require_file(&layout.metadata_binary, &mut missing);
    require_file(&layout.metadata_script, &mut missing);
    let mut node_version = String::new();
    if layout.node_binary.is_file() {
        match node_probe(&layout.node_binary) {
            Ok(version) => {
                if !parse_node_major(&version).is_some_and(|major| major >= MIN_NODE_MAJOR) {
                    missing.push(format!("Bundled Node >=24 is required (found {version})"));
                }
                node_version = version;
            }
            Err(error) => missing.push(error),
        }
    } else {
        require_file(&layout.node_binary, &mut missing);
    }
    if let Err(error) = port {
        missing.push(error.clone());
    }
    McpIntegrationStatus {
        app_version: env!("CARGO_PKG_VERSION").to_owned(),
        mcp_version,
        transport: "stdio",
        command: executable.to_string_lossy().into_owned(),
        args: vec!["mcp".to_owned()],
        platform: platform(),
        node_version,
        ready: missing.is_empty(),
        missing,
        tools,
        service_url: format!(
            "http://127.0.0.1:{}",
            port.as_ref().copied().unwrap_or(DEFAULT_PORT)
        ),
        resource_dir: layout.resource_dir.to_string_lossy().into_owned(),
    }
}

fn select_layout(
    layouts: Vec<BundleLayout>,
    executable: &Path,
    port: &Result<u16, String>,
    node_probe: &impl Fn(&Path) -> Result<String, String>,
) -> (BundleLayout, McpIntegrationStatus) {
    let mut best: Option<(BundleLayout, McpIntegrationStatus)> = None;
    for layout in layouts {
        // Each candidate is validated as a complete distribution. Never take a
        // manifest from one installation and a script from another.
        let status = inspect_layout(&layout, executable, port, node_probe);
        if status.ready {
            return (layout, status);
        }
        let score = |status: &McpIntegrationStatus| {
            (
                usize::from(!status.mcp_version.is_empty()),
                usize::MAX - status.missing.len(),
            )
        };
        if best
            .as_ref()
            .is_none_or(|(_, previous)| score(&status) > score(previous))
        {
            best = Some((layout, status));
        }
    }
    best.expect("the executable directory always provides a resource candidate")
}

fn resolve_integration() -> Result<(BundleLayout, McpIntegrationStatus), String> {
    let executable =
        std::env::current_exe().map_err(|error| format!("Cannot locate PanoOn: {error}"))?;
    let executable = node_compatible_path(&executable);
    let port = service_port(std::env::var("PANOON_SERVICE_URL").ok().as_deref());
    Ok(select_layout(
        resource_layouts(&executable),
        &executable,
        &port,
        &probe_node,
    ))
}

pub fn integration_status() -> Result<McpIntegrationStatus, String> {
    resolve_integration().map(|(_, status)| status)
}

/// Private desktop agent bridge uses the bundled MCP runtime and installation check.
pub(crate) fn agent_runtime() -> Result<(PathBuf, PathBuf, String), String> {
    let (layout, status) = resolve_integration()?;
    if !status.ready { return Err(format!("MCP resources missing: {}", status.missing.join(", "))); }
    let entry = layout.service_dir.join("agent/host.mjs");
    if !entry.is_file() { return Err("Agent runtime missing; rebuild the desktop application".into()); }
    Ok((layout.node_binary, entry, status.command))
}

async fn stop_owned_controller(state: &AppState) -> Result<(), String> {
    if state
        .node_runtime
        .lock()
        .map_err(|_| "Runtime state is unavailable".to_string())?
        .controller
        .is_none()
    {
        return Ok(());
    }
    let _permit = tokio::time::timeout(Duration::from_secs(10), crate::runtime::process_lifecycle::lifecycle_guard()).await
        .map_err(|_| "等待自有控制服务生命周期锁超时；服务保持运行".to_string())??;
    let mut owned = state
        .node_runtime
        .lock()
        .map_err(|_| "Runtime state is unavailable".to_string())?.controller.take();
    // An external controller is deliberately untouched. The supervisor stores
    // it separately and only puts a child we created in `controller`.
    if let Some(process) = owned.as_mut() {
        if let Err(error) = service_supervisor::request_owned_controller_shutdown(process).await {
            state.node_runtime.lock().map_err(|_| "Runtime state is unavailable")?.controller = owned;
            return Err(error);
        }
    }
    let (owned, result) = tokio::task::spawn_blocking(move || {
        let result = stop_managed_process(&mut owned);
        (owned, result)
    }).await.map_err(|error| format!("关闭自有控制服务任务异常：{error}"))?;
    if owned.is_some() { state.node_runtime.lock().map_err(|_| "Runtime state is unavailable")?.controller = owned; }
    result
}

fn report_cleanup(result: Result<(), impl std::fmt::Display>) {
    if let Err(error) = result {
        eprintln!("PanoOn MCP cleanup: {error}");
    }
}

fn open_lock_file(path: &Path) -> Result<fs::File, String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let mut options = fs::OpenOptions::new();
    options.create(true).truncate(false).read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
        .open(path)
        .map_err(|error| format!("Cannot open MCP lease lock {}: {error}", path.display()))
}

fn try_exclusive_file(path: &Path) -> Result<Option<fs::File>, String> {
    let file = open_lock_file(path)?;
    match fs2::FileExt::try_lock_exclusive(&file) {
        Ok(()) => Ok(Some(file)),
        Err(error)
            if error.kind() == std::io::ErrorKind::WouldBlock
                || error.raw_os_error() == fs2::lock_contended_error().raw_os_error() =>
        {
            Ok(None)
        }
        Err(error) => Err(format!("Cannot lock MCP lease {}: {error}", path.display())),
    }
}

fn exclusive_file(path: &Path) -> Result<fs::File, String> {
    let started = Instant::now();
    loop {
        if let Some(file) = try_exclusive_file(path)? {
            return Ok(file);
        }
        if started.elapsed() >= Duration::from_secs(5) {
            return Err("MCP lease registration timed out".to_owned());
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

pub(crate) struct ClientLease {
    file: fs::File,
    path: PathBuf,
}
impl Drop for ClientLease {
    fn drop(&mut self) {
        let _ = fs2::FileExt::unlock(&self.file);
        let _ = fs::remove_file(&self.path);
    }
}

struct LeaseRegistry {
    directory: PathBuf,
}
impl LeaseRegistry {
    fn for_port(port: u16) -> Result<Self, String> {
        Ok(Self {
            directory: crate::runtime::process_lifecycle::runtime_directory()?
                .join("mcp")
                .join(port.to_string()),
        })
    }
    fn registration_lock(&self) -> Result<fs::File, String> {
        exclusive_file(&self.directory.join("registration.lock"))
    }
    fn host_lock(&self) -> Result<Option<fs::File>, String> {
        try_exclusive_file(&self.directory.join("host.lock"))
    }
    fn acquire(&self) -> Result<ClientLease, String> {
        let _registration = self.registration_lock()?;
        let path = self
            .directory
            .join("clients")
            .join(format!("{}.lease", uuid::Uuid::new_v4()));
        let file = open_lock_file(&path)?;
        fs2::FileExt::lock_exclusive(&file).map_err(|error| error.to_string())?;
        Ok(ClientLease { file, path })
    }
    fn active_clients(&self) -> Result<usize, String> {
        let _registration = self.registration_lock()?;
        self.active_clients_locked()
    }
    fn active_clients_locked(&self) -> Result<usize, String> {
        let entries = match fs::read_dir(self.directory.join("clients")) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(0),
            Err(error) => return Err(error.to_string()),
        };
        let mut active = 0;
        for entry in entries {
            let path = entry.map_err(|error| error.to_string())?.path();
            if path
                .extension()
                .is_none_or(|extension| extension != "lease")
            {
                continue;
            }
            let file = match fs::OpenOptions::new().read(true).write(true).open(&path) {
                Ok(file) => file,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(error) => return Err(error.to_string()),
            };
            match fs2::FileExt::try_lock_exclusive(&file) {
                Ok(()) => {
                    drop(file);
                    let _ = fs::remove_file(path);
                }
                Err(error)
                    if error.kind() == std::io::ErrorKind::WouldBlock
                        || error.raw_os_error() == fs2::lock_contended_error().raw_os_error() =>
                {
                    active += 1
                }
                Err(error) => return Err(error.to_string()),
            }
        }
        Ok(active)
    }
}

pub(crate) fn acquire_controller_lease(port: u16) -> Result<ClientLease, String> {
    LeaseRegistry::for_port(port)?.acquire()
}

fn controller_checkpoint() -> Result<PathBuf, String> {
    let base =
        directories::BaseDirs::new().ok_or("Cannot locate the application data directory")?;
    let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json"))
        .map_err(|error| error.to_string())?;
    let identifier = config["identifier"]
        .as_str()
        .ok_or("Application identifier is missing")?;
    // Match app.path().app_data_dir(), including Windows' roaming directory.
    Ok(base
        .data_dir()
        .join(identifier)
        .join("area-jobs/queue.json"))
}

fn validate_mcp_service_version(
    identity: &serde_json::Value,
    version: &serde_json::Value,
) -> Result<(), String> {
    let missing: Vec<_> = REQUIRED_MCP_SERVICE_FEATURES
        .iter()
        .filter(|feature| !version["features"].as_array().is_some_and(|features| {
            features.iter().any(|value| value.as_str() == Some(**feature))
        }))
        .copied()
        .collect();
    if !missing.is_empty() {
        return Err(format!("本地控制服务缺少 MCP 所需能力：{}", missing.join(", ")));
    }
    if &version["runtime"] != identity {
        return Err("能力检查期间本地控制服务实例发生变化，请重试".into());
    }
    Ok(())
}

async fn mcp_controller_identity(server_url: &str) -> Result<serde_json::Value, String> {
    let identity = service_supervisor::controller_identity(server_url, None).await?;
    let version = crate::commands::service::distributed_worker_http_client()?
        .get(format!("{server_url}/version"))
        .send().await.map_err(|error| error.to_string())?
        .error_for_status().map_err(|error| error.to_string())?
        .json::<serde_json::Value>().await.map_err(|error| error.to_string())?;
    validate_mcp_service_version(&identity, &version)?;
    Ok(identity)
}

async fn select_compatible_mcp_port(candidates: &[u16]) -> Result<u16, String> {
    // Windows can take roughly two seconds to report ConnectionRefused for a free
    // loopback port. Probe candidates together instead of multiplying that
    // delay by the number of fallback ports.
    let listeners = futures::future::join_all(candidates.iter().map(|&port| async move {
        let address = std::net::SocketAddr::from(([127, 0, 0, 1], port));
        match tokio::time::timeout(
            Duration::from_secs(3), tokio::net::TcpStream::connect(address),
        ).await {
            Ok(Ok(connection)) => { drop(connection); Some(true) }
            Ok(Err(error)) if error.kind() == std::io::ErrorKind::ConnectionRefused => Some(false),
            _ => None,
        }
    })).await;
    let mut available = None;
    for (&port, listening) in candidates.iter().zip(listeners) {
        // Check all existing candidates before starting another service. This
        // preserves job visibility when a previously used earlier port is free.
        // A Windows Node listener can permit another bind via SO_REUSEADDR.
        // An accepted TCP connection is therefore stronger evidence than bind
        // success; only an explicitly refused connection can mean "free".
        match listening {
            Some(true) => {
                if tokio::time::timeout(
                    CONTROLLER_HEALTH_TIMEOUT,
                    mcp_controller_identity(&format!("http://127.0.0.1:{port}")),
                ).await.is_ok_and(|result| result.is_ok()) {
                    return Ok(port);
                }
            }
            Some(false) => {
                // The controller listens on every interface. A loopback bind
                // can succeed while another program holds the port on a LAN
                // address, and the controller's listen would then fail.
                if let Ok(listener) = std::net::TcpListener::bind(("0.0.0.0", port)) {
                    drop(listener);
                    available.get_or_insert(port);
                }
            }
            // Timeouts, permissions, and other errors do not establish that a
            // port is unused. Leave the existing listener/state untouched.
            None => {}
        }
    }
    available.ok_or_else(|| "无法找到可用的本地 MCP 服务端口；既有服务和任务均已保留".into())
}

fn fallback_checkpoint(port: u16) -> Result<PathBuf, String> {
    // Side-by-side controllers must never write the old controller's queue,
    // distributed state, or pairing credentials, including explicit overrides.
    Ok(crate::runtime::process_lifecycle::runtime_directory()?
        .join("mcp").join(port.to_string()).join("area-jobs/queue.json"))
}

fn requires_isolated_checkpoint(port: u16, preferred_port: u16) -> bool {
    // An explicitly selected fallback port also has its own queue. Otherwise a
    // later client could recreate that controller against the default queue.
    port != preferred_port || MCP_FALLBACK_PORTS.contains(&port)
}

fn mcp_port_candidates(preferred: u16, pinned: bool) -> Vec<u16> {
    if pinned { return vec![preferred]; }
    std::iter::once(preferred)
        .chain(MCP_FALLBACK_PORTS.filter(|port| *port != preferred)).collect()
}

async fn has_active_distributed_work(port: u16) -> bool {
    if port == 0 { return false; }
    let client = match reqwest::Client::builder().timeout(Duration::from_secs(2)).build() {
        Ok(client) => client,
        Err(_) => return true,
    };
    let base = format!("http://127.0.0.1:{port}");
    let jobs = client.get(format!("{base}/v1/distributed/jobs?limit=50")).send().await
        .ok().and_then(|response| response.error_for_status().ok());
    let jobs = match jobs {
        Some(response) => response.json::<serde_json::Value>().await.ok(),
        None => None,
    };
    let workers = client.get(format!("{base}/v1/distributed/workers")).send().await
        .ok().and_then(|response| response.error_for_status().ok());
    let workers = match workers {
        Some(response) => response.json::<serde_json::Value>().await.ok(),
        None => None,
    };
    distributed_work_requires_host(jobs.as_ref(), workers.as_ref())
}

fn distributed_work_requires_host(
    jobs: Option<&serde_json::Value>,
    workers: Option<&serde_json::Value>,
) -> bool {
    let active_jobs = jobs.and_then(|value| value["jobs"].as_array()).is_some_and(|jobs| {
        jobs.iter().any(|job| matches!(job["state"].as_str(), Some("running" | "pausing")))
    });
    let online_workers = workers.and_then(|value| value["summary"]["online"].as_u64()).unwrap_or(0);
    active_jobs || online_workers > 0
}

async fn retire_idle_host(
    state: &AppState,
    registry: &LeaseRegistry,
    host_lock: &mut Option<fs::File>,
    port: u16,
) -> Result<bool, String> {
    let _registration = registry.registration_lock()?;
    if registry.active_clients_locked()? > 0 {
        return Ok(false);
    }
    // A running job or an attached Worker must outlive the last MCP client.
    // Queued jobs are already durable checkpoints: when no client or Worker is
    // present there is no process that can make progress on them, so keeping a
    // hidden host alive would only leave an orphaned PanoOne process after the
    // client is killed. The next client can resume the queued work from disk.
    if has_active_distributed_work(port).await {
        return Ok(false);
    }
    stop_owned_controller(state).await?;
    // A new client must find host.lock available as soon as it can register.
    // Log draining and logger.close() can continue after ownership is released.
    drop(host_lock.take());
    Ok(true)
}

fn run_service_host(status: &McpIntegrationStatus) -> Result<i32, String> {
    let port = service_port(Some(&status.service_url))?;
    let registry = LeaseRegistry::for_port(port)?;
    let Some(host) = registry.host_lock()? else {
        return Ok(0);
    };
    let mut host = Some(host);
    {
        let _registration = registry.registration_lock()?;
        if registry.active_clients_locked()? == 0 {
            drop(host.take());
            return Ok(0);
        }
    }
    let logger = crate::observability::initialize(SERVICE_HOST_LOG_COMPONENT)
        .map_err(|error| format!("{error:#}"))?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|error| error.to_string())?;
    let state = AppState::default();
    let result = runtime.block_on(async {
        tokio::time::timeout(
            SERVICE_HOST_STARTUP_TIMEOUT,
            service_supervisor::ensure_controller(
                &state,
                controller_checkpoint()?,
                port,
                None,
                None,
                None,
            ),
        )
        .await
        .map_err(|_| {
            format!(
                "MCP service host startup timed out after {} seconds",
                SERVICE_HOST_STARTUP_TIMEOUT.as_secs()
            )
        })??;
        if state
            .node_runtime
            .lock()
            .map_err(|_| "Runtime state is unavailable")?
            .controller
            .is_none()
        {
            // A desktop or independently managed service already owns this port.
            drop(host.take());
            return Ok(0);
        }
        let mut idle_since = None;
        loop {
            if registry.active_clients()? > 0 {
                idle_since = None;
            } else if idle_since.get_or_insert_with(Instant::now).elapsed()
                >= Duration::from_secs(1)
            {
                // Serialize the final lease check with new clients, so a client
                // either joins this service or starts a new host after cleanup.
                if retire_idle_host(&state, &registry, &mut host, port).await? {
                    return Ok(0);
                }
                idle_since = None;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    });
    if result.is_err() {
        report_cleanup(runtime.block_on(stop_owned_controller(&state)));
    }
    report_cleanup(crate::runtime::process_lifecycle::wait_for_output());
    report_cleanup(logger.close());
    result
}

fn wait_for_controller(
    runtime: &tokio::runtime::Runtime,
    status: &McpIntegrationStatus,
    host: &mut Child,
    host_stderr: &Path,
) -> Result<(), String> {
    let deadline = Instant::now() + MCP_CONTROLLER_STARTUP_TIMEOUT;
    let mut failure = String::new();
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        let checked = runtime.block_on(async {
            tokio::time::timeout(
                remaining.min(CONTROLLER_HEALTH_TIMEOUT),
                mcp_controller_identity(&status.service_url),
            )
            .await
        });
        match checked {
            Ok(Ok(_)) => return Ok(()),
            Ok(Err(error)) => failure = error,
            Err(_) => failure = "controller health request timed out".to_owned(),
        }
        if let Some(exit) = host.try_wait().map_err(|error| error.to_string())? {
            if !exit.success() {
                return Err(format!(
                    "MCP service host exited with {exit}; {failure}. Host diagnostics: {}",
                    host_stderr.display()
                ));
            }
        }
        std::thread::sleep(
            Duration::from_millis(100).min(deadline.saturating_duration_since(Instant::now())),
        );
    }
    Err(format!(
        "MCP local service did not start within {} seconds: {failure}. Host diagnostics: {}",
        MCP_CONTROLLER_STARTUP_TIMEOUT.as_secs(),
        host_stderr.display()
    ))
}

#[cfg(windows)]
struct StandardHandleInheritance {
    saved: Vec<(windows::Win32::Foundation::HANDLE, u32)>,
}

#[cfg(windows)]
impl StandardHandleInheritance {
    fn clear(handles: &[std::os::windows::io::RawHandle]) -> Result<Self, String> {
        use windows::Win32::Foundation::{
            GetHandleInformation, SetHandleInformation, HANDLE, HANDLE_FLAGS, HANDLE_FLAG_INHERIT,
        };
        let mut guard = Self { saved: Vec::new() };
        for raw in handles {
            let handle = HANDLE(*raw);
            if handle.is_invalid() || guard.saved.iter().any(|(saved, _)| *saved == handle) {
                continue;
            }
            let mut flags = 0;
            unsafe { GetHandleInformation(handle, &mut flags) }
                .map_err(|error| format!("Cannot inspect standard handle inheritance: {error}"))?;
            if flags & HANDLE_FLAG_INHERIT.0 != 0 {
                guard.saved.push((handle, flags));
                unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT.0, HANDLE_FLAGS(0)) }
                    .map_err(|error| {
                        format!("Cannot isolate standard handle inheritance: {error}")
                    })?;
            }
        }
        Ok(guard)
    }

    fn restore(&mut self) -> Result<(), String> {
        use windows::Win32::Foundation::{SetHandleInformation, HANDLE_FLAGS, HANDLE_FLAG_INHERIT};
        let mut failures = Vec::new();
        self.saved.retain(|(handle, flags)| {
            match unsafe {
                SetHandleInformation(*handle, HANDLE_FLAG_INHERIT.0, HANDLE_FLAGS(*flags))
            } {
                Ok(()) => false,
                Err(error) => {
                    failures.push(error.to_string());
                    true
                }
            }
        });
        if failures.is_empty() {
            Ok(())
        } else {
            Err(format!(
                "Cannot restore standard handle inheritance: {}",
                failures.join("; ")
            ))
        }
    }
}

#[cfg(windows)]
impl Drop for StandardHandleInheritance {
    fn drop(&mut self) {
        if let Err(error) = self.restore() {
            eprintln!("PanoOn MCP: {error}");
        }
    }
}

#[cfg(windows)]
fn spawn_with_isolated_handles(
    command: &mut Command,
    handles: &[std::os::windows::io::RawHandle],
) -> Result<Child, String> {
    let mut guard = StandardHandleInheritance::clear(handles)?;
    let spawned = command.spawn().map_err(|error| error.to_string());
    let restored = guard.restore();
    match (spawned, restored) {
        (result, Ok(())) => result,
        (Ok(mut child), Err(error)) => {
            let _ = child.kill();
            let _ = child.wait();
            Err(error)
        }
        (Err(error), Err(restoration)) => Err(format!("{error}; {restoration}")),
    }
}

fn spawn_service_host(command: &mut Command) -> Result<Child, String> {
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        // Stable Rust's CreateProcessW uses bInheritHandles=TRUE even when all
        // three child stdio streams are redirected. Exclude the MCP client's
        // original handles for this spawn, then restore them for its bridge.
        spawn_with_isolated_handles(
            command,
            &[
                std::io::stdin().as_raw_handle(),
                std::io::stdout().as_raw_handle(),
                std::io::stderr().as_raw_handle(),
            ],
        )
    }
    #[cfg(not(windows))]
    command.spawn().map_err(|error| error.to_string())
}

/// Called before desktop/TUI/web initialization. The bridge inherits protocol
/// handles directly; process_lifecycle::spawn captures stderr and cannot be used.
pub fn run(arguments: &[OsString]) -> Result<i32, String> {
    let check = arguments.len() == 1 && arguments[0] == "--check";
    let service_host = arguments.len() == 1 && arguments[0] == "--service-host";
    if !arguments.is_empty() && !check && !service_host {
        return Err("Usage: panoon mcp [--check]".to_string());
    }
    let (layout, mut status) = resolve_integration()?;
    if check {
        println!(
            "{}",
            serde_json::to_string(&status).map_err(|error| error.to_string())?
        );
        return Ok(if status.ready { 0 } else { 78 });
    }
    if !status.ready {
        return Err(format!(
            "MCP installation is incomplete:\n{}",
            status.missing.join("\n")
        ));
    }
    for (key, path) in [
        ("PANOON_NODE_BIN", &layout.node_binary),
        (
            "PANOON_SERVICE_SCRIPT",
            &layout.service_dir.join("server.js"),
        ),
        ("PANOON_WORKER_BIN", &layout.worker_binary),
        ("PANOON_WORKER_BINARY", &layout.worker_binary),
        ("PANOON_METADATA_RUNTIME_BIN", &layout.metadata_binary),
        ("PANOON_METADATA_RUNTIME_SCRIPT", &layout.metadata_script),
    ] {
        std::env::set_var(key, path);
    }
    std::env::set_var("PANOON_SERVICE_URL", &status.service_url);
    for (key, value) in crate::network::child_proxy_environment().map_err(|error| error.to_string())? {
        std::env::set_var(key, value);
    }
    if service_host {
        return run_service_host(&status);
    }
    let logger =
        crate::observability::initialize(MCP_LOG_COMPONENT).map_err(|error| format!("{error:#}"))?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|error| error.to_string())?;
    let result = (|| {
        let preferred_port = if std::env::var("PANOON_SERVICE_PINNED").as_deref() == Ok("1") {
            service_port(Some(&status.service_url))?
        } else {
            service_port(Some(&crate::controller_discovery::follow_local_controller(&status.service_url)))?
        };
        // Desktop Agent turns receive a verified, leased endpoint. A transient
        // outage must not silently move this client to a different job queue.
        let candidates = mcp_port_candidates(preferred_port,
            std::env::var("PANOON_SERVICE_PINNED").as_deref() == Ok("1"));
        let port = runtime.block_on(select_compatible_mcp_port(&candidates))?;
        status.service_url = format!("http://127.0.0.1:{port}");
        std::env::set_var("PANOON_SERVICE_URL", &status.service_url);
        let registry = LeaseRegistry::for_port(port)?;
        let _lease = registry.acquire()?;
        let host_stderr = registry
            .directory
            .join(format!("host-{}.stderr.log", uuid::Uuid::new_v4()));
        let mut host_command = Command::new(&status.command);
        host_command
            .args(["mcp", "--service-host"])
            .envs(logger.child_environment())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            // A shared host may outlive this client. It must not retain any
            // client pipe, including stderr, or its close event would hang.
            .stderr(Stdio::from(open_lock_file(&host_stderr)?));
        if requires_isolated_checkpoint(port, preferred_port) {
            let checkpoint = fallback_checkpoint(port)?;
            let directory = checkpoint.parent().ok_or("MCP checkpoint directory is missing")?;
            host_command.env("PANOON_AREA_JOB_STATE_FILE", &checkpoint)
                .env("PANOON_DISTRIBUTED_STATE_FILE", directory.join("distributed-jobs.json"));
            eprintln!("PanoOne MCP: 使用独立的本地服务状态目录：{}", status.service_url);
        }
        configure_background_process(&mut host_command);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            host_command.process_group(0);
        }
        let mut host = spawn_service_host(&mut host_command)
            .map_err(|error| format!("Cannot start MCP service host: {error}"))?;
        let ready = wait_for_controller(&runtime, &status, &mut host, &host_stderr);
        // The host owns the controller after this launcher exits. Reap it if it
        // exits first without keeping the launcher alive for other clients.
        std::thread::spawn(move || {
            let _ = host.wait();
            if fs::metadata(&host_stderr).is_ok_and(|metadata| metadata.len() == 0) {
                let _ = fs::remove_file(&host_stderr);
            }
        });
        ready?;
        let mut command = Command::new(&layout.node_binary);
        command
            .arg(layout.mcp_dir.join("panoon-mcp.mjs"))
            .envs(logger.child_environment())
            .stdin(Stdio::inherit())
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit());
        configure_background_process(&mut command);
        let exit = command
            .spawn()
            .map_err(|error| format!("Cannot start MCP: {error}"))?
            .wait()
            .map_err(|error| format!("Cannot wait for MCP: {error}"))?;
        Ok(exit.code().unwrap_or(1))
    })();
    report_cleanup(logger.close());
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("../.integration/mcp-launcher")
                .join(uuid::Uuid::new_v4().to_string());
            fs::create_dir_all(&root).unwrap();
            Self(root)
        }
        fn write(&self, path: &str, source: &str) {
            let path = self.0.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, source).unwrap();
        }
        fn layout(&self) -> BundleLayout {
            BundleLayout::packaged(self.0.clone(), &self.0)
        }
        fn complete(&self) {
            self.write(
                "mcp/integration.json",
                r#"{"version":"1.0.0","tools":["panoon_health"]}"#,
            );
            self.write(
                "mcp/package.json",
                r#"{"version":"1.0.0","dependencies":{"pino":"9"}}"#,
            );
            self.write("mcp/node_modules/pino/package.json", "{}");
            self.write("service-runtime/package.json", r#"{"version":"0.5.5"}"#);
            for path in [
                "mcp/panoon-mcp.mjs",
                "mcp/src/server.bundle.mjs",
                "mcp/vendor/runtime-logging/logger.js",
                "mcp/vendor/runtime-logging/logger-worker.js",
                "mcp/vendor/runtime-logging/runtime-event.schema.json",
                "service-runtime/server.js",
                "service-runtime/server-runtime.js",
                "service-runtime/discovery-relay.js",
                "service-runtime/observability/logger.js",
                "service-runtime/distributed/worker-process.js",
            ] {
                self.write(path, "fixture");
            }
            self.write(&binary_name("panoon-service-runtime"), "fixture");
            self.write(&binary_name("panoon-worker"), "fixture");
            let python = if cfg!(windows) { "python-runtime/python/python.exe" } else { "python-runtime/python/bin/python3" };
            self.write(python, "fixture");
            self.write("python-runtime/mapillary-runtime/fetch.py", "fixture");
            self.write(&binary_name("panoon"), "fixture");
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }
    fn node24(_: &Path) -> Result<String, String> {
        Ok("v24.14.0".to_string())
    }
    fn inspect(fixture: &Fixture) -> McpIntegrationStatus {
        inspect_layout(
            &fixture.layout(),
            &fixture.0.join(binary_name("panoon")),
            &Ok(DEFAULT_PORT),
            &node24,
        )
    }

    #[test]
    fn complete_installation_reports_manifest_and_absolute_launcher_command() {
        let fixture = Fixture::new();
        fixture.complete();
        let status = inspect(&fixture);
        assert!(status.ready, "{:?}", status.missing);
        assert_eq!(status.mcp_version, "1.0.0");
        assert_eq!(status.tools, ["panoon_health"]);
        assert_eq!(status.args, ["mcp"]);
        assert!(Path::new(&status.command).is_absolute());
        assert_eq!(status.service_url, "http://127.0.0.1:8787");
    }

    #[test]
    fn missing_relay_module_reports_an_incomplete_service_bundle() {
        let fixture = Fixture::new();
        fixture.complete();
        fs::remove_file(fixture.0.join("service-runtime/discovery-relay.js")).unwrap();
        let status = inspect(&fixture);
        assert!(!status.ready);
        assert!(status.missing.iter().any(|message| message.contains("discovery-relay.js")));
    }

    #[test]
    fn launcher_path_with_spaces_and_chinese_is_exact_and_must_exist() {
        let fixture = Fixture::new();
        fixture.complete();
        let executable = fixture.0.join("PanoOne portable 空格 中文").join(binary_name("panoon"));
        fs::create_dir_all(executable.parent().unwrap()).unwrap();
        fs::write(&executable, "fixture").unwrap();
        let status = inspect_layout(&fixture.layout(), &executable, &Ok(DEFAULT_PORT), &node24);
        assert!(status.ready, "{:?}", status.missing);
        assert_eq!(status.command, executable.to_string_lossy());
        assert_eq!(status.args, ["mcp"]);
        fs::remove_file(&executable).unwrap();
        let missing = inspect_layout(&fixture.layout(), &executable, &Ok(DEFAULT_PORT), &node24);
        assert!(!missing.ready);
        assert!(missing.missing.iter().any(|message| message.contains("PanoOne portable 空格 中文")));
    }

    #[cfg(windows)]
    #[test]
    fn verbatim_drive_and_unc_resources_keep_unicode_and_share_names() {
        for (verbatim, ordinary) in [
            (r"\\?\D:\PanoOne 便携\资源", r"D:\PanoOne 便携\资源"),
            (
                r"\\?\UNC\共享主机\数据共享\PanoOne 便携",
                r"\\共享主机\数据共享\PanoOne 便携",
            ),
        ] {
            let layout = BundleLayout::packaged(PathBuf::from(verbatim), Path::new(verbatim));
            let root = Path::new(ordinary);
            assert_eq!(layout.resource_dir, root);
            assert_eq!(layout.mcp_dir, root.join("mcp"));
            assert_eq!(layout.service_dir, root.join("service-runtime"));
            assert_eq!(
                layout.node_binary,
                root.join(binary_name("panoon-service-runtime"))
            );
            assert_eq!(
                layout.worker_binary,
                root.join(binary_name("panoon-worker"))
            );
            assert!(layout.resource_dir.is_absolute());
            assert_eq!(node_compatible_path(root), root);
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_resource_normalization_preserves_native_os_string_code_units() {
        use std::os::windows::ffi::{OsStrExt, OsStringExt};
        let suffix = [b'\\' as u16, 0xd800, b' ' as u16, 0x8d44, 0x6e90];
        let mut original: Vec<_> = r"\\?\D:".encode_utf16().collect();
        original.extend(suffix);
        let mut expected: Vec<_> = "D:".encode_utf16().collect();
        expected.extend(suffix);
        let path = PathBuf::from(OsString::from_wide(&original));
        assert_eq!(
            node_compatible_path(&path)
                .as_os_str()
                .encode_wide()
                .collect::<Vec<_>>(),
            expected
        );
    }

    #[cfg(windows)]
    #[test]
    fn host_handle_guard_restores_temporary_handle_flags_on_success_and_error() {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::{
            GetHandleInformation, SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT,
        };
        let fixture = Fixture::new();
        let file = open_lock_file(&fixture.0.join("temporary-inheritable-handle")).unwrap();
        let raw = file.as_raw_handle();
        let inherited = |raw| {
            let mut flags = 0;
            unsafe { GetHandleInformation(HANDLE(raw), &mut flags) }.unwrap();
            flags & HANDLE_FLAG_INHERIT.0 != 0
        };
        unsafe { SetHandleInformation(HANDLE(raw), HANDLE_FLAG_INHERIT.0, HANDLE_FLAG_INHERIT) }
            .unwrap();
        {
            let mut guard = StandardHandleInheritance::clear(&[raw, raw]).unwrap();
            assert!(!inherited(raw));
            guard.restore().unwrap();
            assert!(inherited(raw));
        }
        {
            let _guard = StandardHandleInheritance::clear(&[raw]).unwrap();
            assert!(!inherited(raw));
        }
        assert!(inherited(raw));
        // A real CreateProcess failure must also restore the temporary flags.
        let mut missing = Command::new(fixture.0.join("absent-service-host.exe"));
        assert!(spawn_with_isolated_handles(&mut missing, &[raw]).is_err());
        assert!(inherited(raw));
        // No actual stdin/stdout/stderr flags are changed by this test.
    }

    #[cfg(not(windows))]
    #[test]
    fn resource_normalization_keeps_non_windows_paths_unchanged() {
        let path = Path::new("/opt/PanoOne 便携/resources");
        assert_eq!(node_compatible_path(path), path);
    }

    #[test]
    fn launcher_and_service_host_roles_open_and_close_real_runtime_logs() {
        let fixture = Fixture::new();
        for component in [MCP_LOG_COMPONENT, SERVICE_HOST_LOG_COMPONENT] {
            let logger =
                crate::observability::RuntimeLogger::open(fixture.0.join(component), component)
                    .unwrap_or_else(|error| {
                        panic!("cannot open {component} runtime log: {error:#}")
                    });
            let process_path = logger.writer.directory.join("process.json");
            logger
                .close()
                .unwrap_or_else(|error| panic!("cannot close {component} runtime log: {error:#}"));
            let process = read_json(&process_path).unwrap();
            assert_eq!(process["identity"]["component"], component);
            assert_eq!(process["state"], "closed");
        }
    }

    #[test]
    fn absent_manifest_and_version_mismatch_cannot_report_ready() {
        let fixture = Fixture::new();
        fixture.complete();
        fs::remove_file(fixture.0.join("mcp/integration.json")).unwrap();
        let status = inspect(&fixture);
        assert!(!status.ready);
        assert!(status.mcp_version.is_empty());
        assert!(status.tools.is_empty());
        assert!(status
            .missing
            .iter()
            .any(|message| message.contains("MCP manifest")));
        fixture.write(
            "mcp/integration.json",
            r#"{"version":"0.2.24","tools":["old_tool"]}"#,
        );
        assert!(inspect(&fixture)
            .missing
            .iter()
            .any(|message| message.contains("version does not match")));
    }

    #[test]
    fn missing_production_dependency_and_old_node_are_rejected() {
        let fixture = Fixture::new();
        fixture.complete();
        let executable = fixture.0.join(binary_name("panoon"));
        fs::write(&executable, "fixture").unwrap();
        fs::remove_file(fixture.0.join("mcp/node_modules/pino/package.json")).unwrap();
        let status = inspect_layout(
            &fixture.layout(),
            &executable,
            &Ok(DEFAULT_PORT),
            &|_| Ok("v22.18.0".to_owned()),
        );
        assert!(!status.ready);
        assert!(status
            .missing
            .iter()
            .any(|message| message.contains("node_modules") && message.contains("pino")));
        assert!(status
            .missing
            .iter()
            .any(|message| message.contains("Node >=24")));
        for version in ["v24.0.0", "v25.1.0", "24.14.1"] {
            assert!(parse_node_major(version).is_some_and(|major| major >= 24));
        }
        for version in ["", "node 24", "v24", "v24.0.bad"] {
            assert_eq!(parse_node_major(version), None);
        }
    }

    #[test]
    fn resources_are_never_combined_between_incomplete_installations() {
        let old = Fixture::new();
        old.complete();
        fs::remove_file(old.0.join("mcp/integration.json")).unwrap();
        let new = Fixture::new();
        new.complete();
        fs::remove_file(new.0.join("mcp/src/server.bundle.mjs")).unwrap();
        let (_, status) = select_layout(
            vec![old.layout(), new.layout()],
            &old.0.join(binary_name("panoon")),
            &Ok(DEFAULT_PORT),
            &node24,
        );
        assert!(!status.ready);
        assert_eq!(status.resource_dir, new.0.to_string_lossy());
        new.write("mcp/src/server.bundle.mjs", "fixture");
        let (_, status) = select_layout(
            vec![old.layout(), new.layout()],
            &old.0.join(binary_name("panoon")),
            &Ok(DEFAULT_PORT),
            &node24,
        );
        assert!(status.ready);
        assert_eq!(status.resource_dir, new.0.to_string_lossy());
    }

    #[cfg(debug_assertions)]
    #[test]
    fn development_fallback_requires_the_actual_build_output_location() {
        let fixture = Fixture::new();
        let name = binary_name(env!("CARGO_PKG_NAME"));
        fixture.write(&format!("target/debug/{name}"), "fixture");
        fixture.write(
            &format!("target/x86_64-pc-windows-msvc/release/{name}"),
            "fixture",
        );
        fixture.write(&format!("portable/{name}"), "fixture");
        fixture.write(&format!("target/debug/copied/{name}"), "fixture");
        let target = fixture.0.join("target");
        assert!(is_development_executable(
            &target.join("debug").join(&name),
            &target
        ));
        assert!(is_development_executable(
            &target.join("x86_64-pc-windows-msvc/release").join(&name),
            &target
        ));
        assert!(!is_development_executable(
            &fixture.0.join("portable").join(&name),
            &target
        ));
        assert!(!is_development_executable(
            &target.join("debug/copied").join(&name),
            &target
        ));
    }

    #[test]
    fn service_host_lock_is_exclusive_until_its_owner_exits() {
        let fixture = Fixture::new();
        let registry = LeaseRegistry {
            directory: fixture.0.clone(),
        };
        let first = registry.host_lock().unwrap().unwrap();
        assert!(registry.host_lock().unwrap().is_none());
        drop(first);
        assert!(registry.host_lock().unwrap().is_some());
    }

    #[tokio::test]
    async fn retiring_host_releases_ownership_before_log_cleanup_and_new_registration() {
        let fixture = Fixture::new();
        let registry = LeaseRegistry {
            directory: fixture.0.clone(),
        };
        let mut old_host = registry.host_lock().unwrap();
        let old_client = registry.acquire().unwrap();
        let state = AppState::default();
        assert!(!retire_idle_host(&state, &registry, &mut old_host, 0)
            .await
            .unwrap());
        assert!(old_host.is_some());
        assert!(registry.host_lock().unwrap().is_none());
        drop(old_client);
        assert!(retire_idle_host(&state, &registry, &mut old_host, 0)
            .await
            .unwrap());
        // The old host remains in its logger-cleanup scope. A client that
        // registers now must be able to start a successor immediately.
        let new_client = registry.acquire().unwrap();
        let new_host = registry
            .host_lock()
            .unwrap()
            .expect("retired host still owns host.lock");
        assert!(old_host.is_none());
        assert_eq!(registry.active_clients().unwrap(), 1);
        assert!(
            registry.host_lock().unwrap().is_none(),
            "two successors acquired ownership"
        );
        drop(new_host);
        drop(new_client);
    }

    #[test]
    fn two_client_leases_survive_one_client_exit_and_expired_leases_are_removed() {
        let fixture = Fixture::new();
        let registry = LeaseRegistry {
            directory: fixture.0.clone(),
        };
        let a = registry.acquire().unwrap();
        let b = registry.acquire().unwrap();
        assert_eq!(registry.active_clients().unwrap(), 2);
        drop(a);
        assert_eq!(registry.active_clients().unwrap(), 1);
        drop(b);
        fixture.write("clients/abandoned.lease", "");
        assert_eq!(registry.active_clients().unwrap(), 0);
        assert!(!fixture.0.join("clients/abandoned.lease").exists());
    }

    #[test]
    fn queued_jobs_do_not_keep_an_idle_service_host_alive() {
        let queued = serde_json::json!({
            "jobs": [{ "state": "queued" }]
        });
        let no_workers = serde_json::json!({
            "summary": { "online": 0 }
        });
        assert!(!distributed_work_requires_host(Some(&queued), Some(&no_workers)));

        let running = serde_json::json!({
            "jobs": [{ "state": "running" }]
        });
        assert!(distributed_work_requires_host(Some(&running), Some(&no_workers)));

        let online_worker = serde_json::json!({
            "summary": { "online": 1 }
        });
        assert!(distributed_work_requires_host(Some(&queued), Some(&online_worker)));
    }

    #[test]
    fn desktop_state_keeps_the_host_service_leased_after_the_mcp_client_exits() {
        let fixture = Fixture::new();
        let registry = LeaseRegistry {
            directory: fixture.0.clone(),
        };
        let mcp = registry.acquire().unwrap();
        let desktop = AppState::default();
        *desktop.local_controller_lease.lock().unwrap() = Some(registry.acquire().unwrap());
        desktop.node_runtime.lock().unwrap().external_controller_url =
            Some("http://127.0.0.1:8787".into());
        drop(mcp);
        assert_eq!(
            registry.active_clients().unwrap(),
            1,
            "desktop lost its service lease"
        );
        drop(desktop);
        assert_eq!(registry.active_clients().unwrap(), 0);
    }

    #[test]
    fn configured_service_port_requires_a_local_uncredentialed_http_origin() {
        assert_eq!(service_port(None).unwrap(), 8787);
        for host in ["localhost", "127.0.0.1", "[::1]"] {
            assert_eq!(
                service_port(Some(&format!("http://{host}:18887"))).unwrap(),
                18887
            );
        }
        for value in [
            "https://localhost:18887",
            "http://example.com:18887",
            "http://localhost:80",
            "http://user:pass@localhost:18887",
            "http://localhost:18887/api",
            "http://localhost:18887/?x=y",
            "bad",
        ] {
            assert!(service_port(Some(value)).is_err(), "accepted {value}");
        }
    }

    fn compatible_version(identity: &serde_json::Value) -> serde_json::Value {
        serde_json::json!({ "features": REQUIRED_MCP_SERVICE_FEATURES, "runtime": identity })
    }

    #[test]
    fn mcp_requires_network_and_download_capabilities_from_the_same_service_instance() {
        let identity = serde_json::json!({ "protocolVersion": 2, "pid": 123, "instanceId": "new" });
        let mut version = compatible_version(&identity);
        validate_mcp_service_version(&identity, &version).unwrap();
        version["features"] = serde_json::json!(["area-jobs", "integrated-local-worker"]);
        let error = validate_mcp_service_version(&identity, &version).unwrap_err();
        assert!(error.contains("service-network-proxy-v1"));
        version = compatible_version(&identity);
        version["runtime"]["instanceId"] = "replaced".into();
        assert!(validate_mcp_service_version(&identity, &version).is_err());
        version["features"] = serde_json::Value::Null;
        assert!(validate_mcp_service_version(&identity, &version).is_err());
    }

    #[test]
    fn explicitly_selected_fallback_ports_keep_their_own_state_directory() {
        assert!(!requires_isolated_checkpoint(8787, 8787));
        assert!(requires_isolated_checkpoint(18787, 8787));
        assert!(requires_isolated_checkpoint(18787, 18787));
        assert!(requires_isolated_checkpoint(18802, 18802));
        assert!(requires_isolated_checkpoint(19000, 8787));
        let first = fallback_checkpoint(18787).unwrap();
        let second = fallback_checkpoint(18788).unwrap();
        assert_ne!(first, second);
        assert_ne!(first, controller_checkpoint().unwrap());
    }

    struct ControllerFixture {
        port: u16,
        stopped: std::sync::Arc<std::sync::atomic::AtomicBool>,
        thread: Option<std::thread::JoinHandle<()>>,
    }
    impl ControllerFixture {
        fn new(compatible: bool) -> Self {
            Self::new_with_delay(compatible, Duration::ZERO)
        }
        fn new_with_delay(compatible: bool, delay: Duration) -> Self {
            let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
            let port = server.server_addr().to_ip().unwrap().port();
            let stopped = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
            let flag = stopped.clone();
            let identity = serde_json::json!({ "protocolVersion": 2, "pid": 123, "instanceId": format!("fixture-{port}") });
            let version = if compatible { compatible_version(&identity) }
                else { serde_json::json!({ "version": "0.6.0", "runtime": identity, "features": ["area-jobs"] }) };
            let thread = std::thread::spawn(move || {
                while !flag.load(std::sync::atomic::Ordering::SeqCst) {
                    if let Some(request) = server.recv_timeout(Duration::from_millis(50)).unwrap() {
                        if !delay.is_zero() { std::thread::sleep(delay); }
                        let value = if request.url() == "/version" { version.clone() }
                            else { serde_json::json!({ "ok": true, "runtime": identity }) };
                        let _ = request.respond(tiny_http::Response::from_string(value.to_string())
                            .with_header(tiny_http::Header::from_bytes("Content-Type", "application/json").unwrap()));
                    }
                }
            });
            Self { port, stopped, thread: Some(thread) }
        }
    }
    impl Drop for ControllerFixture {
        fn drop(&mut self) {
            self.stopped.store(true, std::sync::atomic::Ordering::SeqCst);
            self.thread.take().unwrap().join().unwrap();
        }
    }

    fn available_fixture_port() -> u16 {
        std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap().local_addr().unwrap().port()
    }

    #[tokio::test]
    async fn mcp_reuses_compatible_service_and_leaves_older_controller_untouched() {
        let older = ControllerFixture::new(false);
        let compatible = ControllerFixture::new(true);
        let free = available_fixture_port();
        let selected = select_compatible_mcp_port(&[older.port, free, compatible.port]).await.unwrap();
        assert_eq!(selected, compatible.port, "an existing compatible controller must win over a free port");
        // The old controller is still serving after selection; no termination,
        // restart, or write endpoint is part of compatibility discovery.
        let old_identity = service_supervisor::controller_identity(&format!("http://127.0.0.1:{}", older.port), None).await.unwrap();
        assert_eq!(old_identity["instanceId"], format!("fixture-{}", older.port));
    }

    #[tokio::test]
    async fn mcp_accepts_a_busy_existing_controller_within_the_health_budget() {
        // Large distributed-job checkpoints can block the Node event loop for
        // several seconds while /health and /version are being serialized.
        // The compatibility probe must not mistake that bounded pause for a
        // dead service and abandon the existing queue.
        let slow = ControllerFixture::new_with_delay(true, Duration::from_secs(2));
        assert_eq!(select_compatible_mcp_port(&[slow.port]).await.unwrap(), slow.port);
    }

    #[tokio::test]
    async fn mcp_chooses_free_port_without_reusing_old_or_unrelated_listener() {
        let older = ControllerFixture::new(false);
        let unrelated = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let free = available_fixture_port();
        let unrelated_port = unrelated.local_addr().unwrap().port();
        let selected = select_compatible_mcp_port(&[older.port, unrelated_port, free]).await.unwrap();
        assert_eq!(selected, free);
        assert!(select_compatible_mcp_port(&[older.port]).await.is_err());
        assert!(unrelated.local_addr().is_ok());
    }

    #[tokio::test]
    async fn agent_recovery_keeps_its_previous_port_instead_of_joining_another_queue() {
        let compatible = ControllerFixture::new(true);
        let previous = available_fixture_port();
        assert_eq!(select_agent_service_port(Some(previous), compatible.port, false).await.unwrap(), previous);
        let unrelated = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let occupied = unrelated.local_addr().unwrap().port();
        assert!(select_agent_service_port(Some(occupied), compatible.port, false).await.is_err());
        assert_eq!(select_agent_service_port(Some(compatible.port), previous, false).await.unwrap(), compatible.port);
    }

    #[tokio::test]
    async fn pinned_native_agent_preflight_only_uses_its_requested_endpoint() {
        let free = available_fixture_port();
        assert_eq!(select_agent_service_port(None, free, true).await.unwrap(), free);
        let compatible = ControllerFixture::new(true);
        assert_eq!(select_agent_service_port(None, compatible.port, true).await.unwrap(), compatible.port);
        let unrelated = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let occupied = unrelated.local_addr().unwrap().port();
        assert!(select_agent_service_port(None, occupied, true).await.is_err(),
            "An explicitly pinned endpoint must not fall back to a different service or queue");
        assert!(unrelated.local_addr().is_ok());
    }

    #[test]
    fn agent_mcp_clients_pin_the_verified_endpoint_without_fallback() {
        assert_eq!(mcp_port_candidates(18790, true), vec![18790]);
        let automatic = mcp_port_candidates(18790, false);
        assert_eq!(automatic[0], 18790);
        assert_eq!(automatic.iter().filter(|port| **port == 18790).count(), 1);
        assert!(automatic.contains(&18787));
    }

    #[tokio::test]
    async fn agent_cleanup_releases_its_lease_without_stopping_a_shared_controller() {
        let fixture = Fixture::new();
        let registry = LeaseRegistry { directory: fixture.0.clone() };
        let external = ControllerFixture::new(true);
        let state = AppState::default();
        *state.local_controller_lease.lock().unwrap() = Some(registry.acquire().unwrap());
        {
            let mut runtime = state.node_runtime.lock().unwrap();
            runtime.external_controller_url = Some(format!("http://127.0.0.1:{}", external.port));
            runtime.external_controller_pid = Some(std::process::id());
            runtime.external_controller_instance_id = Some("shared".into());
        }
        assert_eq!(registry.active_clients().unwrap(), 1);
        release_agent_service(&state).await.unwrap();
        assert_eq!(registry.active_clients().unwrap(), 0);
        let runtime = state.node_runtime.lock().unwrap();
        assert!(runtime.external_controller_url.is_none());
        assert!(runtime.external_controller_pid.is_none());
        drop(runtime);
        assert!(mcp_controller_identity(&format!("http://127.0.0.1:{}", external.port)).await.is_ok());
        release_agent_service(&state).await.unwrap();
    }

    #[cfg(windows)]
    #[tokio::test]
    #[ignore = "requires a prepared bundled Node.js runtime; run explicitly after preparing sidecars"]
    async fn mcp_detects_windows_node_listener_even_when_another_bind_succeeds() {
        let fixture = Fixture::new();
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf();
        let node = BundleLayout::development(root).node_binary;
        assert!(node.is_file(), "prepare the bundled Node runtime before running this test");
        fixture.write("listener.cjs", r#"
const fs = require('node:fs');
const http = require('node:http');
const identity = {protocolVersion: 2, pid: process.pid, instanceId: 'node-reuse-test'};
const server = http.createServer((request, response) => {
  const value = request.url === '/version'
    ? {version: '0.6.0', runtime: identity, features: ['area-jobs']}
    : {ok: true, runtime: identity};
  response.writeHead(200, {'Content-Type': 'application/json'});
  response.end(JSON.stringify(value));
});
// Match the controller's wildcard listener, which permits a loopback rebind
// on Windows even though connections already reach this server.
server.listen(0, '0.0.0.0', () => fs.writeFileSync(process.argv[2], String(server.address().port)));
"#);
        let port_file = fixture.0.join("port.txt");
        let mut command = Command::new(node);
        command.arg(fixture.0.join("listener.cjs")).arg(&port_file)
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        configure_background_process(&mut command);
        struct OwnedNode(Child);
        impl Drop for OwnedNode {
            fn drop(&mut self) { let _ = self.0.kill(); let _ = self.0.wait(); }
        }
        let mut child = OwnedNode(command.spawn().unwrap());
        let started = Instant::now();
        while !port_file.is_file() {
            assert!(child.0.try_wait().unwrap().is_none(), "Node fixture exited before listening");
            assert!(started.elapsed() < Duration::from_secs(5), "Node fixture did not start");
            std::thread::sleep(Duration::from_millis(20));
        }
        let port: u16 = fs::read_to_string(&port_file).unwrap().parse().unwrap();
        let url = format!("http://127.0.0.1:{port}");
        assert!(service_supervisor::controller_identity(&url, None).await.is_ok());
        let rebinding_allowed = std::net::TcpListener::bind(("127.0.0.1", port)).is_ok();
        eprintln!("Windows Node port {port} permits a second bind: {rebinding_allowed}");
        assert!(rebinding_allowed, "fixture must reproduce the wildcard/loopback rebind regression");
        let free = available_fixture_port();
        assert_eq!(select_compatible_mcp_port(&[port, free]).await.unwrap(), free);
        assert!(select_compatible_mcp_port(&[port]).await.is_err());
        let compatible = ControllerFixture::new(true);
        assert_eq!(select_compatible_mcp_port(&[port, free, compatible.port]).await.unwrap(), compatible.port);
        let preserved = service_supervisor::controller_identity(&url, None).await.unwrap();
        assert_eq!(preserved["instanceId"], "node-reuse-test");
        assert!(child.0.try_wait().unwrap().is_none());
    }

    #[test]
    fn node_probe_process_fixture() {
        match std::env::var("PANOON_NODE_PROBE_TEST").as_deref() {
            Ok("hang") => std::thread::sleep(Duration::from_secs(30)),
            Ok("fail") => std::process::exit(7),
            _ => {}
        }
    }

    fn probe_fixture_command(mode: &str) -> Command {
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args(["--exact", "mcp_launcher::tests::node_probe_process_fixture"])
            .env("PANOON_NODE_PROBE_TEST", mode);
        configure_background_process(&mut command);
        command
    }

    #[tokio::test]
    async fn hung_node_version_probe_is_killed_and_reaped_before_deadline() {
        let mut command = probe_fixture_command("hang");
        command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = tokio::process::Command::from(command).kill_on_drop(true).spawn().unwrap();
        let started = Instant::now();
        let error = collect_node_probe(&mut child, Duration::from_millis(80)).await.unwrap_err();
        assert!(error.contains("timed out"));
        assert!(started.elapsed() < Duration::from_secs(2));
        assert!(
            child.try_wait().unwrap().is_some(),
            "probe process was not reaped"
        );
    }

    #[test]
    fn failed_node_runtime_returns_a_status_error() {
        let error = probe_node_command(probe_fixture_command("fail"), Duration::from_secs(2))
            .unwrap_err();
        assert!(error.contains("version check failed"), "{error}");
    }

    #[tokio::test]
    async fn node_version_line_returns_without_waiting_for_inherited_pipe_eof() {
        use tokio::io::AsyncWriteExt;
        let (mut inherited_writer, reader) = tokio::io::duplex(1024);
        inherited_writer.write_all(b"v25.2.1\r\n").await.unwrap();
        let version = tokio::time::timeout(Duration::from_millis(80), read_node_version(reader))
            .await.expect("version detection waited for an inherited stdout handle").unwrap();
        assert_eq!(version, "v25.2.1");
        // Keep the write side open until after the reader returns.
        drop(inherited_writer);
    }

    #[tokio::test]
    async fn node_version_without_newline_is_accepted_at_eof() {
        use tokio::io::AsyncWriteExt;
        let (mut writer, reader) = tokio::io::duplex(1024);
        writer.write_all(b"v25.2.1").await.unwrap();
        drop(writer);
        assert_eq!(read_node_version(reader).await.unwrap(), "v25.2.1");
    }

    #[tokio::test]
    async fn node_version_output_is_bounded_even_without_newline_or_eof() {
        use tokio::io::AsyncWriteExt;
        let (mut writer, reader) = tokio::io::duplex(1024);
        writer.write_all(&[b'x'; 1024]).await.unwrap();
        let error = tokio::time::timeout(Duration::from_millis(80), read_node_version(reader))
            .await.expect("oversized output was not rejected before EOF").unwrap_err();
        assert!(error.contains("exceeds 256 bytes"), "{error}");
        drop(writer);
    }

    #[tokio::test]
    async fn node_version_rejects_invalid_utf8() {
        use tokio::io::AsyncWriteExt;
        let (mut writer, reader) = tokio::io::duplex(1024);
        writer.write_all(b"v25.\xff\n").await.unwrap();
        let error = read_node_version(reader).await.unwrap_err();
        assert!(error.contains("invalid version output"), "{error}");
    }

    #[tokio::test]
    async fn cleanup_preserves_an_external_controller() {
        let state = AppState::default();
        {
            let mut runtime = state.node_runtime.lock().unwrap();
            runtime.external_controller_url = Some("http://127.0.0.1:8787".into());
            runtime.external_controller_pid = Some(42);
            runtime.external_controller_instance_id = Some("existing-controller".into());
        }
        stop_owned_controller(&state).await.unwrap();
        let runtime = state.node_runtime.lock().unwrap();
        assert_eq!(runtime.external_controller_pid, Some(42));
        assert_eq!(
            runtime.external_controller_instance_id.as_deref(),
            Some("existing-controller")
        );
    }
}
