//! Headless web GUI launcher: serves the embedded frontend bundle and exposes
//! the desktop command surface over HTTP so the same React UI runs in a browser.
//!
//! Entry: `panoon` (default in desktop-less builds) — the traditional curses
//! TUI stays available via `panoon tui`.
//!
//! Routes:
//! - `GET /` → the SPA (redirects first-time visitors to `/?window=start`)
//! - `GET /<asset>` → embedded frontend bundle (or `--dist-dir` override)
//! - `GET /api/file?path=...` → local file bytes (previews, panorama viewer)
//! - `POST /api/invoke {cmd, args}` → desktop command bridge

use std::collections::HashSet;
use std::fs::{File, OpenOptions};
use std::io::{Read as _, Write as _};
use std::net::UdpSocket;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex, OnceLock,
};

use include_dir::{include_dir, Dir};
use serde_json::{json, Value};
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};

use crate::metadata;
use crate::app_state::{AppState, MetadataState};
use crate::commands::files::{encode_base64, ProjectDirectoryEntry};

static EMBEDDED_DIST: Dir<'static> = include_dir!("$CARGO_MANIFEST_DIR/../dist");

const DEFAULT_WEB_PORT: u16 = 8790;
const MAX_INVOKE_BODY_BYTES: u64 = 64 * 1024 * 1024;
static DIAGNOSTICS_TOKEN: OnceLock<String> = OnceLock::new();

fn diagnostics_token() -> &'static str {
    DIAGNOSTICS_TOKEN.get_or_init(|| {
        let value = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
        crate::observability::redaction::register_secret(&value);
        value
    })
}

fn diagnostics_authenticated(request: &Request) -> bool {
    let cookie = format!("panoon_diagnostics={}", diagnostics_token());
    request.headers().iter().any(|header| header.field.equiv("Cookie")
        && header.value.as_str().split(';').any(|value| value.trim() == cookie))
}

fn same_origin(request: &Request) -> bool {
    let origin = request.headers().iter().find(|header| header.field.equiv("Origin"));
    let Some(origin) = origin else { return true; };
    let Some(host) = request.headers().iter().find(|header| header.field.equiv("Host")) else { return false; };
    reqwest::Url::parse(origin.value.as_str()).ok().is_some_and(|origin| origin.scheme() == "http"
        && origin.origin().ascii_serialization() == format!("http://{}", host.value.as_str()))
}

fn diagnostics_session(request: Request) -> Result<(), String> {
    if !same_origin(&request) { return respond_json_error(request, 403, "diagnostics_origin_forbidden"); }
    let expected = format!("Bearer {}", diagnostics_token());
    if !request.headers().iter().any(|header| header.field.equiv("Authorization") && header.value.as_str() == expected) {
        return respond_json_error(request, 401, "diagnostics_authentication_required");
    }
    let response = Response::empty(StatusCode(204)).with_header(Header::from_bytes("Set-Cookie", format!("panoon_diagnostics={}; HttpOnly; SameSite=Strict; Path=/api/", diagnostics_token())).map_err(|_| "诊断会话 Header 无效")?)
        .with_header(Header::from_bytes("Cache-Control", "no-store").map_err(|_| "诊断响应 Header 无效")?);
    request.respond(response).map_err(|error| error.to_string())
}

fn download_diagnostics(request: Request, report_id: &str) -> Result<(), String> {
    if !same_origin(&request) || !diagnostics_authenticated(&request) { return respond_json_error(request, 401, "diagnostics_authentication_required"); }
    let logger = crate::observability::global().map_err(|error| error.to_string())?;
    let path = crate::observability::export::report_path(&logger.root, report_id).map_err(|error| error.to_string())?;
    let response = Response::from_file(File::open(path).map_err(|error| error.to_string())?)
        .with_header(Header::from_bytes("Content-Type", "application/json").map_err(|_| "诊断响应 Header 无效")?)
        .with_header(Header::from_bytes("Cache-Control", "no-store").map_err(|_| "诊断响应 Header 无效")?)
        .with_header(Header::from_bytes("Content-Disposition", format!("attachment; filename=\"panoon-diagnostics-{report_id}.json\"")).map_err(|_| "诊断响应 Header 无效")?);
    request.respond(response).map_err(|error| error.to_string())
}

// Mirrors the desktop-gated constants in lib.rs — keep the workspace layout
// identical between the desktop app and the headless web GUI.
const DEFAULT_WORKSPACE_NAME: &str = "workspace";
const WORKSPACE_FOLDERS: [&str; 5] = ["images", "processed", "thumbnails", "metadata", "exports"];
const DEFAULT_WORKSPACE_FOLDER_NAME: &str = "PanoOn";

/// Shared state for the headless web server. It bundles the metadata task state
/// used by the metadata routes with the same `AppState` the desktop app uses so
/// the download-job and node-runtime commands behave identically over HTTP.
struct WebState {
    metadata: MetadataState,
    app: AppState,
}

impl WebState {
    fn new() -> Self {
        Self {
            metadata: MetadataState::default(),
            app: AppState::default(),
        }
    }
}

#[cfg(test)]
#[test]
fn download_inspection_exposes_kernel_output_eligibility_to_the_browser() {
    let state = Arc::new(WebState::new());
    let runtime = Arc::new(tokio::runtime::Runtime::new().unwrap());
    let output = std::env::temp_dir().join(format!("panoon-web-inspect-{}", uuid::Uuid::new_v4()));
    std::fs::create_dir(&output).unwrap();
    // GSV IDs need the GSV plugin, which the browser page does not run.
    let mut config = crate::core::JobConfig {
        provider: "mapillary".to_string(),
        inline_panoids: "1234567890123456".to_string(),
        output_dir: output.to_string_lossy().into_owned(),
        ..Default::default()
    };
    config.mapillary.access_token = "MLY|1|test".to_string();
    let args = json!({ "config": config });
    let fresh = dispatch("inspect_download_config", &args, &state, &runtime);
    let manifest = output.join("download_manifest.csv");
    std::fs::write(&manifest, b"legacy download state").unwrap();
    let legacy = dispatch("inspect_download_config", &args, &state, &runtime);
    std::fs::remove_file(manifest).unwrap();
    std::fs::remove_dir(output).unwrap();

    let fresh = fresh.unwrap();
    assert_eq!(fresh["parseResult"]["panoids"], json!(["1234567890123456"]));
    assert_eq!(fresh["preflight"]["canStart"], true);
    assert_eq!(fresh["standaloneOutputAbsolute"], true);
    assert_eq!(fresh["standaloneOutputAvailable"], true);
    assert_eq!(legacy.unwrap()["standaloneOutputAvailable"], false);
}

struct WebOptions {
    bind: String,
    port: u16,
    dist_dir: Option<PathBuf>,
}

fn usage() -> String {
    "用法: panoon [--port <端口>] [--bind <地址>] [--dist-dir <目录>]\n       panoon tui   # 启动传统终端界面\n\n默认以 Web GUI 方式启动并打印浏览器访问地址。".to_string()
}

fn parse_options(args: &[String]) -> Result<WebOptions, String> {
    let mut bind = "0.0.0.0".to_string();
    let mut port = DEFAULT_WEB_PORT;
    let mut dist_dir: Option<PathBuf> = None;
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--port" => {
                index += 1;
                port = args
                    .get(index)
                    .ok_or("--port 需要一个端口号")?
                    .parse()
                    .map_err(|_| "--port 需要 1-65535 的数字".to_string())?;
            }
            "--bind" => {
                index += 1;
                bind = args.get(index).ok_or("--bind 需要一个地址")?.clone();
            }
            "--dist-dir" => {
                index += 1;
                dist_dir = Some(PathBuf::from(args.get(index).ok_or("--dist-dir 需要一个目录")?));
            }
            "--help" | "-h" => return Err(usage()),
            other => return Err(format!("未知参数: {other}\n{}", usage())),
        }
        index += 1;
    }
    Ok(WebOptions { bind, port, dist_dir })
}

fn lan_ip_address() -> Option<String> {
    let socket = UdpSocket::bind("0.0.0.0:0").ok()?;
    socket.connect("8.8.8.8:80").ok()?;
    socket.local_addr().ok().map(|address| address.ip().to_string())
}

pub fn run() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|argument| argument == "--help" || argument == "-h") { println!("{}", usage()); return Ok(()); }
    let logger = crate::observability::initialize("web")?;
    if crate::runtime::process_lifecycle::maintenance_active() { anyhow::bail!("应用安装目录正在维护"); }
    let options = parse_options(&args).map_err(anyhow::Error::msg)?;
    let server = Server::http((options.bind.as_str(), options.port))
        .map_err(|error| anyhow::anyhow!("无法监听 {}:{} — {error}", options.bind, options.port))?;
    let state = Arc::new(WebState::new());
    let runtime = Arc::new(
        tokio::runtime::Runtime::new()
            .map_err(|error| anyhow::anyhow!("无法创建异步运行时: {error}"))?,
    );
    let dist_dir = options.dist_dir.clone();
    let dist_note = match &dist_dir {
        Some(path) => format!("磁盘目录 {}", path.display()),
        None => "内置前端资源".to_string(),
    };
    println!("PanoOn Web GUI 已启动（{dist_note}）");
    println!("Web 访问 Token：{}", diagnostics_token());
    println!("  本机访问:   http://127.0.0.1:{}", options.port);
    if let Some(ip) = lan_ip_address() {
        if ip != "127.0.0.1" {
            println!("  局域网访问: http://{ip}:{}", options.port);
        }
    }
    println!("  浏览器打开上述地址即可使用：启动页 → 下载项目，其余功能与桌面端一致。");
    println!("  传统终端界面可用 `panoon tui` 启动。");
    let stopping = Arc::new(AtomicBool::new(false));
    let signal_stopping = Arc::clone(&stopping);
    runtime.spawn(async move {
        #[cfg(unix)]
        {
            let mut terminated = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("注册 SIGTERM 失败");
            tokio::select! { signal = tokio::signal::ctrl_c() => signal.expect("读取退出信号失败"), _ = terminated.recv() => {} }
        }
        #[cfg(not(unix))]
        tokio::signal::ctrl_c().await.expect("读取退出信号失败");
        signal_stopping.store(true, Ordering::SeqCst);
    });
    while !stopping.load(Ordering::SeqCst) {
        let Some(request) = server.recv_timeout(std::time::Duration::from_millis(200))? else { continue; };
        let state = Arc::clone(&state);
        let runtime = Arc::clone(&runtime);
        let dist_dir = dist_dir.clone();
        std::thread::spawn(move || {
            if let Err(error) = handle_request(request, &state, &runtime, dist_dir.as_deref()) {
                eprintln!("web: 请求处理失败: {}", crate::observability::redaction::text(&error));
            }
        });
    }
    runtime.block_on(crate::runtime::service_supervisor::stop_owned_runtime(&state.app, &state.metadata, true))
        .map_err(anyhow::Error::msg)?;
    logger.close()?;
    Ok(())
}

fn handle_request(
    request: Request,
    state: &Arc<WebState>,
    runtime: &Arc<tokio::runtime::Runtime>,
    dist_dir: Option<&Path>,
) -> Result<(), String> {
    let method = request.method().clone();
    let url = request.url().to_string();
    let (path, query) = split_url(&url);
    if method == Method::Post && path == "/api/diagnostics/session" { return diagnostics_session(request); }
    if method == Method::Get && path.starts_with("/api/diagnostics/reports/") {
        return download_diagnostics(request, path.trim_start_matches("/api/diagnostics/reports/"));
    }
    if path.starts_with("/api/") && (!same_origin(&request) || !diagnostics_authenticated(&request)) {
        return respond_json_error(request, 401, "diagnostics_authentication_required");
    }
    if method == Method::Get && path == "/api/diagnostics/status" {
        let value = crate::observability::global().and_then(|logger| logger.status()).map_err(|error| error.to_string())?;
        return respond_json_value(request, 200, &value);
    }
    if path.ends_with(".map") { return respond_json_error(request, 404, "not_found"); }
    match method {
        Method::Get if path == "/" || path == "/index.html" => serve_index(request, dist_dir),
        Method::Get if path == "/api/file" => serve_local_file(request, query),
        Method::Post if path == "/api/invoke" => handle_invoke(request, state, runtime),
        Method::Get => match load_static(&path, dist_dir) {
            Some((bytes, file_name)) => respond_data(
                request,
                bytes,
                &content_type_for(&file_name),
                "no-store",
            ),
            None => serve_index(request, dist_dir),
        },
        _ => respond_json_error(request, 405, "method not allowed"),
    }
}

fn split_url(url: &str) -> (String, &str) {
    match url.split_once('?') {
        Some((path, query)) => (path.to_string(), query),
        None => (url.to_string(), ""),
    }
}

fn query_value<'a>(query: &'a str, key: &str) -> Option<&'a str> {
    for pair in query.split('&') {
        if let Some((name, value)) = pair.split_once('=') {
            if name == key {
                return Some(value);
            }
        }
    }
    None
}

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut output = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' if index + 2 < bytes.len() => {
                let high = (bytes[index + 1] as char).to_digit(16);
                let low = (bytes[index + 2] as char).to_digit(16);
                match (high, low) {
                    (Some(high), Some(low)) => {
                        output.push((high * 16 + low) as u8);
                        index += 3;
                    }
                    _ => {
                        output.push(b'%');
                        index += 1;
                    }
                }
            }
            b'+' => {
                output.push(b' ');
                index += 1;
            }
            byte => {
                output.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8_lossy(&output).into_owned()
}

fn has_cookie(request: &Request, needle: &str) -> bool {
    request
        .headers()
        .iter()
        .any(|header| header.field.equiv("Cookie") && header.value.as_str().contains(needle))
}

fn read_index_html(dist_dir: Option<&Path>) -> Result<String, String> {
    if let Some(dir) = dist_dir {
        return std::fs::read_to_string(dir.join("index.html"))
            .map_err(|error| format!("读取 {}/index.html 失败: {error}", dir.display()));
    }
    let file = EMBEDDED_DIST
        .get_file("index.html")
        .ok_or("内置前端资源缺少 index.html（构建时未执行 npm run build）")?;
    String::from_utf8(file.contents().to_vec()).map_err(|error| error.to_string())
}

fn serve_index(request: Request, dist_dir: Option<&Path>) -> Result<(), String> {
    let wants_start = request.url().contains("window=start");
    let entered = has_cookie(&request, "panoon_web_entered=1");
    if !wants_start && !entered {
        let response = Response::empty(StatusCode(302)).with_header(
            Header::from_bytes(&b"Location"[..], &b"/?window=start"[..])
                .map_err(|_| "invalid header".to_string())?,
        );
        return request.respond(response).map_err(|error| error.to_string());
    }
    let mut html = read_index_html(dist_dir)?;
    if !html.contains("__PANOON_WEB__") {
        let script = "<script>window.__PANOON_WEB__ = true;</script>";
        html = match html.find("</head>") {
            Some(position) => format!("{}{}{}", &html[..position], script, &html[position..]),
            None => format!("{script}{html}"),
        };
    }
    respond_data(request, html.into_bytes(), "text/html; charset=utf-8", "no-store")
}

fn load_static(path: &str, dist_dir: Option<&Path>) -> Option<(Vec<u8>, String)> {
    let relative = path.trim_start_matches('/');
    if relative.is_empty() || relative.contains("..") {
        return None;
    }
    if let Some(dir) = dist_dir {
        return std::fs::read(dir.join(relative))
            .ok()
            .map(|bytes| (bytes, relative.to_string()));
    }
    EMBEDDED_DIST
        .get_file(relative)
        .map(|file| (file.contents().to_vec(), relative.to_string()))
}

fn serve_local_file(request: Request, query: &str) -> Result<(), String> {
    let Some(raw_path) = query_value(query, "path") else {
        return respond_json_error(request, 400, "缺少 path 参数");
    };
    let path = PathBuf::from(percent_decode(raw_path));
    match File::open(&path) {
        Ok(file) => {
            let content_type = content_type_for(&path.to_string_lossy());
            let response = Response::from_file(file)
                .with_header(
                    Header::from_bytes(&b"Content-Type"[..], content_type.as_bytes())
                        .map_err(|_| "invalid header".to_string())?,
                )
                .with_header(
                    Header::from_bytes(&b"Cache-Control"[..], &b"no-store"[..])
                        .map_err(|_| "invalid header".to_string())?,
                );
            request.respond(response).map_err(|error| error.to_string())
        }
        Err(error) => respond_json_error(
            request,
            404,
            &format!("无法读取文件 {}: {error}", path.display()),
        ),
    }
}

fn handle_invoke(
    mut request: Request,
    state: &Arc<WebState>,
    runtime: &Arc<tokio::runtime::Runtime>,
) -> Result<(), String> {
    let mut body = Vec::new();
    request
        .as_reader()
        .take(MAX_INVOKE_BODY_BYTES)
        .read_to_end(&mut body)
        .map_err(|error| error.to_string())?;
    let payload: Value =
        serde_json::from_slice(&body).map_err(|error| format!("请求体不是合法 JSON: {error}"))?;
    let cmd = payload.get("cmd").and_then(Value::as_str).unwrap_or("").to_string();
    if cmd.is_empty() {
        return respond_json_error(request, 400, "缺少 cmd");
    }
    let args = payload.get("args").cloned().unwrap_or(Value::Null);
    let context = args.get("diagnosticsContext").cloned().unwrap_or_else(|| json!({}));
    let _guard = crate::observability::context::enter(context).map_err(|error| error.to_string())?;
    match dispatch(&cmd, &args, state, runtime) {
        Ok(value) => respond_json_value(request, 200, &json!({ "value": value })),
        Err(error) => respond_json_error(request, 400, &error),
    }
}

fn dispatch(
    cmd: &str,
    args: &Value,
    state: &Arc<WebState>,
    runtime: &Arc<tokio::runtime::Runtime>,
) -> Result<Value, String> {
    match cmd {
        // --- metadata workspace (existing routes) ---
        "metadata_request" => {
            let request = args.get("request").cloned().unwrap_or(Value::Null);
            let wait_for_idle = args.get("waitForIdle").and_then(Value::as_bool).unwrap_or(false);
            runtime.block_on(metadata_request_route(request, wait_for_idle, &state.metadata))
        }
        "metadata_progress" => Ok(state.metadata.progress.lock().unwrap().clone()),
        "cancel_metadata" => {
            state.metadata.cancel.store(true, Ordering::SeqCst);
            Ok(Value::Null)
        }

        // --- file / workspace helpers (existing routes) ---
        "read_text_file" => Ok(json!(read_text_file(string_arg(args, "path")?)?)),
        "write_text_file" => {
            write_text_file(string_arg(args, "path")?, string_arg(args, "contents")?)?;
            Ok(Value::Null)
        }
        "list_project_directory_page" => {
            let page = args.get("page").filter(|value| !value.is_null()).map(|value| value.as_u64().ok_or("目录页码无效")).transpose()?.unwrap_or(0);
            let page_size = args.get("pageSize").filter(|value| !value.is_null()).map(|value| value.as_u64().ok_or("目录每页数量无效")).transpose()?.unwrap_or(200);
            let result = crate::commands::files::read_project_directory_page(string_arg(args, "path")?,
                usize::try_from(page).map_err(|_| "目录页码超出范围")?, usize::try_from(page_size).map_err(|_| "目录每页数量超出范围")?)?;
            serde_json::to_value(result).map_err(|error| error.to_string())
        }
        "list_project_directory" => Ok(serde_json::to_value(list_project_directory(string_arg(
            args, "path",
        )?)?)
        .map_err(|error| error.to_string())?),
        "default_workspace_root" => Ok(json!(default_workspace_root()?)),
        "ensure_workspace" => Ok(json!(ensure_workspace(
            string_arg(args, "root")?,
            string_arg(args, "name")?
        )?)),
        "read_preview_image" => Ok(json!(read_preview_image(string_arg(args, "path")?)?)),
        "get_image_projection" => Ok(json!(get_image_projection(string_arg(args, "path")?)?)),
        "get_app_version" => Ok(serde_json::to_value(crate::commands::app::app_version_info())
            .map_err(|error| error.to_string())?),

        // --- service / worker lifecycle ---
        "check_service_status" => {
            let server_url = string_arg(args, "serverUrl")?.to_string();
            runtime.block_on(check_service_status_route(server_url))
        }
        "get_node_runtime_status" => {
            let controller_port = u16_arg(args, "controllerPort")?;
            runtime.block_on(node_runtime_status_route(state, controller_port))
        }
        "kernel_request" => {
            let controller_port = u16_arg(args, "controllerPort")?;
            let method = string_arg(args, "method")?.to_string();
            let path = string_arg(args, "path")?.to_string();
            let body = args.get("body").filter(|value| !value.is_null()).cloned();
            runtime.block_on(crate::commands::kernel::kernel_request_inner(&state.app, controller_port, &method, &path, body))
        }
        "set_local_controller_sharing" => {
            let port = u16_arg(args, "controllerPort")?;
            let enabled = args.get("enabled").and_then(Value::as_bool).ok_or("enabled must be a boolean")?;
            let controller_name = optional_string_arg(args, "controllerName");
            Ok(json!(runtime.block_on(crate::commands::service::set_local_controller_sharing_inner(&state.app, port, enabled, controller_name))?))
        }
        "get_local_controller_pairing" => {
            let controller_port = u16_arg(args, "controllerPort")?;
            let pairing = runtime.block_on(crate::commands::service::get_local_controller_pairing(controller_port))?;
            serde_json::to_value(pairing).map_err(|error| error.to_string())
        }
        "start_controller_node" => {
            let pairing_code = string_arg(args, "pairingCode")?.to_string();
            let controller_port = u16_arg(args, "controllerPort")?;
            let proxy_port = optional_u16_arg(args, "proxyPort");
            let controller_name = optional_string_arg(args, "controllerName");
            runtime.block_on(start_controller_node_route(
                state,
                pairing_code,
                controller_port,
                proxy_port,
                controller_name,
            ))
        }
        "ensure_local_service" => {
            let controller_port = optional_u16_arg(args, "controllerPort").unwrap_or(8787);
            let proxy_port = optional_u16_arg(args, "proxyPort");
            let pairing_code = optional_string_arg(args, "pairingCode");
            let controller_name = optional_string_arg(args, "controllerName");
            runtime.block_on(ensure_local_service_route(
                state,
                controller_port,
                proxy_port,
                pairing_code,
                controller_name,
            ))
        }
        "stop_local_service" => runtime.block_on(stop_local_service_route(state, false)),
        "begin_runtime_maintenance" => runtime.block_on(stop_local_service_route(state, true)),
        "runtime_maintenance_status" => Ok(json!(crate::runtime::process_lifecycle::maintenance_active())),
        "end_runtime_maintenance" => { crate::runtime::process_lifecycle::leave_maintenance()?; Ok(Value::Null) }
        "start_worker_node" => {
            let request = args.get("request").cloned().unwrap_or(Value::Null);
            runtime.block_on(start_worker_node_route(state, request))
        }
        "pair_lan_controller" => {
            let pairing_code = string_arg(args, "pairingCode")?;
            let server_url = optional_string_arg(args, "serverUrl");
            let controller_id = optional_string_arg(args, "expectedControllerId");
            Ok(json!(runtime.block_on(crate::commands::worker::pair_lan_controller_inner(&state.app, pairing_code, server_url.as_deref(), controller_id.as_deref(), optional_u16_arg(args, "controllerPort").unwrap_or(8787)))?))
        }
        "stop_controller_node" => {
            let controller_port = u16_arg(args, "controllerPort")?;
            runtime.block_on(stop_controller_node_route(state, controller_port))
        }
        "stop_worker_node" => {
            let controller_port = u16_arg(args, "controllerPort")?;
            let server_url = optional_string_arg(args, "serverUrl");
            runtime.block_on(stop_worker_node_route(state, controller_port, server_url))
        }
        "validate_worker_storage_path" => {
            let path = string_arg(args, "path")?.to_string();
            let mode = string_arg(args, "mode")?.to_string();
            Ok(serde_json::to_value(validate_worker_storage_path_route(path, mode))
                .map_err(|error| error.to_string())?)
        }

        // --- distributed downloads ---
        "get_distributed_workers" => {
            let server_url = string_arg(args, "serverUrl")?.to_string();
            runtime.block_on(crate::commands::worker::get_distributed_workers(server_url, optional_string_arg(args, "pairingCode")))
        }
        "get_distributed_job" => {
            let server_url = string_arg(args, "serverUrl")?.to_string();
            let job_id = string_arg(args, "jobId")?.to_string();
            runtime.block_on(get_distributed_job_route(server_url, job_id))
        }
        "get_distributed_jobs" => {
            let server_url = string_arg(args, "serverUrl")?.to_string();
            let limit = args
                .get("limit")
                .and_then(Value::as_u64)
                .map(|value| value as u32);
            runtime.block_on(crate::commands::worker::get_distributed_jobs(server_url, limit, optional_string_arg(args, "pairingCode")))
        }
        "set_distributed_worker_paused" => {
            let server_url = string_arg(args, "serverUrl")?.to_string();
            let node_id = string_arg(args, "nodeId")?.to_string();
            let paused = args.get("paused").and_then(Value::as_bool).unwrap_or(false);
            let pairing_code = optional_string_arg(args, "pairingCode");
            runtime.block_on(crate::commands::worker::set_distributed_worker_paused_inner(
                &state.app, server_url,
                node_id,
                paused,
                pairing_code,
            ))
        }
        "create_session_distributed_download" => {
            let config: crate::core::JobConfig =
                serde_json::from_value(args.get("config").cloned().unwrap_or(Value::Null))
                    .map_err(|error| format!("下载配置无效: {error}"))?;
            let server_url = string_arg(args, "serverUrl")?.to_string();
            let name = optional_string_arg(args, "name");
            let pairing_code = optional_string_arg(args, "pairingCode");
            runtime.block_on(create_session_distributed_download_route(
                config,
                server_url,
                name,
                pairing_code,
                args.get("nodeCount").and_then(Value::as_u64).map(|value| value as u32),
            ))
        }
        "resolve_network_proxy" => {
            let config: crate::network::NetworkConfig = serde_json::from_value(args["config"].clone()).map_err(|error| error.to_string())?;
            Ok(json!({ "proxyUrl": crate::network::resolve_proxy(&config).map_err(|error| format!("{error:#}"))?, "mode": config.mode }))
        }
        "check_network_connections" => {
            let config: crate::network::NetworkConfig = serde_json::from_value(args["config"].clone()).map_err(|error| error.to_string())?;
            runtime.block_on(crate::network::check_connections(&config)).map_err(|error| format!("{error:#}"))
        }
        "cancel_session_distributed_download" => {
            let server_url = string_arg(args, "serverUrl")?.to_string();
            let job_id = string_arg(args, "jobId")?.to_string();
            let pairing_code = optional_string_arg(args, "pairingCode");
            runtime.block_on(cancel_session_distributed_download_route(
                server_url,
                job_id,
                pairing_code,
            ))
        }

        "set_distributed_job_paused" => {
            let server_url = string_arg(args, "serverUrl")?;
            let job_id = string_arg(args, "jobId")?;
            let paused = args.get("paused").and_then(Value::as_bool).ok_or("paused is required")?;
            let controller = reqwest::Url::parse(server_url).map_err(|error| error.to_string())?;
            let pairing_code = crate::runtime::service_supervisor::resolve_controller_pairing_code(controller.host_str().unwrap_or(""), optional_string_arg(args, "pairingCode").as_deref())?;
            runtime.block_on(crate::service::set_distributed_job_paused(server_url, job_id, paused, pairing_code.as_deref()))
        }

        // --- local download jobs ---
        "verify_download_index" => {
            let output = PathBuf::from(string_arg(args, "outputDir")?);
            if !output.is_absolute() || !crate::core::DownloadIndex::path(&output).is_file() {
                return Err("请指定包含下载索引的绝对输出目录".to_string());
            }
            let report = crate::core::DownloadIndex::open(&output).and_then(|index| index.verify_assets())
                .map_err(|error| error.to_string())?;
            serde_json::to_value(report).map_err(|error| error.to_string())
        }
        "start_download" => {
            let config: crate::core::JobConfig =
                serde_json::from_value(args.get("config").cloned().unwrap_or(Value::Null))
                    .map_err(|error| format!("下载配置无效: {error}"))?;
            start_download_route(config, state, runtime)
        }
        "resume_download" => {
            let config: crate::core::JobConfig =
                serde_json::from_value(args.get("config").cloned().unwrap_or(Value::Null))
                    .map_err(|error| format!("下载配置无效: {error}"))?;
            resume_download_route(config, optional_string_arg(args, "jobId"), state, runtime)
        }
        "retry_failed" => {
            let config: crate::core::JobConfig =
                serde_json::from_value(args.get("config").cloned().unwrap_or(Value::Null))
                    .map_err(|error| format!("下载配置无效: {error}"))?;
            let job_id = string_arg(args, "jobId")?.to_string();
            let retry_categories = args.get("retryCategories").and_then(Value::as_array).map(|items| {
                items
                    .iter()
                    .filter_map(|item| item.as_str().map(str::to_string))
                    .collect::<Vec<_>>()
            });
            retry_failed_route(config, job_id, retry_categories, state, runtime)
        }
        "get_job_snapshot" => {
            let job_id = string_arg(args, "jobId")?.to_string();
            get_job_snapshot_route(state, job_id)
        }
        "cancel_job" => {
            let job_id = string_arg(args, "jobId")?.to_string();
            cancel_job_route(state, job_id)
        }
        "set_download_paused" => {
            let job_id = string_arg(args, "jobId")?.to_string();
            let paused = args.get("paused").and_then(Value::as_bool).ok_or_else(|| "缺少参数: paused".to_string())?;
            let jobs = state.app.jobs.lock().unwrap();
            let job = jobs.get(&job_id).ok_or_else(|| "Job was not found.".to_string())?;
            let snapshot = job.pause.request_paused(paused, &job.snapshot)?;
            serde_json::to_value(snapshot).map_err(|error| error.to_string())
        }
        // The desktop command drives the native window progress bar and overlay;
        // the headless server has no window, so both are intentional no-ops.
        "sync_download_progress" | "dismiss_progress_overlay" => Ok(Value::Null),

        // --- download prep / verify ---
        "inspect_download_config" => {
            let config: crate::core::JobConfig =
                serde_json::from_value(args.get("config").cloned().unwrap_or(Value::Null))
                    .map_err(|error| format!("下载配置无效: {error}"))?;
            let parsed = if config.provider == "mapillary" {
                None
            } else {
                let port = u16_arg(args, "controllerPort")?;
                let client = crate::commands::kernel::client_for(&state.app, port)?;
                Some(runtime.block_on(crate::core::parse_plugin_ids(&client, &config))?)
            };
            crate::commands::download::inspect_download_config_inner(&config, parsed)
        }
        "preflight_download" => {
            let config: crate::core::JobConfig =
                serde_json::from_value(args.get("config").cloned().unwrap_or(Value::Null))
                    .map_err(|error| format!("下载配置无效: {error}"))?;
            Ok(serde_json::to_value(preflight_download_route(&config)?)
                .map_err(|error| error.to_string())?)
        }
        "parse_panoids" => {
            let config: crate::core::JobConfig =
                serde_json::from_value(args.get("config").cloned().unwrap_or(Value::Null))
                    .map_err(|error| format!("下载配置无效: {error}"))?;
            let parsed = crate::core::parse_panoids_from_config(&config)
                .map_err(|error| error.to_string())?;
            Ok(serde_json::to_value(parsed).map_err(|error| error.to_string())?)
        }
        "verify_output" => {
            let manifest_path = string_arg(args, "manifestPath")?.to_string();
            verify_output_route(manifest_path)
        }

        // --- area metadata jobs ---
        "plan_gsv_collection" => {
            let request: crate::commands::area::AreaMetadataRequest =
                serde_json::from_value(args.get("request").cloned().unwrap_or(Value::Null))
                    .map_err(|error| format!("区域采集规划请求无效: {error}"))?;
            let server_url = string_arg(args, "serverUrl")?.to_string();
            let pairing_code = args.get("pairingCode").and_then(Value::as_str).map(str::to_owned);
            runtime.block_on(crate::commands::area::plan_gsv_collection(request, server_url, pairing_code))
        }
        "start_area_metadata_job" => {
            let request: crate::commands::area::AreaMetadataRequest =
                serde_json::from_value(args.get("request").cloned().unwrap_or(Value::Null))
                    .map_err(|error| format!("区域元信息请求无效: {error}"))?;
            let server_url = string_arg(args, "serverUrl")?.to_string();
            runtime.block_on(start_area_metadata_job_route(request, server_url))
        }
        "get_area_metadata_job" => {
            let job_id = string_arg(args, "jobId")?.to_string();
            let server_url = string_arg(args, "serverUrl")?.to_string();
            runtime.block_on(get_area_metadata_job_route(job_id, server_url))
        }
        "list_area_metadata_jobs" => {
            let server_url = string_arg(args, "serverUrl")?.to_string();
            runtime.block_on(list_area_metadata_jobs_route(server_url))
        }
        "update_area_metadata_job" => {
            let job_id = string_arg(args, "jobId")?.to_string();
            let request: crate::commands::area::AreaMetadataRequest =
                serde_json::from_value(args.get("request").cloned().unwrap_or(Value::Null))
                    .map_err(|error| format!("区域元信息请求无效: {error}"))?;
            let server_url = string_arg(args, "serverUrl")?.to_string();
            runtime.block_on(update_area_metadata_job_route(job_id, request, server_url))
        }
        "move_area_metadata_job" => {
            let job_id = string_arg(args, "jobId")?.to_string();
            let to_index = args.get("toIndex").and_then(Value::as_u64).unwrap_or(0) as usize;
            let server_url = string_arg(args, "serverUrl")?.to_string();
            runtime.block_on(move_area_metadata_job_route(job_id, to_index, server_url))
        }
        "resume_area_metadata_job" => {
            let job_id = string_arg(args, "jobId")?.to_string();
            let server_url = string_arg(args, "serverUrl")?.to_string();
            runtime.block_on(resume_area_metadata_job_route(job_id, server_url))
        }
        "cancel_area_metadata_job" => {
            let job_id = string_arg(args, "jobId")?.to_string();
            let server_url = string_arg(args, "serverUrl")?.to_string();
            runtime.block_on(cancel_area_metadata_job_route(job_id, server_url))
        }
        "load_area_metadata_result" => {
            let job_id = string_arg(args, "jobId")?.to_string();
            let server_url = string_arg(args, "serverUrl")?.to_string();
            runtime.block_on(load_area_metadata_result_route(job_id, server_url))
        }
        "save_area_metadata_result" => {
            let job_id = string_arg(args, "jobId")?.to_string();
            let server_url = string_arg(args, "serverUrl")?.to_string();
            let output_dir = string_arg(args, "outputDir")?.to_string();
            runtime.block_on(save_area_metadata_result_route(job_id, server_url, output_dir))
        }

        // --- Mapillary token ---
        // The desktop stores the token in the OS credential manager (a
        // `desktop`-only dependency). A headless server has no credential
        // manager, so the token is read from the MAPILLARY_ACCESS_TOKEN
        // environment variable instead and cannot be persisted here.
        "get_mapillary_credential_status" => Ok(match std::env::var("MAPILLARY_ACCESS_TOKEN") {
            Ok(value) if !value.trim().is_empty() => json!("present"),
            _ => json!("absent"),
        }),
        "save_mapillary_token" => Err(
            "Web 模式运行在无桌面环境，无法访问系统凭据管理器；请通过环境变量 MAPILLARY_ACCESS_TOKEN 提供 Mapillary API key。"
                .to_string(),
        ),

        // --- dataset browsing / export ---
        "browse_dataset_manifest" => {
            let request = args.get("request").cloned().unwrap_or(Value::Null);
            browse_dataset_manifest_route(request)
        }
        "export_dataset_selection" => {
            let request = args.get("request").cloned().unwrap_or(Value::Null);
            export_dataset_selection_route(request)
        }
        "export_area_selection" => {
            let request = args.get("request").cloned().unwrap_or(Value::Null);
            export_area_selection_route(request)
        }
        "export_area_retry_candidates" => {
            let request = args.get("request").cloned().unwrap_or(Value::Null);
            export_area_retry_candidates_route(request)
        }

        // --- diagnostics ---
        "export_diagnostics_bundle" => {
            let request = args.get("request").cloned().unwrap_or(Value::Null);
            export_diagnostics_bundle_route(request, state)
        }
        "append_frontend_log_events" => crate::observability::global().and_then(|logger| logger.append_frontend(serde_json::from_value(args["events"].clone())?)).map_err(|error| error.to_string()),
        "get_logging_status" => crate::observability::global().and_then(|logger| {
            if args["settingsOnly"].as_bool().unwrap_or(false) { logger.settings_status() } else { logger.status() }
        }).map_err(|error| error.to_string()),
        "list_diagnostics_reports" => crate::observability::global().and_then(|logger| crate::observability::export::list_reports(&logger.root,
            args["offset"].as_u64().unwrap_or(0) as usize, args["limit"].as_u64().unwrap_or(25) as usize)).map_err(|error| error.to_string()),
        "get_diagnostics_report" => {
            let logger = crate::observability::global().map_err(|error| error.to_string())?;
            let id = args["reportId"].as_str().ok_or("缺少 reportId")?;
            crate::observability::export::report_path(&logger.root, id).map_err(|error| error.to_string())?;
            let details = crate::observability::export::report_details(&logger.root, id).map_err(|error| error.to_string())?;
            Ok(json!({"reportId": id, "details": details, "downloadUrl": format!("/api/diagnostics/reports/{id}")}))
        }
        "update_logging_settings" => crate::observability::global().and_then(|logger| logger.update_settings(serde_json::from_value(args["settings"].clone())?)).map_err(|error| error.to_string()),
        "clear_diagnostics_history" => crate::commands::diagnostics::clear_history(
            serde_json::from_value(args["reportIds"].clone()).map_err(|error| error.to_string())?,
            serde_json::from_value(args["runIds"].clone()).map_err(|error| error.to_string())?).map_err(|error| error.to_string()),

        // --- desktop window operations that have no server equivalent ---
        "open_path" | "open_external_url" | "open_diagnostics_folder" => Err(
            "Web 模式运行在服务器上，无法打开本机窗口；请在服务器上直接查看对应目录。".to_string(),
        ),
        "show_main_window" | "reveal_start_window" | "reset_start_window"
        | "configure_start_window" => Ok(Value::Null),
        _ => Err(format!("Command not available in web mode: {cmd}")),
    }
}

fn string_arg<'a>(args: &'a Value, name: &str) -> Result<&'a str, String> {
    args.get(name)
        .and_then(Value::as_str)
        .ok_or_else(|| format!("缺少参数: {name}"))
}

fn u16_arg(args: &Value, name: &str) -> Result<u16, String> {
    args.get(name)
        .and_then(Value::as_u64)
        .and_then(|value| u16::try_from(value).ok())
        .ok_or_else(|| format!("缺少参数: {name}"))
}

fn optional_u16_arg(args: &Value, name: &str) -> Option<u16> {
    args.get(name)
        .and_then(Value::as_u64)
        .and_then(|value| u16::try_from(value).ok())
}

fn optional_string_arg(args: &Value, name: &str) -> Option<String> {
    args.get(name)
        .and_then(Value::as_str)
        .map(str::to_string)
}

// --- desktop command mirrors (service / worker lifecycle) ---------------------------
// The desktop app registers these as `#[cfg(feature = "desktop")]` tauri commands;
// the headless build reimplements the same logic here, reusing the ungated crate
// helpers so the JSON shapes stay identical.

/// Headless replacement for `tauri::AppHandle::path().app_data_dir()`. The desktop
/// app stores diagnostics and area-job checkpoints under its bundle data directory;
/// the server keeps the same layout under the platform data dir.
fn headless_data_dir() -> Result<PathBuf, String> {
    directories::BaseDirs::new()
        .map(|directories| directories.data_dir().join("PanoOn"))
        .ok_or_else(|| "无法解析 PanoOn 数据目录".to_string())
}

/// Mirrors `check_service_status` in lib.rs, including the rich `ServiceStatus`
/// shape (name/version/features) the desktop UI consumes.
async fn check_service_status_route(server_url: String) -> Result<Value, String> {
    // The desktop may have moved its controller off a taken default port.
    let server_url = tokio::task::spawn_blocking(move || crate::controller_discovery::follow_local_controller(&server_url))
        .await
        .map_err(|error| error.to_string())?;
    let started = std::time::Instant::now();
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_secs(6))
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
        return service_status_value(ServiceStatusParts {
            ok: false,
            health_ok: false,
            version_ok: false,
            latency_ms,
            name: String::new(),
            version: String::new(),
            build_id: String::new(),
            started_at_millis: None,
            features: Vec::new(),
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
        return service_status_value(ServiceStatusParts {
            ok: false,
            health_ok: true,
            version_ok: false,
            latency_ms,
            name: String::new(),
            version: String::new(),
            build_id: String::new(),
            started_at_millis: None,
            features: Vec::new(),
            area_metadata_concurrency: None,
            area_metadata_fetch_timeout_ms: None,
            area_metadata_strategies: Vec::new(),
            message: "Service is reachable, but version endpoint is unavailable.".to_string(),
            warnings: vec!["Backend is missing /version; it may be an older service.".to_string()],
        });
    };

    if !response.status().is_success() {
        return service_status_value(ServiceStatusParts {
            ok: false,
            health_ok: true,
            version_ok: false,
            latency_ms,
            name: String::new(),
            version: String::new(),
            build_id: String::new(),
            started_at_millis: None,
            features: Vec::new(),
            area_metadata_concurrency: None,
            area_metadata_fetch_timeout_ms: None,
            area_metadata_strategies: Vec::new(),
            message: format!("Service version check returned {}.", response.status()),
            warnings: vec!["Backend version could not be verified.".to_string()],
        });
    }

    let version: crate::commands::service::ServerVersionResponse = response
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
    let mut warnings = Vec::new();
    if !area_metadata_supported {
        warnings.push("Backend does not advertise area metadata support.".to_string());
    }
    if !area_jobs_supported {
        warnings.push("Backend does not support background area jobs yet.".to_string());
    }
    service_status_value(ServiceStatusParts {
        ok: health_ok && area_metadata_supported,
        health_ok,
        version_ok: true,
        latency_ms,
        name: version.name.unwrap_or_default(),
        version: version.version.unwrap_or_default(),
        build_id: version.build_id.unwrap_or_default(),
        started_at_millis: version.started_at_millis,
        features,
        area_metadata_concurrency: area_metadata.as_ref().and_then(|value| value.concurrency),
        area_metadata_fetch_timeout_ms: area_metadata
            .as_ref()
            .and_then(|value| value.fetch_timeout_ms),
        area_metadata_strategies,
        message: "Service is reachable.".to_string(),
        warnings,
    })
}

/// The subset of `ServiceStatus` derived from a reachable/version response.
struct ServiceStatusParts {
    ok: bool,
    health_ok: bool,
    version_ok: bool,
    latency_ms: u64,
    name: String,
    version: String,
    build_id: String,
    started_at_millis: Option<i64>,
    features: Vec<String>,
    area_metadata_concurrency: Option<usize>,
    area_metadata_fetch_timeout_ms: Option<u64>,
    area_metadata_strategies: Vec<String>,
    message: String,
    warnings: Vec<String>,
}

fn service_status_value(parts: ServiceStatusParts) -> Result<Value, String> {
    let area_metadata_supported = parts.features.iter().any(|feature| feature == "area-metadata");
    let area_jobs_supported = parts.features.iter().any(|feature| feature == "area-jobs");
    let distributed_workers_supported = parts
        .features
        .iter()
        .any(|feature| feature == "distributed-worker-protocol");
    let status = crate::commands::service::ServiceStatus {
        ok: parts.ok,
        health_ok: parts.health_ok,
        version_ok: parts.version_ok,
        latency_ms: parts.latency_ms,
        name: parts.name,
        version: parts.version,
        build_id: parts.build_id,
        started_at_millis: parts.started_at_millis,
        features: parts.features,
        area_metadata_supported,
        area_jobs_supported,
        distributed_workers_supported,
        area_metadata_concurrency: parts.area_metadata_concurrency,
        area_metadata_fetch_timeout_ms: parts.area_metadata_fetch_timeout_ms,
        area_metadata_strategies: parts.area_metadata_strategies,
        message: parts.message,
        warnings: parts.warnings,
    };
    serde_json::to_value(status).map_err(|error| error.to_string())
}

async fn node_runtime_status_route(state: &WebState, controller_port: u16) -> Result<Value, String> {
    let status = crate::commands::service::read_node_runtime_status(&state.app, controller_port).await?;
    serde_json::to_value(status).map_err(|error| error.to_string())
}

async fn start_controller_node_route(
    state: &WebState,
    pairing_code: String,
    controller_port: u16,
    proxy_port: Option<u16>,
    controller_name: Option<String>,
) -> Result<Value, String> {
    let pairing_code = crate::runtime::service_supervisor::validate_pairing_code(&pairing_code)?;
    ensure_service_process_route(state, controller_port, proxy_port, Some(pairing_code), controller_name.clone()).await?;
    let status = crate::commands::service::set_local_controller_sharing_inner(&state.app, controller_port, true, controller_name).await?;
    serde_json::to_value(status).map_err(|error| error.to_string())
}

async fn ensure_local_service_route(
    state: &WebState,
    controller_port: u16,
    proxy_port: Option<u16>,
    pairing_code: Option<String>,
    controller_name: Option<String>,
) -> Result<Value, String> {
    let pairing_code = match pairing_code
        .map(|code| code.trim().to_string())
        .filter(|code| !code.is_empty())
    {
        Some(code) => Some(crate::runtime::service_supervisor::validate_pairing_code(&code)?),
        None => None,
    };
    let status = ensure_service_process_route(state, controller_port, proxy_port, pairing_code, controller_name).await?;
    serde_json::to_value(status).map_err(|error| error.to_string())
}

/// desktop 和 Web 使用相同的 controller 启动、身份检查和进程管理逻辑。
async fn ensure_service_process_route(
    state: &WebState,
    controller_port: u16,
    proxy_port: Option<u16>,
    pairing_code: Option<String>,
    controller_name: Option<String>,
) -> Result<crate::app_state::NodeRuntimeStatus, String> {
    crate::runtime::service_supervisor::ensure_local_controller(
        &state.app, headless_data_dir()?.join("area-jobs").join("queue.json"),
        controller_port, proxy_port, pairing_code, controller_name, false,
    ).await.map(|local| local.status)
}

async fn stop_local_service_route(state: &WebState, maintenance: bool) -> Result<Value, String> {
    Ok(json!(crate::runtime::service_supervisor::stop_owned_runtime(&state.app, &state.metadata, maintenance).await?))
}

async fn stop_controller_node_route(state: &WebState, controller_port: u16) -> Result<Value, String> {
    let _ = crate::commands::service::set_local_controller_sharing_inner(&state.app, controller_port, false, None).await;
    let _stopping = crate::runtime::process_lifecycle::StopGuard::new();
    let _permit = crate::runtime::process_lifecycle::lifecycle_guard().await?;
    let mut runtime = state
        .app
        .node_runtime
        .lock()
        .map_err(|_| "Node runtime state is unavailable.".to_string())?;
    crate::app_state::stop_managed_process(&mut runtime.controller)?;
    runtime.lan_sharing_enabled = false;
    let status = crate::app_state::node_runtime_status_locked(&mut runtime, controller_port);
    serde_json::to_value(status).map_err(|error| error.to_string())
}

async fn stop_worker_node_route(
    state: &WebState,
    controller_port: u16,
    server_url: Option<String>,
) -> Result<Value, String> {
    let _stopping = crate::runtime::process_lifecycle::StopGuard::new();
    let _permit = crate::runtime::process_lifecycle::lifecycle_guard().await?;
    let target = server_url
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(crate::service::normalize_server_url);
    let mut runtime = state
        .app
        .node_runtime
        .lock()
        .map_err(|_| "Node runtime state is unavailable.".to_string())?;
    crate::app_state::stop_managed_workers(&mut runtime.workers, target.as_deref())?;
    let status = crate::app_state::node_runtime_status_locked(&mut runtime, controller_port);
    serde_json::to_value(status).map_err(|error| error.to_string())
}

async fn start_worker_node_route(state: &WebState, request: Value) -> Result<Value, String> {
    let request: crate::commands::worker::StartWorkerNodeRequest = serde_json::from_value(request)
        .map_err(|error| format!("Worker 启动请求无效: {error}"))?;
    crate::commands::worker::start_worker_node_inner(&state.app, request).await
}

/// Mirrors the desktop-gated `measure_controller_channel` command.
async fn measure_controller_channel_route(
    server_url: String,
    pairing_code: String,
) -> Result<crate::commands::service::ChannelMeasurement, String> {
    let pairing_code = crate::runtime::service_supervisor::validate_pairing_code(&pairing_code)?;
    let server_url = crate::service::normalize_server_url(&server_url);
    let (controller_name, protocol_version, latency_ms) =
        crate::runtime::service_supervisor::validate_controller_connection(&server_url, &pairing_code).await?;
    let probe_bytes = 8_u64 * 1024 * 1024;
    let client = crate::commands::service::distributed_worker_http_client()?;
    let mut fastest = 0_u64;
    for sample in 0..2_u8 {
        let started = std::time::Instant::now();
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
    Ok(crate::commands::service::ChannelMeasurement {
        ok: true,
        controller_name,
        protocol_version,
        latency_ms,
        bytes_per_second: fastest,
        megabits_per_second: fastest as f64 * 8.0 / 1_000_000.0,
        probe_bytes,
    })
}

fn validate_worker_storage_path_route(path: String, mode: String) -> crate::commands::worker::WorkerStorageValidation {
    let mode = mode.trim().to_string();
    if mode == "upload-back" {
        return crate::commands::worker::WorkerStorageValidation {
            path: path.trim().to_string(),
            exists: true,
            is_dir: true,
            writable: true,
            mode,
            message: "Upload-back mode uses worker temp storage and controller-owned final writes."
                .to_string(),
        };
    }

    let raw_path = path.trim();
    if raw_path.is_empty() {
        return crate::commands::worker::WorkerStorageValidation {
            path: String::new(),
            exists: false,
            is_dir: false,
            writable: false,
            mode,
            message: "Choose a shared folder that each worker can write to.".to_string(),
        };
    }

    let target = PathBuf::from(raw_path);
    let exists = target.exists();
    let is_dir = target.is_dir();
    if !exists || !is_dir {
        return crate::commands::worker::WorkerStorageValidation {
            path: target.to_string_lossy().to_string(),
            exists,
            is_dir,
            writable: false,
            mode,
            message: "Shared folder does not exist or is not a directory.".to_string(),
        };
    }

    let probe = target.join(format!(".panoon-worker-write-test-{}", uuid::Uuid::new_v4()));
    let write_result = OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&probe)
        .and_then(|mut file| file.write_all(b"panoon-worker-storage-test"));
    let writable = write_result.is_ok();
    let _ = std::fs::remove_file(&probe);
    crate::commands::worker::WorkerStorageValidation {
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
    }
}

// --- distributed downloads ----------------------------------------------------------

async fn get_distributed_job_route(server_url: String, job_id: String) -> Result<Value, String> {
    let job_id = job_id.trim();
    if !(4..=96).contains(&job_id.len())
        || !job_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        return Err("Distributed job id is invalid.".to_string());
    }
    let server_url = crate::service::normalize_server_url(&server_url);
    crate::service::distributed_job_snapshot(&server_url, job_id, std::time::Duration::from_secs(6)).await
}

async fn create_session_distributed_download_route(
    config: crate::core::JobConfig,
    server_url: String,
    name: Option<String>,
    pairing_code: Option<String>,
    node_count: Option<u32>,
) -> Result<Value, String> {
    crate::commands::worker::create_session_distributed_download(config, server_url, name, pairing_code, node_count)
        .await.map(Value::String)
}

async fn cancel_session_distributed_download_route(
    server_url: String,
    job_id: String,
    pairing_code: Option<String>,
) -> Result<Value, String> {
    if !(4..=96).contains(&job_id.len())
        || !job_id
            .bytes()
            .all(|value| value.is_ascii_alphanumeric() || matches!(value, b'_' | b'-'))
    {
        return Err("下载任务编号无效".to_string());
    }
    let server_url = crate::service::normalize_server_url(&server_url);
    let controller =
        reqwest::Url::parse(&server_url).map_err(|error| format!("控制服务地址无效：{error}"))?;
    let pairing_code = crate::runtime::service_supervisor::resolve_controller_pairing_code(
        controller.host_str().unwrap_or(""),
        pairing_code.as_deref(),
    )?;
    crate::service::cancel_distributed_job(&server_url, &job_id, pairing_code.as_deref()).await
}

// --- local download jobs ------------------------------------------------------------

fn preflight_download_route(
    config: &crate::core::JobConfig,
) -> Result<crate::core::ConfigPreflight, String> {
    let parsed = crate::core::parse_panoids_from_config(config).map_err(|error| error.to_string())?;
    Ok(crate::core::preflight_config(config, &parsed))
}

fn start_download_route(
    config: crate::core::JobConfig,
    state: &WebState,
    runtime: &tokio::runtime::Runtime,
) -> Result<Value, String> {
    crate::core::validate_download_source(&config).map_err(|error| error.to_string())?;
    let panoids = crate::core::parse_panoids_from_config(&config)
        .map_err(|error| error.to_string())?
        .panoids;
    if panoids.is_empty() && !(config.provider == "mapillary" && config.mapillary.bbox.is_some()) {
        return Err("No panoids found in selected sources.".to_string());
    }
    if config.output_dir.trim().is_empty() {
        return Err("Output directory is required.".to_string());
    }
    let job_id = uuid::Uuid::new_v4().to_string();
    let snapshot = Arc::new(Mutex::new(crate::core::JobSnapshot::new(
        job_id.clone(),
        panoids.len(),
        config.output_dir.clone(),
    )));
    let cancel = Arc::new(AtomicBool::new(false));
    let pause = Arc::new(crate::core::DownloadPauseGate::default());

    state.app.jobs.lock().unwrap().insert(
        job_id.clone(),
        crate::app_state::JobHandle {
            snapshot: Arc::clone(&snapshot),
            cancel: Arc::clone(&cancel),
            pause: Arc::clone(&pause),
        },
    );

    runtime.spawn(crate::core::run_download_controlled(config, panoids, snapshot, cancel, pause));

    Ok(json!(job_id))
}

fn resume_download_route(
    config: crate::core::JobConfig,
    job_id: Option<String>,
    state: &WebState,
    runtime: &tokio::runtime::Runtime,
) -> Result<Value, String> {
    let restored = crate::core::prepare_indexed_resume(config, job_id.as_deref())
        .map_err(|error| error.to_string())?;
    crate::core::validate_download_source(&restored.config).map_err(|error| error.to_string())?;
    let job_id = restored.snapshot.id.clone();
    let snapshot = Arc::new(Mutex::new(restored.snapshot));
    let cancel = Arc::new(AtomicBool::new(false));
    let pause = Arc::new(crate::core::DownloadPauseGate::default());
    {
        let mut jobs = state.app.jobs.lock().map_err(|_| "下载任务列表不可用")?;
        if let Some(existing) = jobs.get(&job_id) {
            let current = existing.snapshot.lock().map_err(|_| "下载任务状态不可用")?;
            if matches!(current.state.as_str(), "queued" | "running" | "pausing" | "paused" | "cancelling") {
                return Err("下载任务仍在运行，请使用当前任务的继续操作".to_string());
            }
        }
        jobs.insert(job_id.clone(), crate::app_state::JobHandle {
            snapshot: Arc::clone(&snapshot),
            cancel: Arc::clone(&cancel),
            pause: Arc::clone(&pause),
        });
    }
    runtime.spawn(crate::core::run_download_controlled(restored.config, Vec::new(), snapshot, cancel, pause));
    Ok(json!(job_id))
}

fn retry_failed_route(
    config: crate::core::JobConfig,
    job_id: String,
    retry_categories: Option<Vec<String>>,
    state: &WebState,
    runtime: &tokio::runtime::Runtime,
) -> Result<Value, String> {
    let (failed_path, failed_retry_path) = {
        let jobs = state.app.jobs.lock().unwrap();
        let Some(job) = jobs.get(&job_id) else {
            return Err("Previous job was not found.".to_string());
        };
        let snapshot = job.snapshot.lock().unwrap();
        (
            snapshot.failed_list_path.clone(),
            snapshot.failed_retry_path.clone(),
        )
    };
    let Some(path) = failed_retry_path.or(failed_path.clone()) else {
        return Err("No failed panoid list is available for this job.".to_string());
    };
    let mut retry_config = config;
    retry_config.mapillary.bbox = None;
    if path.ends_with(".json") {
        let text = std::fs::read_to_string(&path).map_err(|error| error.to_string())?;
        let entries: Vec<crate::core::FailedRetryEntry> =
            serde_json::from_str(&text).map_err(|error| error.to_string())?;
        if entries.iter().any(|entry| entry.provider != retry_config.provider) {
            return Err("重试记录的数据来源与当前选择不一致".to_string());
        }
        let categories = retry_categories.unwrap_or_default();
        let panoids = entries
            .into_iter()
            .filter(|entry| categories.is_empty() || categories.contains(&entry.category))
            .map(|entry| entry.panoid)
            .collect::<Vec<_>>();
        if panoids.is_empty() {
            return Err("No failed panoids matched the selected retry filters.".to_string());
        }
        retry_config.input_paths.clear();
        retry_config.inline_panoids = panoids.join("\n");
    } else {
        retry_config.input_paths = vec![path];
        retry_config.inline_panoids.clear();
    }
    start_download_route(retry_config, state, runtime)
}

fn get_job_snapshot_route(state: &WebState, job_id: String) -> Result<Value, String> {
    let jobs = state.app.jobs.lock().unwrap();
    let Some(job) = jobs.get(&job_id) else {
        return Err("Job was not found.".to_string());
    };
    let mut snapshot = job.snapshot.lock().unwrap();
    crate::core::refresh_job_snapshot(&mut snapshot);
    serde_json::to_value(&*snapshot).map_err(|error| error.to_string())
}

fn cancel_job_route(state: &WebState, job_id: String) -> Result<Value, String> {
    let jobs = state.app.jobs.lock().unwrap();
    let Some(job) = jobs.get(&job_id) else {
        return Err("Job was not found.".to_string());
    };
    job.cancel.store(true, Ordering::SeqCst);
    job.pause.wake();
    {
        let mut snapshot = job.snapshot.lock().unwrap();
        if matches!(snapshot.state.as_str(), "queued" | "running" | "pausing" | "paused") {
            snapshot.state = "cancelling".to_string();
            let now = chrono::Utc::now().timestamp_millis();
            snapshot.cancelling_started_at_millis = Some(now);
            snapshot.last_cancel_check_millis = Some(now);
        }
    }
    Ok(Value::Null)
}

fn verify_output_route(manifest_path: String) -> Result<Value, String> {
    let raw_path = manifest_path.trim();
    if raw_path.is_empty() {
        return Err("Manifest path is empty.".to_string());
    }
    let report = crate::core::verify_output_manifest(&PathBuf::from(raw_path), true)
        .map_err(|error| error.to_string())?;
    serde_json::to_value(report).map_err(|error| error.to_string())
}

// --- area metadata jobs -------------------------------------------------------------

async fn start_area_metadata_job_route(
    request: crate::commands::area::AreaMetadataRequest,
    server_url: String,
) -> Result<Value, String> {
    crate::commands::area::validate_area_metadata_request(&request)?;
    let endpoint = format!("{}/v1/area/jobs", crate::service::normalize_server_url(&server_url));
    let client = crate::commands::area::area_metadata_http_client(&server_url)?;
    crate::commands::area::post_area_metadata_json(&client, endpoint, &request).await
}

async fn get_area_metadata_job_route(job_id: String, server_url: String) -> Result<Value, String> {
    let job_id = crate::commands::area::validate_area_job_id(job_id)?;
    let endpoint = format!(
        "{}/v1/area/jobs/{job_id}",
        crate::service::normalize_server_url(&server_url)
    );
    let client = crate::commands::area::area_metadata_http_client(&server_url)?;
    crate::commands::area::get_area_metadata_json(&client, endpoint).await
}

async fn list_area_metadata_jobs_route(server_url: String) -> Result<Value, String> {
    let endpoint = format!("{}/v1/area/jobs", crate::service::normalize_server_url(&server_url));
    let client = crate::commands::area::area_metadata_http_client(&server_url)?;
    crate::commands::area::get_area_metadata_json(&client, endpoint).await
}

async fn update_area_metadata_job_route(
    job_id: String,
    request: crate::commands::area::AreaMetadataRequest,
    server_url: String,
) -> Result<Value, String> {
    crate::commands::area::validate_area_metadata_request(&request)?;
    let job_id = crate::commands::area::validate_area_job_id(job_id)?;
    let endpoint = format!(
        "{}/v1/area/jobs/{job_id}",
        crate::service::normalize_server_url(&server_url)
    );
    let client = crate::commands::area::area_metadata_http_client(&server_url)?;
    crate::commands::area::ensure_area_metadata_region_support(&client, &endpoint, &request).await?;
    let response = client
        .patch(endpoint)
        .json(&request)
        .send()
        .await
        .map_err(|error| format!("Area metadata job could not be updated: {error}"))?;
    crate::commands::area::response_area_metadata_json(response).await
}

async fn move_area_metadata_job_route(
    job_id: String,
    to_index: usize,
    server_url: String,
) -> Result<Value, String> {
    let job_id = crate::commands::area::validate_area_job_id(job_id)?;
    let endpoint = format!(
        "{}/v1/area/jobs/{job_id}/move",
        crate::service::normalize_server_url(&server_url)
    );
    let client = crate::commands::area::area_metadata_http_client(&server_url)?;
    let response = client
        .post(endpoint)
        .json(&serde_json::json!({ "toIndex": to_index }))
        .send()
        .await
        .map_err(|error| format!("Area metadata job could not be moved: {error}"))?;
    crate::commands::area::response_area_metadata_json(response).await
}

async fn resume_area_metadata_job_route(job_id: String, server_url: String) -> Result<Value, String> {
    let job_id = crate::commands::area::validate_area_job_id(job_id)?;
    let endpoint = format!(
        "{}/v1/area/jobs/{job_id}/resume",
        crate::service::normalize_server_url(&server_url)
    );
    let client = crate::commands::area::area_metadata_http_client(&server_url)?;
    let response = client
        .post(endpoint)
        .send()
        .await
        .map_err(|error| format!("Area metadata job could not be resumed: {error}"))?;
    crate::commands::area::response_area_metadata_json(response).await
}

async fn cancel_area_metadata_job_route(job_id: String, server_url: String) -> Result<Value, String> {
    let job_id = crate::commands::area::validate_area_job_id(job_id)?;
    let endpoint = format!(
        "{}/v1/area/jobs/{job_id}/cancel",
        crate::service::normalize_server_url(&server_url)
    );
    let client = crate::commands::area::area_metadata_http_client(&server_url)?;
    let response = client
        .post(endpoint)
        .send()
        .await
        .map_err(|error| format!("Area metadata job could not be cancelled: {error}"))?;
    crate::commands::area::response_area_metadata_json(response).await
}

async fn load_area_metadata_result_route(
    job_id: String,
    server_url: String,
) -> Result<Value, String> {
    let job_id = crate::commands::area::validate_area_job_id(job_id)?;
    let endpoint = format!(
        "{}/v1/area/jobs/{job_id}/result?view=preview",
        crate::service::normalize_server_url(&server_url)
    );
    let client = crate::commands::area::area_metadata_http_client(&server_url)?;
    let json = crate::commands::area::get_area_metadata_json(&client, endpoint).await?;
    let result = crate::commands::area::area_metadata_result(
        &json,
        json.get("outputPath")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        serde_json::from_value(json.get("files").cloned().unwrap_or(Value::Null))
            .unwrap_or_default(),
    );
    serde_json::to_value(result).map_err(|error| error.to_string())
}

async fn save_area_metadata_result_route(
    job_id: String,
    server_url: String,
    output_dir: String,
) -> Result<Value, String> {
    let job_id = crate::commands::area::validate_area_job_id(job_id)?;
    let endpoint = format!(
        "{}/v1/area/jobs/{job_id}/result",
        crate::service::normalize_server_url(&server_url)
    );
    let client = crate::commands::area::area_metadata_http_client(&server_url)?;
    let json = crate::commands::area::get_area_metadata_json(&client, endpoint).await?;
    let result = crate::commands::area::write_area_metadata_result(&json, output_dir)?;
    serde_json::to_value(result).map_err(|error| error.to_string())
}

// --- dataset browsing / export ------------------------------------------------------

fn browse_dataset_manifest_route(request: Value) -> Result<Value, String> {
    let request: crate::commands::dataset::DatasetBrowseRequest = serde_json::from_value(request)
        .map_err(|error| format!("数据集浏览请求无效: {error}"))?;
    let result = crate::commands::dataset::browse_dataset_manifest_sync(request)?;
    serde_json::to_value(result).map_err(|error| error.to_string())
}

fn export_dataset_selection_route(request: Value) -> Result<Value, String> {
    let request: crate::commands::export::DatasetSelectionExportRequest = serde_json::from_value(request)
        .map_err(|error| format!("数据集导出请求无效: {error}"))?;
    let manifest_path = crate::commands::dataset::normalize_manifest_path(&request.manifest_path)?;
    let output_dir = crate::commands::dataset::manifest_output_dir(&manifest_path)?;
    let all_rows = crate::commands::dataset::read_manifest_rows(&manifest_path)?;
    let path_index = crate::commands::dataset::DatasetPathIndex::build(&all_rows, &output_dir);
    let rows = all_rows
        .into_iter()
        .filter(|row| crate::commands::dataset::dataset_row_matches(row, &request.filter, &path_index))
        .collect::<Vec<_>>();
    if rows.is_empty() {
        return Err("No dataset rows match the current filters.".to_string());
    }

    let timestamp = chrono::Utc::now().format("%Y%m%d-%H%M%S");
    let (txt_path, csv_path) = crate::commands::export::paired_export_paths(
        &output_dir,
        &format!("dataset-selection-{timestamp}"),
        request.destination_path.as_deref(),
    )?;
    let txt = rows
        .iter()
        .filter_map(|row| {
            let value = row.panoid.trim();
            (!value.is_empty()).then_some(value)
        })
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";
    std::fs::write(&txt_path, txt).map_err(|error| error.to_string())?;

    let mut writer = csv::Writer::from_path(&csv_path).map_err(|error| error.to_string())?;
    writer
        .write_record([
            "provider",
            "source_id",
            "captured_at",
            "image_type",
            "sequence_id",
            "metadata_path",
            "panoid",
            "status",
            "lat",
            "lon",
            "year",
            "month",
            "filename",
            "absolutePath",
            "exists",
            "failureCategory",
            "depthMapStatus",
        ])
        .map_err(|error| error.to_string())?;
    for row in &rows {
        let absolute_path = path_index.resolve(row);
        writer
            .write_record([
                row.provider.clone(),
                row.source_id.clone(),
                row.captured_at.clone(),
                row.image_type.clone(),
                row.sequence_id.clone(),
                row.metadata_path.clone(),
                row.panoid.clone(),
                row.status.clone(),
                row.lat.clone(),
                row.lon.clone(),
                row.year.clone(),
                row.month.clone(),
                row.filename.clone(),
                absolute_path.to_string_lossy().to_string(),
                absolute_path.exists().to_string(),
                row.failure_category.clone(),
                row.depth_map_status.clone(),
            ])
            .map_err(|error| error.to_string())?;
    }
    writer.flush().map_err(|error| error.to_string())?;

    Ok(json!({
        "txt": txt_path.to_string_lossy().to_string(),
        "csv": csv_path.to_string_lossy().to_string(),
        "count": rows.len(),
    }))
}

fn export_area_selection_route(request: Value) -> Result<Value, String> {
    let request: crate::commands::export::AreaSelectionExportRequest = serde_json::from_value(request)
        .map_err(|error| format!("区域导出请求无效: {error}"))?;
    let source_path = PathBuf::from(request.output_path.trim());
    let output_dir = source_path
        .parent()
        .map(PathBuf::from)
        .ok_or_else(|| "Area result path has no parent directory.".to_string())?;
    if !output_dir.exists() {
        return Err(format!(
            "Output directory does not exist: {}",
            output_dir.display()
        ));
    }
    let rows = request
        .rows
        .into_iter()
        .filter(|row| !row.pano_id.trim().is_empty())
        .collect::<Vec<_>>();
    if rows.is_empty() {
        return Err("No panoids are available for export.".to_string());
    }

    let timestamp = chrono::Utc::now().format("%Y%m%d-%H%M%S");
    let (txt_path, csv_path) = crate::commands::export::paired_export_paths(
        &output_dir,
        &format!("area-selection-{timestamp}"),
        request.destination_path.as_deref(),
    )?;
    let txt = rows
        .iter()
        .map(|row| row.pano_id.trim())
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";
    std::fs::write(&txt_path, txt).map_err(|error| error.to_string())?;

    let mut writer = csv::Writer::from_path(&csv_path).map_err(|error| error.to_string())?;
    writer
        .write_record([
            "panoid", "lat", "lng", "year", "month", "day", "source", "status", "message",
        ])
        .map_err(|error| error.to_string())?;
    for row in &rows {
        writer
            .write_record([
                row.pano_id.trim().to_string(),
                format!("{:.8}", row.lat),
                format!("{:.8}", row.lng),
                row.year.map(|value| value.to_string()).unwrap_or_default(),
                row.month.map(|value| value.to_string()).unwrap_or_default(),
                row.day.map(|value| value.to_string()).unwrap_or_default(),
                row.source.clone(),
                row.status.clone(),
                row.message.clone(),
            ])
            .map_err(|error| error.to_string())?;
    }
    writer.flush().map_err(|error| error.to_string())?;

    Ok(json!({
        "txt": txt_path.to_string_lossy().to_string(),
        "csv": csv_path.to_string_lossy().to_string(),
        "count": rows.len(),
    }))
}

fn export_area_retry_candidates_route(request: Value) -> Result<Value, String> {
    let request: crate::commands::area_retry::AreaRetryExportRequest = serde_json::from_value(request)
        .map_err(|error| format!("区域重试导出请求无效: {error}"))?;
    let source_path = PathBuf::from(request.output_path.trim());
    if !source_path.is_file() {
        return Err(format!(
            "AREA_RETRY_SOURCE_INVALID: {}",
            source_path.display()
        ));
    }
    let default_output_dir = source_path
        .parent()
        .map(PathBuf::from)
        .ok_or_else(|| "AREA_RETRY_SOURCE_INVALID: result path has no parent".to_string())?;
    let output_dir = request
        .destination_dir
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or(default_output_dir);
    if !output_dir.is_dir() {
        return Err(format!(
            "AREA_RETRY_EXPORT_FAILED: output directory does not exist: {}",
            output_dir.display()
        ));
    }
    let source_file = source_path
        .file_name()
        .and_then(|value| value.to_str())
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| "AREA_RETRY_SOURCE_INVALID: result filename is invalid".to_string())?;
    let source_json: Value = serde_json::from_slice(
        &std::fs::read(&source_path).map_err(|error| format!("AREA_RETRY_SOURCE_INVALID: {error}"))?,
    )
    .map_err(|error| format!("AREA_RETRY_SOURCE_INVALID: {error}"))?;

    let now = chrono::Utc::now();
    let document =
        crate::commands::area_retry::build_area_retry_export_document(&source_json, source_file, now.timestamp_millis())?;
    let json_bytes = serde_json::to_vec_pretty(&document)
        .map_err(|error| format!("AREA_RETRY_EXPORT_FAILED: {error}"))?;
    let geojson_bytes = serde_json::to_vec_pretty(&crate::commands::area_retry::area_retry_geojson(&document)?)
        .map_err(|error| format!("AREA_RETRY_EXPORT_FAILED: {error}"))?;
    let csv_bytes = crate::commands::area_retry::area_retry_csv(&document.candidates)?;
    let (json_path, geojson_path, csv_path) =
        crate::commands::export::area_retry_export_paths(&output_dir, &now.format("%Y%m%d-%H%M%S-%3f").to_string())?;
    crate::commands::export::write_area_retry_export_bundle(vec![
        (json_path.clone(), json_bytes),
        (geojson_path.clone(), geojson_bytes),
        (csv_path.clone(), csv_bytes),
    ])?;

    Ok(json!({
        "json": json_path.to_string_lossy().to_string(),
        "geojson": geojson_path.to_string_lossy().to_string(),
        "csv": csv_path.to_string_lossy().to_string(),
        "count": document.summary.count,
        "byCategory": document.summary.by_category,
        "byConfidence": document.summary.by_confidence,
    }))
}

// --- diagnostics --------------------------------------------------------------------

fn export_diagnostics_bundle_route(request: Value, state: &WebState) -> Result<Value, String> {
    let request: crate::diagnostics::DiagnosticsExportRequest = serde_json::from_value(request)
        .map_err(|error| format!("诊断导出请求无效: {error}"))?;
    crate::commands::diagnostics::export_report(&state.app, request).map_err(|error| error.to_string())
}

async fn metadata_request_route(request: Value, wait_for_idle: bool, state: &MetadataState) -> Result<Value, String> {
    // Mirrors the desktop command wrapper in lib.rs (running guard, cancel flag,
    // progress publication) so the same UI polling works over HTTP.
    if request["action"] == "operations" {
        return metadata::run_metadata(request, &AtomicBool::new(false), |_| {})
            .await
            .map_err(crate::observability::event::render_error);
    }
    let _request = state.acquire_request(wait_for_idle).await?;
    state.running.store(true, Ordering::SeqCst);
    let _running = crate::metadata::MetadataRunningGuard(&state.running);
    state.cancel.store(false, Ordering::SeqCst);
    let stage = crate::commands::metadata::metadata_start_stage(request["action"].as_str().unwrap_or_default());
    *state.progress.lock().unwrap() = json!({"stage": stage, "operationId": request["operationId"]});
    let result = metadata::run_metadata(request, &state.cancel, |event| {
        *state.progress.lock().unwrap() = event;
    })
    .await;
    result.map_err(crate::observability::event::render_error)
}

// --- local command implementations -------------------------------------------------
// These mirror the desktop-gated commands in lib.rs; the headless build cannot use
// those items, so the logic is duplicated here. Keep the two copies in sync.

fn read_text_file(path: &str) -> Result<String, String> {
    let raw_path = path.trim();
    if raw_path.is_empty() {
        return Err("Path is empty.".to_string());
    }
    std::fs::read_to_string(raw_path).map_err(|error| error.to_string())
}

fn write_text_file(path: &str, contents: &str) -> Result<(), String> {
    let raw_path = path.trim();
    if raw_path.is_empty() {
        return Err("Path is empty.".to_string());
    }
    let output_path = PathBuf::from(raw_path);
    let parent = output_path
        .parent()
        .ok_or_else(|| "Output path has no parent directory.".to_string())?;
    if !parent.is_dir() {
        return Err(format!(
            "Output directory does not exist: {}",
            parent.display()
        ));
    }
    std::fs::write(&output_path, contents).map_err(|error| error.to_string())
}

fn list_project_directory(path: &str) -> Result<Vec<ProjectDirectoryEntry>, String> {
    let raw_path = path.trim();
    if raw_path.is_empty() {
        return Err("Path is empty.".to_string());
    }
    let directory = PathBuf::from(raw_path);
    if !directory.is_dir() {
        return Err(format!("Directory does not exist: {}", directory.display()));
    }
    let mut entries = Vec::new();
    for entry in std::fs::read_dir(&directory).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let file_type = entry.file_type().map_err(|error| error.to_string())?;
        let metadata = entry.metadata().ok();
        entries.push(ProjectDirectoryEntry {
            name: entry.file_name().to_string_lossy().to_string(),
            path: entry.path().to_string_lossy().to_string(),
            kind: if file_type.is_dir() {
                "directory".to_string()
            } else {
                "file".to_string()
            },
            size: metadata.as_ref().map(|value| value.len()).unwrap_or(0),
            modified_ms: metadata
                .as_ref()
                .and_then(|value| value.modified().ok())
                .and_then(|value| value.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|value| value.as_millis() as u64),
        });
    }
    Ok(entries)
}

fn default_workspace_root() -> Result<String, String> {
    let base = directories::UserDirs::new()
        .and_then(|directories| directories.document_dir().map(Path::to_path_buf))
        .or_else(|| {
            directories::BaseDirs::new().map(|directories| directories.home_dir().to_path_buf())
        })
        .ok_or_else(|| "No user directory is available for the default workspace.".to_string())?;
    Ok(base
        .join(DEFAULT_WORKSPACE_FOLDER_NAME)
        .to_string_lossy()
        .into_owned())
}

fn workspace_folder_name(name: &str) -> String {
    let safe_name: String = name
        .trim()
        .chars()
        .map(|character| {
            if "<>:\"/\\|?*".contains(character) {
                '-'
            } else {
                character
            }
        })
        .collect();
    let trimmed = safe_name.trim_end_matches('.');
    if trimmed.is_empty() {
        DEFAULT_WORKSPACE_NAME.to_string()
    } else {
        trimmed.to_string()
    }
}

fn ensure_workspace(root: &str, name: &str) -> Result<String, String> {
    let root = root.trim();
    if root.is_empty() {
        return Err("Workspace root is required.".to_string());
    }
    let folder = workspace_folder_name(name);
    let workspace = PathBuf::from(root).join(&folder);
    for subfolder in WORKSPACE_FOLDERS {
        std::fs::create_dir_all(workspace.join(subfolder)).map_err(|error| error.to_string())?;
    }
    let descriptor = json!({
        "schemaVersion": 1,
        "name": name.trim(),
        "folder": folder,
        "images": "images",
        "processed": "processed",
        "thumbnails": "thumbnails",
        "metadata": "metadata",
        "exports": "exports",
    });
    std::fs::write(
        workspace.join("workspace.json"),
        serde_json::to_vec_pretty(&descriptor).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    Ok(workspace.to_string_lossy().into_owned())
}

fn read_preview_image(path: &str) -> Result<String, String> {
    let path = PathBuf::from(path);
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mime = match extension.as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        _ => return Err("Preview only supports JPG and PNG files.".to_string()),
    };
    let bytes = std::fs::read(&path).map_err(|error| error.to_string())?;
    if bytes.len() > 25 * 1024 * 1024 {
        return Err("Preview image is too large (maximum 25 MiB).".to_string());
    }
    Ok(format!("data:{};base64,{}", mime, encode_base64(&bytes)))
}

fn get_image_projection(path: &str) -> Result<String, String> {
    if let Some(projection) =
        crate::core::mapillary::image_projection(Path::new(path)).map_err(|error| format!("{error:#}"))?
    {
        return Ok(projection);
    }
    let sidecar = PathBuf::from(format!("{path}.metadata.json"));
    if !sidecar.is_file() {
        return Ok("panorama".to_string());
    }
    let raw: Value = serde_json::from_slice(
        &std::fs::read(sidecar).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    match raw.get("is_pano").and_then(Value::as_bool) {
        Some(true) => Ok("panorama".to_string()),
        Some(false) => Ok("perspective".to_string()),
        None => Err("影像元信息缺少 is_pano".to_string()),
    }
}

// --- response helpers --------------------------------------------------------------

fn respond_data(
    request: Request,
    data: Vec<u8>,
    content_type: &str,
    cache_control: &str,
) -> Result<(), String> {
    let response = Response::from_data(data)
        .with_header(
            Header::from_bytes(&b"Content-Type"[..], content_type.as_bytes())
                .map_err(|_| "invalid header".to_string())?,
        )
        .with_header(
            Header::from_bytes(&b"Cache-Control"[..], cache_control.as_bytes())
                .map_err(|_| "invalid header".to_string())?,
        );
    request.respond(response).map_err(|error| error.to_string())
}

fn respond_json_error(request: Request, status: u16, message: &str) -> Result<(), String> {
    let body = serde_json::to_vec(&json!({ "error": message })).map_err(|error| error.to_string())?;
    let response = Response::from_data(body)
        .with_status_code(StatusCode(status))
        .with_header(
            Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..])
                .map_err(|_| "invalid header".to_string())?,
        );
    request.respond(response).map_err(|error| error.to_string())
}

fn respond_json_value(request: Request, status: u16, value: &Value) -> Result<(), String> {
    let body = serde_json::to_vec(value).map_err(|error| error.to_string())?;
    let response = Response::from_data(body)
        .with_status_code(StatusCode(status))
        .with_header(
            Header::from_bytes(&b"Content-Type"[..], &b"application/json"[..])
                .map_err(|_| "invalid header".to_string())?,
        );
    request.respond(response).map_err(|error| error.to_string())
}

fn content_type_for(path: &str) -> String {
    let extension = Path::new(path)
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match extension.as_str() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "txt" | "md" | "csv" => "text/plain; charset=utf-8",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
    .to_string()
}
