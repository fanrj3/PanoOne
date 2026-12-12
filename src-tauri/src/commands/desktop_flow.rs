use std::collections::HashMap;
use std::io::Read;
use std::sync::{Arc, Mutex, OnceLock, atomic::{AtomicBool, Ordering}, mpsc};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use tauri::{Emitter, Manager};
use tiny_http::{Header, Method, Request, Response, Server, StatusCode};

type Replies = Arc<Mutex<HashMap<String, mpsc::Sender<Value>>>>;
struct Bridge {
    identity: Value,
    alive: Arc<AtomicBool>,
    replies: Replies,
    registered: Arc<AtomicBool>,
    service: String,
    client: reqwest::Client,
    registration: Value,
    registration_lock: Arc<tokio::sync::Mutex<()>>,
}
static BRIDGE: OnceLock<tokio::sync::Mutex<Option<Bridge>>> = OnceLock::new();
static INSTANCE_ID: OnceLock<String> = OnceLock::new();
const MAX_BODY: u64 = 2 * 1024 * 1024;

fn now_millis() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).expect("系统时间无效").as_millis() as u64
}

fn reply(request: Request, value: Value, status: u16) {
    let response = Response::from_string(value.to_string()).with_status_code(StatusCode(status))
        .with_header(Header::from_bytes("Content-Type", "application/json").expect("JSON Header 无效"))
        .with_header(Header::from_bytes("Cache-Control", "no-store").expect("Cache Header 无效"));
    if let Err(error) = request.respond(response) {
        eprintln!("桌面方案响应发送失败：{error}");
    }
}

fn serve(mut request: Request, app: tauri::AppHandle, token: Arc<String>, replies: Replies, alive: Arc<AtomicBool>) {
    let authorized = request.remote_addr().is_some_and(|address| address.ip().is_loopback())
        && request.headers().iter().any(|header| header.field.equiv("Authorization")
            && header.value.as_str() == format!("Bearer {token}"))
        && !request.headers().iter().any(|header| header.field.equiv("Origin"));
    if !authorized {
        reply(request, json!({"error":{"status":403,"message":"桌面连接凭据无效。"}}), 403);
        return;
    }
    if request.method() != &Method::Post || request.url() != "/flow" {
        reply(request, json!({"error":{"status":404,"message":"桌面接口不存在。"}}), 404);
        return;
    }
    let result = (|| -> Result<Value, String> {
        let mut bytes = Vec::new();
        request.as_reader().take(MAX_BODY + 1).read_to_end(&mut bytes).map_err(|error| error.to_string())?;
        if bytes.len() as u64 > MAX_BODY { return Err("桌面方案超过 2 MiB。".into()); }
        let mut value: Value = serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
        if !matches!(value["action"].as_str(), Some("get" | "apply")) { return Err("桌面操作无效。".into()); }
        let expires = value["expiresAt"].as_u64().ok_or("缺少请求有效期限。")?;
        let remaining = expires.checked_sub(now_millis()).filter(|value| *value > 0 && *value <= 121000)
            .ok_or("桌面请求已经过期或期限无效。")?;
        if !alive.load(Ordering::SeqCst) || crate::runtime::shutdown::is_closing() {
            return Err("桌面窗口正在关闭。".into());
        }
        let id = uuid::Uuid::new_v4().to_string();
        let (sender, receiver) = mpsc::channel();
        {
            let mut pending = replies.lock().map_err(|error| error.to_string())?;
            if pending.len() >= 8 { return Err("桌面请求过多，请等待当前请求完成。".into()); }
            pending.insert(id.clone(), sender);
        }
        value["transportId"] = json!(id);
        let sent = app.emit_to("main", "metadata-desktop-request", value).map_err(|error| error.to_string());
        let result = match sent {
            Ok(()) => receiver.recv_timeout(Duration::from_millis(remaining))
                .map_err(|_| "桌面未在有效期限内返回结果。".to_owned()),
            Err(error) => Err(error),
        };
        replies.lock().map_err(|error| error.to_string())?.remove(&id);
        result
    })();
    match result {
        Ok(value) => reply(request, value, 200),
        Err(message) => reply(request, json!({"error":{"status":409,"message":message}}), 409),
    }
}

async fn registration(client: &reqwest::Client, service: &str, route: &str, body: &Value) -> Result<(), String> {
    let response = client.post(format!("{service}/v1/metadata/desktop/{route}"))
        .json(body).send().await.map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        return Err(format!("桌面连接登记失败（HTTP {}）：{}", response.status(),
            response.text().await.map_err(|error| error.to_string())?));
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn desktop_flow_connect(app: tauri::AppHandle, window: tauri::Window, connection_id: String) -> Result<Value, String> {
    if window.label() != "main" { return Err("只有项目窗口可以连接处理方案接口。".into()); }
    uuid::Uuid::parse_str(&connection_id).map_err(|_| "桌面连接编号无效。")?;
    let mut bridge = BRIDGE.get_or_init(|| tokio::sync::Mutex::new(None)).lock().await;
    if let Some(current) = bridge.as_ref().filter(|current| current.alive.load(Ordering::SeqCst)
        && current.identity["connectionId"].as_str() == Some(connection_id.as_str())) {
        return Ok(current.identity.clone());
    }
    if let Some(previous) = bridge.take() {
        previous.alive.store(false, Ordering::SeqCst);
        for (_, sender) in previous.replies.lock().map_err(|error| error.to_string())?.drain() {
            let _ = sender.send(json!({"error":{"status":409,"message":"桌面连接已经更换。"}}));
        }
        let _guard = previous.registration_lock.lock().await;
        if previous.registered.swap(false, Ordering::SeqCst) {
            registration(&previous.client, &previous.service, "unregister", &previous.registration).await?;
        }
    }
    let (service, client) = crate::mcp_launcher::desktop_flow_service().await?;
    let server = Server::http("127.0.0.1:0").map_err(|error| error.to_string())?;
    let address = server.server_addr().to_ip().ok_or("桌面监听地址无效。")?;
    let token = Arc::new(format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple()));
    crate::observability::redaction::register_secret(token.as_str());
    let instance = INSTANCE_ID.get_or_init(|| uuid::Uuid::new_v4().to_string());
    let body = json!({"instanceId":instance,"windowId":"main",
        "endpoint":format!("http://{address}/flow"),"token":token.as_str()});
    registration(&client, &service, "register", &body).await?;
    let identity = json!({"instanceId":instance,"windowId":"main","serverUrl":service,"connectionId":connection_id});
    let alive = Arc::new(AtomicBool::new(true));
    let registered = Arc::new(AtomicBool::new(true));
    let registration_lock = Arc::new(tokio::sync::Mutex::new(()));
    let replies: Replies = Arc::new(Mutex::new(HashMap::new()));
    let listener_alive = alive.clone();
    let listener_replies = replies.clone();
    let listener_app = app.clone();
    std::thread::Builder::new().name("panoon-desktop-flow".into()).spawn(move || {
        while listener_alive.load(Ordering::SeqCst) && !crate::runtime::shutdown::is_closing()
            && listener_app.get_webview_window("main").is_some() {
            match server.recv_timeout(Duration::from_millis(500)) {
                Ok(Some(request)) => {
                    let app = listener_app.clone();
                    let token = token.clone();
                    let replies = listener_replies.clone();
                    let alive = listener_alive.clone();
                    if let Err(error) = std::thread::Builder::new().name("panoon-flow-request".into())
                        .spawn(move || serve(request, app, token, replies, alive)) {
                        listener_alive.store(false, Ordering::SeqCst);
                        let _ = listener_app.emit_to("main", "metadata-desktop-error", error.to_string());
                    }
                }
                Ok(None) => {}
                Err(error) => {
                    listener_alive.store(false, Ordering::SeqCst);
                    let _ = listener_app.emit_to("main", "metadata-desktop-error", error.to_string());
                }
            }
        }
        listener_alive.store(false, Ordering::SeqCst);
    }).map_err(|error| error.to_string())?;
    let heartbeat_alive = alive.clone();
    let heartbeat_registered = registered.clone();
    let heartbeat_client = client.clone();
    let heartbeat_service = service.clone();
    let heartbeat_body = body.clone();
    let heartbeat_lock = registration_lock.clone();
    tauri::async_runtime::spawn(async move {
        while heartbeat_alive.load(Ordering::SeqCst) && !crate::runtime::shutdown::is_closing() {
            tokio::time::sleep(Duration::from_secs(10)).await;
            let _guard = heartbeat_lock.lock().await;
            if !heartbeat_alive.load(Ordering::SeqCst) { break; }
            if let Err(error) = registration(&heartbeat_client, &heartbeat_service, "register", &heartbeat_body).await {
                heartbeat_alive.store(false, Ordering::SeqCst);
                let _ = app.emit_to("main", "metadata-desktop-error", error);
            }
        }
        let _guard = heartbeat_lock.lock().await;
        if heartbeat_registered.swap(false, Ordering::SeqCst) {
            if let Err(error) = registration(&heartbeat_client, &heartbeat_service, "unregister", &heartbeat_body).await {
                eprintln!("桌面方案连接注销失败：{error}");
            }
        }
    });
    *bridge = Some(Bridge { identity: identity.clone(), alive, replies, registered, service, client, registration: body, registration_lock });
    Ok(identity)
}

#[tauri::command]
pub(crate) async fn desktop_flow_reply(window: tauri::Window, transport_id: String, response: Value) -> Result<(), String> {
    if window.label() != "main" { return Err("桌面响应窗口不匹配。".into()); }
    if response.to_string().len() > MAX_BODY as usize { return Err("桌面响应超过 2 MiB。".into()); }
    let bridge = BRIDGE.get_or_init(|| tokio::sync::Mutex::new(None)).lock().await;
    let current = bridge.as_ref().ok_or("桌面方案连接不存在。")?;
    let sender = current.replies.lock().map_err(|error| error.to_string())?.remove(&transport_id)
        .ok_or("桌面请求已经结束。")?;
    sender.send(response).map_err(|_| "桌面请求已经结束。".into())
}

#[tauri::command]
pub(crate) async fn desktop_flow_disconnect(window: tauri::Window, connection_id: String) -> Result<(), String> {
    if window.label() != "main" { return Err("桌面响应窗口不匹配。".into()); }
    let mut bridge = BRIDGE.get_or_init(|| tokio::sync::Mutex::new(None)).lock().await;
    if bridge.as_ref().is_some_and(|current| current.identity["connectionId"].as_str() != Some(connection_id.as_str())) {
        return Ok(());
    }
    if let Some(current) = bridge.take() {
        current.alive.store(false, Ordering::SeqCst);
        for (_, sender) in current.replies.lock().map_err(|error| error.to_string())?.drain() {
            let _ = sender.send(json!({"error":{"status":409,"message":"桌面窗口已经关闭。"}}));
        }
        let _guard = current.registration_lock.lock().await;
        if current.registered.swap(false, Ordering::SeqCst) {
            registration(&current.client, &current.service, "unregister", &current.registration).await?;
        }
    }
    Ok(())
}
