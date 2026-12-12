use anyhow::{anyhow, Context, Result};
use serde_json::{json, Value};
use std::{env, path::{Path, PathBuf}, process::Stdio, sync::atomic::{AtomicBool, Ordering}, time::Duration};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

use crate::runtime::process_lifecycle;

const REMOTE_STOP_SECONDS: u64 = 25;
const CONTROLLER_SILENCE_SECONDS: u64 = 30;

struct AreaControllerConnection {
    url: reqwest::Url,
    pairing_code: Option<String>,
}

impl AreaControllerConnection {
    fn for_target(&self, target: &Value) -> Result<reqwest::Client> {
        let url = target["serviceUrl"].as_str().context("采集操作缺少控制服务地址")?;
        let same_origin = reqwest::Url::parse(url)?.origin() == self.url.origin();
        crate::service::area_http_client(url, if same_origin { self.pairing_code.as_deref() } else { None },
            Some(Duration::from_secs(3))).map_err(anyhow::Error::msg)
    }
}

fn timestamp() -> i64 { chrono::Utc::now().timestamp_millis() }

fn terminal_state(value: &Value) -> bool {
    matches!(value["state"].as_str(), Some("completed" | "cancelled" | "failed" | "interrupted"))
}

fn target_from_source(source: &Value) -> Option<Value> {
    let service_url = source["serviceUrl"].as_str()?;
    if source["jobId"].as_str().is_none() && source["collectionRequestId"].as_str().is_none() { return None; }
    Some(json!({"serviceUrl": service_url, "collectionRequestId": source["collectionRequestId"],
        "jobId": source["jobId"], "executionId": source["executionId"], "expectedExecutionId": source["expectedExecutionId"]}))
}

fn target_url(target: &Value, suffix: &str) -> Result<reqwest::Url> {
    let mut url = reqwest::Url::parse(target["serviceUrl"].as_str().context("采集操作缺少控制服务地址")?)?;
    {
        let mut segments = url.path_segments_mut().map_err(|_| anyhow!("控制服务地址不支持任务路径"))?;
        segments.pop_if_empty().extend(["v1", "area", "jobs"]);
        if let Some(request_id) = target["collectionRequestId"].as_str().filter(|value| !value.is_empty()) {
            segments.extend(["by-request", request_id]);
        } else {
            segments.push(target["jobId"].as_str().context("采集操作缺少任务标识")?);
        }
        if !suffix.is_empty() { segments.push(suffix); }
    }
    Ok(url)
}

fn persist_operation(path: Option<&Path>, operation_id: &str, targets: &[Value], cleanup_pending: bool) -> Result<()> {
    let Some(path) = path else { return Ok(()); };
    let temporary = path.with_extension("json.part");
    std::fs::write(&temporary, serde_json::to_vec_pretty(&json!({"operationId": operation_id,
        "targets": targets, "cleanupPending": cleanup_pending, "updatedAtMillis": timestamp()}))?)?;
    std::fs::OpenOptions::new().write(true).open(&temporary)?.sync_all()?;
    std::fs::rename(&temporary, path)?;
    Ok(())
}

async fn response_json(response: reqwest::Response) -> Result<Value> {
    let status = response.status();
    let body = response.text().await?;
    if !status.is_success() { return Err(anyhow!("控制服务返回 HTTP {status}：{body}")); }
    serde_json::from_str(&body).context("控制服务返回的任务状态格式无效")
}

async fn stop_area_target(connection: &AreaControllerConnection, target: &Value) -> Result<()> {
    let client = connection.for_target(target)?;
    if target["executionId"].is_string() && !target["expectedExecutionId"].is_string() {
        let response = client.get(target_url(target, "")?).send().await?;
        if response.status() != reqwest::StatusCode::NOT_FOUND {
            let snapshot = response_json(response).await?;
            if terminal_state(&snapshot) || snapshot["executionId"] != target["executionId"] { return Ok(()); }
        }
    }
    let mut body = json!({});
    if target["executionId"].is_string() { body["executionId"] = target["executionId"].clone(); }
    if target["expectedExecutionId"].is_string() { body["expectedExecutionId"] = target["expectedExecutionId"].clone(); }
    let response = client.post(target_url(target, "cancel")?).json(&body).send().await?;
    let mut snapshot = response_json(response).await?;
    let mut deadline = tokio::time::Instant::now() + Duration::from_secs(REMOTE_STOP_SECONDS);
    let mut saved_bytes = 0;
    loop {
        if terminal_state(&snapshot) { return Ok(()); }
        let written_bytes = snapshot["finalization"]["writtenBytes"].as_u64().unwrap_or(0);
        if written_bytes > saved_bytes {
            saved_bytes = written_bytes;
            deadline = tokio::time::Instant::now() + Duration::from_secs(REMOTE_STOP_SECONDS);
        }
        if snapshot["state"] == "stop_failed" { return Err(anyhow!("控制服务尚未确认采集进程退出")); }
        if tokio::time::Instant::now() >= deadline { return Err(anyhow!("等待控制服务停止采集超过 {REMOTE_STOP_SECONDS} 秒，取消请求已保存")); }
        tokio::time::sleep(Duration::from_millis(250)).await;
        snapshot = response_json(client.get(target_url(target, "")?).send().await?).await?;
        if target["executionId"].is_string() && snapshot["executionId"] != target["executionId"] {
            return Err(anyhow!("采集执行标识已变化，取消操作未影响新的执行"));
        }
    }
}

fn snapshot_progress(snapshot: &Value, current: &Value) -> Value {
    if snapshot["executionId"] == current["executionId"]
        && snapshot["revision"].as_u64().unwrap_or(0) < current["revision"].as_u64().unwrap_or(0) {
        return current.clone();
    }
    let mut event = current.clone();
    if !event.is_object() { event = json!({}); }
    for key in ["state", "stage", "jobId", "executionId", "revision", "queue", "planning", "scheduler", "recovery", "recentErrors", "finalization"] {
        event[key] = snapshot[key].clone();
    }
    event["completed"] = snapshot["progress"]["checkedLocations"].clone();
    event["total"] = snapshot["progress"]["totalLocations"].clone();
    event["images"] = snapshot["progress"]["uniquePanoIds"].clone();
    event["errorCount"] = snapshot["progress"]["errorCount"].clone();
    event["probeDensity"] = snapshot["coverage"]["probeDensity"].clone();
    event["rate"] = snapshot["progress"]["requestsPerSecond"].clone();
    event["lastProgressAtMillis"] = snapshot["recovery"]["lastProgressAtMillis"].clone();
    event["controllerLastResponseAtMillis"] = json!(timestamp());
    event["pollingError"] = Value::Null;
    event["etaSeconds"] = snapshot["progress"]["estimatedRemainingMillis"].as_f64().map(|value| json!(value / 1000.0)).unwrap_or(Value::Null);
    if snapshot["result"]["journalState"] == "checking" {
        event["stage"] = json!("checking_journal");
        event["journalCheckProgress"] = snapshot["result"]["journalCheckProgress"].clone();
    } else {
        event["journalCheckProgress"] = Value::Null;
    }
    event
}

async fn stop_python(child: &mut tokio::process::Child, pid: u32, cancelled: bool) -> Result<()> {
    let requested = child.try_wait()?.is_none();
    process_lifecycle::terminate_process(pid).map_err(anyhow::Error::msg)?;
    tokio::time::timeout(Duration::from_secs(5), child.wait()).await.context("等待元信息进程退出超过 5 秒")??;
    if requested && cancelled { process_lifecycle::confirm_requested_stop(pid, "cancelled").map_err(anyhow::Error::msg)?; }
    Ok(())
}

pub async fn run_metadata(mut request: Value, cancel: &AtomicBool, progress: impl Fn(Value)) -> Result<Value> {
    let logger = crate::observability::global()?;
    let operation_id = request["operationId"].as_str().map(str::to_owned).unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    request["operationId"] = json!(operation_id);
    let mut context = request["diagnosticsContext"].as_object().cloned().unwrap_or_default();
    context.insert("operationId".into(), json!(operation_id));
    context.entry("traceId".to_string()).or_insert_with(|| json!(uuid::Uuid::new_v4().to_string()));
    let context = Value::Object(context);
    request["diagnosticsContext"] = context.clone();
    let action = request["action"].as_str().unwrap_or("metadata").to_owned();
    logger.record("info", "operation.started", "元信息操作开始", json!({"action": action}), context.clone(), None)?;
    let result = crate::observability::context::scope(context.clone(), run_metadata_operation(request, cancel, progress)).await;
    if cancel.load(Ordering::SeqCst) {
        logger.record("info", "operation.finished", "元信息操作取消", json!({"action": action, "outcome": "cancelled"}), context, None)?;
        return result;
    }
    crate::observability::observe(&action, context, result)
}

async fn run_metadata_operation(mut request: Value, cancel: &AtomicBool, progress: impl Fn(Value)) -> Result<Value> {
    let action = request["action"].as_str().ok_or_else(|| anyhow!("缺少元信息任务类型"))?.to_owned();
    if !["fetch", "import", "process", "inspect", "validate", "preview", "operations", "quick_process", "quick_export", "quick_fetch",
        "session_create", "session_fetch", "session_open", "session_import", "session_inspect", "session_process",
        "session_preview", "session_validate", "session_export", "flow_import", "flow_export", "workflow_validate",
        "extension_install", "extension_list", "extension_validate",
        "session_shape_load", "session_file_columns", "session_rename", "session_restore_manifest", "result_rename",
        "session_scan_download_folder", "session_queue_download_file", "session_prepare_download", "session_record_download"].contains(&action.as_str()) {
        return Err(anyhow!("元信息任务类型无效"));
    }
    if !["operations", "session_create", "session_import", "quick_fetch", "flow_import", "flow_export", "workflow_validate",
        "extension_install", "extension_list", "extension_validate"].contains(&action.as_str())
        && request["workspaceDir"].as_str().is_none_or(|value| value.trim().is_empty()) {
        return Err(anyhow!("请选择元信息数据集目录"));
    }
    let mut root = request["workspaceDir"].as_str().filter(|value| !value.is_empty()).map(PathBuf::from);
    let session_path = root.as_ref().map(|root| root.join("session.json"));
    let session = match session_path.as_ref().filter(|path| path.is_file()) {
        Some(path) => serde_json::from_slice::<Value>(&std::fs::read(path)?)?, None => Value::Null,
    };
    let batch_id = request["batchId"].as_str();
    let batch = session["batches"].as_array().and_then(|batches| batches.iter().find(|batch| batch_id.is_some() && batch["id"].as_str() == batch_id));
    let provider = request["provider"].as_str().or_else(|| batch.and_then(|batch| batch["provider"].as_str())).unwrap_or("mapillary").to_owned();
    let google_fetch = ["session_fetch", "quick_fetch"].contains(&action.as_str()) && provider == "google";
    if action == "quick_fetch" && provider == "google" {
        let output = PathBuf::from(request["outputPath"].as_str().context("请指定输出文件路径")?);
        let directory = output.parent().unwrap_or(Path::new(".")).join(".panoon-collections")
            .join(output.file_name().context("输出文件路径缺少文件名称")?);
        std::fs::create_dir_all(&directory)?;
        request["collectionOutputDir"] = json!(directory.join("google").to_string_lossy());
        root = Some(directory);
    }
    let token = request["accessToken"].as_str().filter(|value| !value.trim().is_empty()).map(str::to_owned)
        .unwrap_or_else(|| env::var("MAPILLARY_ACCESS_TOKEN").unwrap_or_default());
    #[cfg(feature = "desktop")]
    let token = if token.is_empty() && provider == "mapillary"
        && ["fetch", "session_fetch", "quick_fetch"].contains(&action.as_str()) {
        crate::credentials::saved_mapillary_token().await.map_err(anyhow::Error::msg)?.unwrap_or_default()
    } else {
        token
    };
    if ["fetch", "session_fetch"].contains(&action.as_str()) && provider == "mapillary" && token.is_empty() {
        return Err(anyhow!("请输入 Mapillary Token，或设置 MAPILLARY_ACCESS_TOKEN"));
    }
    request["accessToken"] = Value::String(token.clone());
    let operation_id = match request["operationId"].as_str() {
        Some(value) => uuid::Uuid::parse_str(value).context("元信息操作标识无效")?,
        None => uuid::Uuid::new_v4(),
    }.to_string();
    request["operationId"] = json!(operation_id);
    let service_url = batch.and_then(|value| value["source"]["serviceUrl"].as_str()).filter(|value| !value.is_empty())
        .or_else(|| request["serviceUrl"].as_str().filter(|value| !value.is_empty()))
        .unwrap_or(crate::service::DEFAULT_SERVER_URL).to_owned();
    let pairing_code = crate::service::controller_pairing_code(&service_url, request["servicePairingCode"].as_str())
        .map_err(anyhow::Error::msg)?;
    request.as_object_mut().context("元信息请求必须为对象")?.remove("servicePairingCode");
    let client = AreaControllerConnection { url: reqwest::Url::parse(&service_url)?, pairing_code };
    let record_path = root.as_ref().map(|root| root.join(".metadata-operation.json"));
    let _operation_lock = if google_fetch {
        let path = record_path.as_ref().context("采集操作缺少状态目录")?.with_extension("lock");
        let file = std::fs::OpenOptions::new().read(true).write(true).create(true).truncate(false).open(path)?;
        match file.try_lock() {
            Ok(()) => Some(file),
            Err(std::fs::TryLockError::WouldBlock) => return Err(anyhow!("项目正被另一个应用的采集操作占用，请等待该操作完成")),
            Err(std::fs::TryLockError::Error(error)) => return Err(error).context("无法锁定采集操作记录"),
        }
    } else { None };
    let mut targets = Vec::new();
    if google_fetch {
        if let Some(path) = record_path.as_ref().filter(|path| path.is_file()) {
            let previous: Value = serde_json::from_slice(&std::fs::read(path)?)?;
            if previous["cleanupPending"] == true {
                for target in previous["targets"].as_array().context("上次采集操作的取消记录格式无效")? {
                    stop_area_target(&client, target).await.context("上次采集操作尚未完成清理")?;
                }
            }
        }
        let existing_target = batch.and_then(|batch| target_from_source(&batch["source"]));
        if existing_target.is_none() || request["restart"] == true {
            let collection_request_id = uuid::Uuid::new_v4().to_string();
            request["collectionRequestId"] = json!(collection_request_id);
            request["collectionRequestCreatedAtMillis"] = json!(chrono::Utc::now().timestamp_millis());
            targets.push(json!({"serviceUrl": request["serviceUrl"], "collectionRequestId": collection_request_id}));
        }
        persist_operation(record_path.as_deref(), &operation_id, &targets, true)?;
    }
    let permit = process_lifecycle::start_guard().await.map_err(anyhow::Error::msg)?;
    let mut command = crate::core::mapillary::runtime_command()?;
    command.env("PYTHONIOENCODING", "utf-8").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    command.env("PANOON_SERVICE_URL", &service_url);
    if let Some(code) = &client.pairing_code {
        command.env("PANOON_SERVICE_PAIRING_CODE", code);
    } else {
        command.env_remove("PANOON_SERVICE_PAIRING_CODE");
    }
    process_lifecycle::configure_tokio_command(&mut command);
    let mut child = command.spawn().context("无法启动元信息处理程序")?;
    let pid = child.id().context("元信息进程没有返回 PID")?;
    process_lifecycle::register_logging_process(pid, command.as_std()).map_err(anyhow::Error::msg)?;
    if let Err(error) = process_lifecycle::attach_process(pid, "metadata") {
        child.kill().await?;
        child.wait().await?;
        return Err(anyhow!(error));
    }
    drop(permit);
    let mut stderr = child.stderr.take().context("无法打开元信息错误输出")?;
    let mut errors = tokio::spawn(async move {
        let mut detail = String::new();
        let logger = crate::observability::global().map_err(std::io::Error::other)?;
        let mut buffer = [0u8; 8192];
        let mut line = Vec::new();
        let mut line_bytes = 0usize;
        loop {
            let length = stderr.read(&mut buffer).await?;
            for byte in buffer[..length].iter().copied().chain((length == 0 && line_bytes > 0).then_some(b'\n')) {
                line_bytes += 1;
                if line.len() < 16_384 { line.push(byte); }
                if byte == b'\n' {
                    let text = if line_bytes > 16_384 { "<STDERR_LINE_SIZE_LIMIT>".to_owned() }
                        else { crate::observability::redaction::text(&String::from_utf8_lossy(&line)) };
                    logger.record("warn", "process.stderr", "元信息程序错误输出", json!({"summary": text, "bytesRead": line_bytes}), json!({}), None).map_err(std::io::Error::other)?;
                    detail.push_str(&text);
                    if detail.len() > 16_384 {
                        let mut start = detail.len() - 16_384;
                        while !detail.is_char_boundary(start) { start += 1; }
                        detail.drain(..start);
                    }
                    line.clear(); line_bytes = 0;
                }
            }
            if length == 0 { break; }
        }
        Ok::<_, std::io::Error>(detail)
    });
    let mut current_progress = json!({"operationId": operation_id});
    let result: Result<Value> = async {
        let mut stdin = child.stdin.take().context("无法打开元信息输入")?;
        stdin.write_all(&serde_json::to_vec(&request)?).await?;
        stdin.shutdown().await?;
        drop(stdin);
        let mut lines = BufReader::new(child.stdout.take().context("无法打开元信息进度")?).lines();
        let mut workspace = None;
        let mut monitor = tokio::time::interval(Duration::from_secs(2));
        monitor.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut last_controller_response = tokio::time::Instant::now();
        loop {
            tokio::select! {
                _ = async {
                    while !cancel.load(Ordering::SeqCst) { tokio::time::sleep(Duration::from_millis(100)).await; }
                } => return Err(anyhow!("元信息任务已取消，正在保存已有成果并确认进程退出")),
                _ = monitor.tick(), if google_fetch => {
                    if let Some(target) = targets.last() {
                        let response = client.for_target(target)?.get(target_url(target, "")?).send().await;
                        match response {
                            Ok(response) if response.status() == reqwest::StatusCode::NOT_FOUND => {
                                last_controller_response = tokio::time::Instant::now();
                            },
                            Ok(response) if response.status().is_success() => {
                                let snapshot = response.json::<Value>().await?;
                                last_controller_response = tokio::time::Instant::now();
                                if target["executionId"].is_string() && snapshot["executionId"] != target["executionId"] {
                                    if snapshot["executionId"] == target["expectedExecutionId"] { continue; }
                                    return Err(anyhow!("采集任务执行标识发生变化，当前操作已经停止读取该任务"));
                                }
                                if snapshot["state"] == "stop_failed" { return Err(anyhow!("控制服务尚未确认采集进程退出")); }
                                current_progress = snapshot_progress(&snapshot, &current_progress);
                                current_progress["operationId"] = json!(operation_id);
                                progress(current_progress.clone());
                            },
                            Ok(response) => {
                                current_progress["pollingError"] = json!(format!("控制服务状态查询返回 HTTP {}", response.status()));
                                progress(current_progress.clone());
                            },
                            Err(error) => {
                                current_progress["pollingError"] = json!(format!("无法查询控制服务状态：{error}"));
                                progress(current_progress.clone());
                            },
                        }
                        if last_controller_response.elapsed() >= Duration::from_secs(CONTROLLER_SILENCE_SECONDS) {
                            return Err(anyhow!("控制服务连续 {CONTROLLER_SILENCE_SECONDS} 秒没有返回有效状态，取消请求将保留"));
                        }
                    }
                },
                line = lines.next_line() => {
                    let Some(line) = line? else { break; };
                    let mut event: Value = serde_json::from_str(&line).context("元信息进度格式无效")?;
                    if event.get("workspace").is_some() { workspace = Some(event["workspace"].clone()); }
                    else if event.get("areaJob").is_some() {
                        let target = target_from_source(&event["areaJob"]).context("采集操作的任务标识格式无效")?;
                        let matching = targets.iter().position(|previous| previous["serviceUrl"] == target["serviceUrl"]
                            && ((target["collectionRequestId"].is_string() && previous["collectionRequestId"] == target["collectionRequestId"])
                                || (target["jobId"].is_string() && previous["jobId"] == target["jobId"])));
                        if let Some(index) = matching { targets.remove(index); }
                        targets.push(target);
                        persist_operation(record_path.as_deref(), &operation_id, &targets, true)?;
                    } else {
                        event["operationId"] = json!(operation_id);
                        if event["executionId"] == current_progress["executionId"] && event["revision"].is_number()
                            && event["revision"].as_u64().unwrap_or(0) < current_progress["revision"].as_u64().unwrap_or(0) { continue; }
                        current_progress = event;
                        progress(current_progress.clone());
                    }
                },
            }
        }
        let status = tokio::time::timeout(Duration::from_secs(10), child.wait()).await.context("元信息进度输出已结束，进程尚未退出")??;
        if !status.success() { return Err(anyhow!("元信息进程异常退出，退出状态：{status}")); }
        workspace.ok_or_else(|| anyhow!("元信息任务没有返回数据集"))
    }.await;
    let mut cleanup_errors = Vec::new();
    if result.is_err() {
        current_progress["state"] = json!("cancelling");
        current_progress["stage"] = json!("cancelling");
        progress(current_progress.clone());
    }
    if let Err(error) = stop_python(&mut child, pid, cancel.load(Ordering::SeqCst)).await { cleanup_errors.push(format!("Python 清理失败：{error:#}")); }
    if result.is_err() && google_fetch {
        for target in &targets {
            if let Err(error) = stop_area_target(&client, target).await { cleanup_errors.push(format!("采集任务清理失败：{error:#}")); }
        }
    }
    let detail = match tokio::time::timeout(Duration::from_secs(5), &mut errors).await {
        Ok(Ok(Ok(detail))) => detail,
        Ok(Ok(Err(error))) => { cleanup_errors.push(format!("读取元信息错误输出失败：{error}")); String::new() },
        Ok(Err(error)) => { cleanup_errors.push(format!("元信息错误输出任务失败：{error}")); String::new() },
        Err(error) => { errors.abort(); cleanup_errors.push(format!("等待元信息错误输出结束超时：{error}")); String::new() },
    };
    if google_fetch {
        if let Err(error) = persist_operation(record_path.as_deref(), &operation_id, &targets, !cleanup_errors.is_empty()) {
            cleanup_errors.push(format!("保存采集清理状态失败：{error:#}"));
        }
    }
    let result = if !cleanup_errors.is_empty() && result.is_ok() { Err(anyhow!(cleanup_errors.join("；"))) } else { result };
    match result {
        Ok(workspace) => {
            progress(json!({"operationId": operation_id, "stage": "complete", "state": "completed", "completed": 1, "total": 1, "images": workspace["summary"]["count"]}));
            Ok(workspace)
        },
        Err(error) => {
            let mut message = format!("{error:#}");
            if !detail.trim().is_empty() { message.push_str(&format!("\n{}", detail.trim())); }
            if !cleanup_errors.is_empty() { message.push_str(&format!("\n{}", cleanup_errors.join("\n"))); }
            if !token.is_empty() { message = message.replace(&token, "[redacted]"); }
            if let Some(root) = root.as_ref().filter(|root| root.is_dir()) {
                let directory = root.join(".metadata-errors");
                std::fs::create_dir_all(&directory)?;
                let path = directory.join(format!("{operation_id}.json"));
                std::fs::write(&path, serde_json::to_vec_pretty(&json!({"operationId": operation_id, "message": message,
                    "progress": current_progress, "cleanupErrors": cleanup_errors, "timeMillis": timestamp()}))?)?;
                let summary = detail.lines().rev().find(|line| !line.trim().is_empty()).unwrap_or("");
                let summary = if token.is_empty() { summary.to_owned() } else { summary.replace(&token, "[redacted]") };
                message = format!("{error:#}{}\n已保存记录：{}；清理状态：{}；诊断文件：{}",
                    if summary.is_empty() { String::new() } else { format!("\n{summary}") },
                    current_progress["images"].as_u64().unwrap_or(0),
                    if cleanup_errors.is_empty() { "已确认停止".to_owned() } else { cleanup_errors.join("；") }, path.display());
            }
            current_progress["state"] = json!(if cleanup_errors.is_empty() && cancel.load(Ordering::SeqCst) { "cancelled" } else { "failed" });
            current_progress["stage"] = current_progress["state"].clone();
            progress(current_progress);
            let source = anyhow!(crate::observability::redaction::text(&message));
            if let Some(diagnostics) = crate::observability::child_error(pid, &operation_id)? {
                Err(anyhow::Error::new(crate::observability::event::RecordedError { source, diagnostics }))
            } else { Err(source) }
        },
    }
}
