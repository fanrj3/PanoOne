//! Private stdio bridge. Conversation content is never sent to the diagnostics logger.
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock, atomic::{AtomicBool, AtomicU64, Ordering}};
use serde_json::{Value, json};
use tauri::Emitter;

type Pending = Arc<Mutex<HashMap<u64, tokio::sync::oneshot::Sender<Result<Value, String>>>>>;
struct Bridge { child: Child, input: Arc<Mutex<ChildStdin>>, pending: Pending, alive: Arc<AtomicBool>, closing: Arc<AtomicBool>, shutdown_id: Arc<AtomicU64>, shutdown_saved: Arc<AtomicBool> }
static BRIDGE: OnceLock<Mutex<Option<Bridge>>> = OnceLock::new();
static SEQUENCE: AtomicU64 = AtomicU64::new(1);
static BRIDGE_CLOSE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

#[cfg(target_os = "windows")]
fn is_low_integrity_process() -> Result<bool, String> {
    use std::os::windows::io::{FromRawHandle, OwnedHandle};
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::Security::{
        GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, IsValidSid,
        TokenIntegrityLevel, TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
    };
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    let unavailable = || "agent_integrity_unavailable".to_owned();
    let mut token = HANDLE::default();
    unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) }
        .map_err(|_| unavailable())?;
    // Read-only token handle. It is closed on every return path; no token or
    // file security settings are changed.
    let _token_handle = unsafe { OwnedHandle::from_raw_handle(token.0) };
    let mut length = 0;
    let _ = unsafe { GetTokenInformation(token, TokenIntegrityLevel, None, 0, &mut length) };
    if (length as usize) < std::mem::size_of::<TOKEN_MANDATORY_LABEL>() {
        return Err(unavailable());
    }
    // usize storage gives the Windows structure its required pointer alignment.
    let mut buffer = vec![0usize; (length as usize).div_ceil(std::mem::size_of::<usize>())];
    unsafe {
        GetTokenInformation(token, TokenIntegrityLevel, Some(buffer.as_mut_ptr().cast()), length, &mut length)
    }.map_err(|_| unavailable())?;
    let label = unsafe { &*buffer.as_ptr().cast::<TOKEN_MANDATORY_LABEL>() };
    if !unsafe { IsValidSid(label.Label.Sid) }.as_bool() { return Err(unavailable()); }
    let count = unsafe { *GetSidSubAuthorityCount(label.Label.Sid) };
    if count == 0 { return Err(unavailable()); }
    let integrity_rid = unsafe { *GetSidSubAuthority(label.Label.Sid, u32::from(count) - 1) };
    // Windows mandatory integrity SID S-1-16-8192 is Medium. Executables
    // inherited from a Low-labelled build folder cannot write normal CLI state.
    Ok(integrity_rid < 0x2000)
}

fn bridge(app: &tauri::AppHandle) -> Result<(Arc<Mutex<ChildStdin>>, Pending), String> {
    if crate::runtime::shutdown::is_closing() { return Err("agent_app_closing".into()); }
    let mut state = BRIDGE.get_or_init(|| Mutex::new(None)).lock().map_err(|_| "agent_state_unavailable")?;
    if let Some(existing) = state.as_mut() {
        if existing.alive.load(Ordering::SeqCst) && existing.child.try_wait().map_err(|_| "agent_state_unavailable")?.is_none() {
            return Ok((existing.input.clone(), existing.pending.clone()));
        }
        let _ = crate::runtime::process_lifecycle::terminate_process(existing.child.id());
        let _ = existing.child.kill(); let _ = existing.child.wait();
    }
    let (node, entry, executable) = crate::mcp_launcher::agent_runtime()?;
    let history = super::agent_attachments::history_directory(app)?;
    std::fs::create_dir_all(&history).map_err(|_| "agent_history_unavailable")?;
    let mut command = Command::new(node);
    command.arg(entry).env("PANOON_AGENT_HISTORY_DIR", history).env("PANOON_AGENT_MCP_COMMAND", executable)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    // Register the process tree without forwarding potentially sensitive CLI stderr to logs.
    crate::runtime::process_lifecycle::configure_command(&mut command);
    let mut child = command.spawn().map_err(|_| "agent_runtime_launch_failed")?;
    if let Err(error) = crate::runtime::process_lifecycle::attach_process(child.id(), "agent-host") {
        let _ = child.kill(); let _ = child.wait(); return Err(error);
    }
    let input = Arc::new(Mutex::new(child.stdin.take().ok_or("agent_input_unavailable")?));
    let output = child.stdout.take().ok_or("agent_output_unavailable")?;
    let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
    let alive = Arc::new(AtomicBool::new(true)); let reader_alive = alive.clone();
    let closing = Arc::new(AtomicBool::new(false)); let reader_closing = closing.clone();
    let shutdown_id = Arc::new(AtomicU64::new(0)); let reader_shutdown_id = shutdown_id.clone();
    let shutdown_saved = Arc::new(AtomicBool::new(false)); let reader_shutdown_saved = shutdown_saved.clone();
    let reader_pending = pending.clone(); let app_handle = app.clone();
    std::thread::Builder::new().name("panoon-agent-bridge".into()).spawn(move || {
        let mut reader = BufReader::new(output); let mut line = Vec::new();
        loop {
            line.clear();
            let read = Read::by_ref(&mut reader).take(16 * 1024 * 1024).read_until(b'\n', &mut line);
            match read { Ok(0) | Err(_) => break, Ok(_) => {} }
            if line.last() != Some(&b'\n') { break; }
            let Ok(value) = serde_json::from_slice::<Value>(&line) else { continue; };
            if let Some(event) = value.get("event") {
                let _ = app_handle.emit("agent-chat-update", event);
            } else if let Some(id) = value.get("id").and_then(Value::as_u64) {
                // Keep a late save acknowledgement even if the first wait
                // timed out. A retry must not mistake an exited, unsaved host
                // for a successful save, or discard a genuine late ACK.
                if id == reader_shutdown_id.load(Ordering::SeqCst)
                    && value.pointer("/result/saved").and_then(Value::as_bool) == Some(true) {
                    reader_shutdown_saved.store(true, Ordering::SeqCst);
                }
                if let Ok(mut requests) = reader_pending.lock() {
                    if let Some(sender) = requests.remove(&id) {
                        let result = value.get("error").and_then(Value::as_str).map(|message| Err(message.to_owned()))
                            .unwrap_or_else(|| Ok(value.get("result").cloned().unwrap_or(Value::Null)));
                        let _ = sender.send(result);
                    }
                }
            }
        }
        reader_alive.store(false, Ordering::SeqCst);
        if let Ok(mut requests) = reader_pending.lock() {
            for (_, sender) in requests.drain() { let _ = sender.send(Err("agent_runtime_disconnected".into())); }
        }
        if !reader_closing.load(Ordering::SeqCst) && !crate::runtime::shutdown::is_closing() {
            let _ = app_handle.emit("agent-chat-disconnected", json!({"reason":"agent_runtime_disconnected"}));
        }
    }).map_err(|_| "agent_reader_launch_failed")?;
    *state = Some(Bridge { child, input: input.clone(), pending: pending.clone(), alive, closing, shutdown_id, shutdown_saved });
    Ok((input, pending))
}

#[tauri::command]
pub(crate) async fn agent_request(app: tauri::AppHandle, mut request: Value) -> Result<Value, String> {
    if crate::runtime::shutdown::is_closing() { return Err("agent_app_closing".into()); }
    let action = request.get("action").and_then(Value::as_str).ok_or("invalid_action")?;
    if !["discover", "list", "get", "create", "send", "respond", "cancel", "deleteMessage", "deleteSession", "removeQueuedMessage", "settings", "retryCompletionReport", "models", "setModel", "setReasoning", "overview", "downloadOverview"].contains(&action) { return Err("invalid_action".into()); }
    if request.to_string().len() > 128 * 1024 { return Err("agent_request_too_large".into()); }
    #[cfg(target_os = "windows")]
    if action == "send" && is_low_integrity_process()? {
        // Reject before the host appends messages or starts a coding agent.
        // Discovery and existing history remain available for recovery.
        return Err("agent_low_integrity".into());
    }
    let sending = action == "send";
    let started = std::time::Instant::now();
    let session_id = request.get("sessionId").and_then(Value::as_str).unwrap_or("").to_owned();
    let preparation = |stage: &str| {
        if sending {
            // Stage and timing only. Prompts, paths, approvals and client output
            // stay in the private conversation bridge, outside diagnostics.
            let _ = app.emit("agent-send-preparation", json!({
                "stage": stage, "sessionId": session_id,
                "elapsedMs": started.elapsed().as_millis() as u64
            }));
        }
    };
    preparation("service");
    let handle = app.clone();
    // Starting the private host and validating the local service are independent.
    // Overlap them, but do not forward the request (or append its message) until
    // both have succeeded. No model is started and no mutation is replayed here.
    let bridge_task = tauri::async_runtime::spawn_blocking(move || bridge(&handle));
    let service_result = if sending {
        crate::mcp_launcher::ensure_agent_service().await.map(Some)
    } else { Ok(None) };
    let bridge_result = bridge_task.await.map_err(|_| "agent_bridge_failed".to_owned()).and_then(|value| value);
    let (input, pending) = match (service_result, bridge_result) {
        (Ok(service_url), Ok(bridge)) => {
            if let Some(service_url) = service_url { request["_serviceUrl"] = Value::String(service_url); }
            bridge
        }
        (Err(error), _) | (_, Err(error)) => { preparation("error"); return Err(error); }
    };
    // Readiness may have been in flight when the user confirmed close. Do not
    // append or launch a turn after the private host began saving history.
    if crate::runtime::shutdown::is_closing() { return Err("agent_app_closing".into()); }
    preparation("ready");
    let id = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let (sender, receiver) = tokio::sync::oneshot::channel();
    pending.lock().map_err(|_| "agent_state_unavailable")?.insert(id, sender);
    let result = input.lock().map_err(|_| "agent_input_unavailable").and_then(|mut stream| {
        let line = serde_json::to_vec(&json!({"id": id, "request": request})).map_err(|_| "invalid_agent_request")?;
        stream.write_all(&line).and_then(|_| stream.write_all(b"\n")).and_then(|_| stream.flush()).map_err(|_| "agent_runtime_disconnected")
    });
    if let Err(error) = result { pending.lock().map_err(|_| "agent_state_unavailable")?.remove(&id); return Err(error.into()); }
    match tokio::time::timeout(std::time::Duration::from_secs(45), receiver).await {
        Ok(Ok(result)) => result,
        _ => { pending.lock().map_err(|_| "agent_state_unavailable")?.remove(&id); Err("agent_request_timeout".into()) }
    }
}

/// Private host handshake: it acknowledges only after every conversation is
/// atomically saved. A failed save retains the child and permits close retry.
pub(crate) async fn stop_agent_bridge() -> Result<(), String> {
    let _close = BRIDGE_CLOSE.lock().await;
    let Some(state) = BRIDGE.get() else { return Ok(()); };
    let (input, pending, id) = {
        let mut state = state.lock().map_err(|_| "Agent 关闭状态不可用")?;
        let Some(bridge) = state.as_mut() else { return Ok(()); };
        let was_closing = bridge.closing.swap(true, Ordering::SeqCst);
        if let Some(status) = bridge.child.try_wait().map_err(|error| error.to_string())? {
            if was_closing && (!bridge.shutdown_saved.load(Ordering::SeqCst) || !status.success()) {
                return Err("Agent 在确认保存前异常退出，现有会话文件已保留，请检查诊断记录".into());
            }
            *state = None;
            return Ok(());
        }
        let id = match bridge.shutdown_id.load(Ordering::SeqCst) {
            0 => { let id = SEQUENCE.fetch_add(1, Ordering::Relaxed); bridge.shutdown_id.store(id, Ordering::SeqCst); id },
            id => id,
        };
        (Arc::clone(&bridge.input), Arc::clone(&bridge.pending), id)
    };
    let (sender, receiver) = tokio::sync::oneshot::channel();
    pending.lock().map_err(|_| "Agent 请求状态不可用")?.insert(id, sender);
    let sent = input.lock().map_err(|_| "Agent 保存通道不可用").and_then(|mut stream| {
        let line = serde_json::to_vec(&json!({"id": id, "request": {"action":"shutdown"}})).unwrap();
        stream.write_all(&line).and_then(|_| stream.write_all(b"\n")).and_then(|_| stream.flush())
            .map_err(|_| "Agent 保存通道已经断开")
    });
    if let Err(error) = sent { pending.lock().map_err(|_| "Agent 请求状态不可用")?.remove(&id); return Err(error.into()); }
    match tokio::time::timeout(std::time::Duration::from_secs(15), receiver).await {
        Ok(Ok(Ok(value))) if value.get("saved").and_then(Value::as_bool) == Some(true) => {},
        Ok(Ok(Ok(_))) => return Err("Agent 未确认会话已经保存，请重试关闭".into()),
        Ok(Ok(Err(error))) => return Err(format!("Agent 会话未完成保存：{error}")),
        _ => {
            pending.lock().map_err(|_| "Agent 请求状态不可用")?.remove(&id);
            return Err("Agent 会话仍在保存；进程和会话保留，请重试关闭".into());
        }
    }
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let status = {
            let mut state = state.lock().map_err(|_| "Agent 关闭状态不可用")?;
            match state.as_mut() { Some(bridge) => bridge.child.try_wait().map_err(|error| error.to_string())?, None => return Ok(()) }
        };
        if let Some(status) = status {
            if !status.success() { return Err("Agent 保存后退出状态异常，已保留记录供检查".into()); }
            *state.lock().map_err(|_| "Agent 关闭状态不可用")? = None;
            return Ok(());
        }
        if std::time::Instant::now() >= deadline { return Err("Agent 已确认保存，仍在完成退出；请稍后重试关闭".into()); }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
}
