use std::fs;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};

use chrono::Utc;
use uuid::Uuid;

use crate::app_state::{AppState, JobHandle};
use crate::core;
use crate::core::{
    parse_panoids_from_config, preflight_config, refresh_job_snapshot, run_download_controlled,
    ConfigPreflight, FailedRetryEntry, JobConfig, JobSnapshot,
};

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn parse_panoids(config: JobConfig) -> Result<core::ParseResult, String> {
    parse_panoids_from_config(&config).map_err(|error| error.to_string())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn preflight_download(config: JobConfig) -> Result<ConfigPreflight, String> {
    // 输入文件与下载索引在后台线程读取。
    tauri::async_runtime::spawn_blocking(move || {
        let parsed = parse_panoids_from_config(&config).map_err(|error| error.to_string())?;
        Ok(preflight_config(&config, &parsed))
    })
    .await
    .map_err(|error| format!("Download preflight failed: {error}"))?
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn inspect_download_config(
    mut config: JobConfig,
    controller_port: Option<u16>,
    state: tauri::State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    // A saved key should satisfy preflight just as it does at launch. Keep any
    // credential error in the usual preflight warnings and never return the key.
    let _ = crate::credentials::apply_mapillary_download_credential(&mut config).await;
    // The GSV plugin on the local service reads GSV IDs (M5).
    let parsed = if config.provider == "google" {
        let port = controller_port.ok_or_else(|| "GSV ID 解析需要本机 PanoOne 服务".to_string())?;
        let client = super::kernel::client_for(&state, port)?;
        Some(core::parse_gsv_ids(&client, &config).await?)
    } else {
        None
    };
    tauri::async_runtime::spawn_blocking(move || inspect_download_config_inner(&config, parsed))
        .await.map_err(|error| format!("下载配置检查线程异常结束：{error}"))?
}

pub(crate) fn inspect_download_config_inner(
    config: &JobConfig,
    parsed: Option<core::ParseResult>,
) -> Result<serde_json::Value, String> {
    let (parse_result, preflight) = core::inspect_download_config(config, parsed)
        .map_err(|error| error.to_string())?;
    let output = std::path::Path::new(config.output_dir.trim());
    let legacy_index_spec = if config.provider == "mapillary" && !config.overwrite
        && output.is_absolute() && core::DownloadIndex::path(output).is_file()
    {
        core::download_spec_hash(config).ok()
    } else {
        None
    };
    Ok(serde_json::json!({
        "parseResult": parse_result,
        "preflight": preflight,
        "standaloneOutputAbsolute": output.is_absolute(),
        "standaloneOutputAvailable": standalone_output_available(output),
        "legacyIndexSpec": legacy_index_spec,
    }))
}

fn standalone_output_available(output: &std::path::Path) -> bool {
    use std::io::ErrorKind;

    if !output.is_absolute() {
        return false;
    }
    // A new acquisition publishes its own manifest and retry lists. Existing
    // download state belongs to the engine that wrote it.
    const DOWNLOAD_ENTRIES: [&str; 4] = [
        ".panoon",
        "download_manifest.csv",
        "failed_panoids.txt",
        "failed_retries.json",
    ];
    let is_missing = |path: &std::path::Path| {
        fs::symlink_metadata(path).is_err_and(|error| error.kind() == ErrorKind::NotFound)
    };
    match fs::metadata(output) {
        Ok(metadata) => metadata.is_dir() && DOWNLOAD_ENTRIES.iter().all(|entry| is_missing(&output.join(entry))),
        Err(error) => error.kind() == ErrorKind::NotFound && is_missing(output),
    }
}

#[cfg(test)]
#[test]
fn standalone_output_allows_assets_and_preserves_download_state() {
    let output = std::env::temp_dir().join(format!("panoon-standalone-output-{}", Uuid::new_v4()));
    assert!(!standalone_output_available(std::path::Path::new("relative")));
    assert!(standalone_output_available(&output));
    fs::create_dir(&output).unwrap();
    let image = output.join("existing.jpg");
    fs::write(&image, b"existing content").unwrap();
    assert!(standalone_output_available(&output));
    assert!(!standalone_output_available(&image));

    let state_dir = output.join(".panoon");
    fs::create_dir(&state_dir).unwrap();
    assert!(!standalone_output_available(&output));
    fs::remove_dir(&state_dir).unwrap();
    for name in ["download_manifest.csv", "failed_panoids.txt", "failed_retries.json"] {
        let state_file = output.join(name);
        fs::write(&state_file, b"existing state").unwrap();
        assert!(!standalone_output_available(&output), "existing {name}");
        fs::remove_file(state_file).unwrap();
    }
    fs::remove_file(image).unwrap();
    fs::remove_dir(output).unwrap();
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn verify_download_index(output_dir: String) -> Result<core::IndexedVerification, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let output = std::path::Path::new(&output_dir);
        if !output.is_absolute() || !core::DownloadIndex::path(output).is_file() {
            return Err("请指定包含下载索引的绝对输出目录".to_string());
        }
        core::DownloadIndex::open(output).and_then(|index| index.verify_assets())
            .map_err(|error| error.to_string())
    }).await.map_err(|error| format!("下载文件核验线程异常结束：{error}"))?
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn start_download(
    mut config: JobConfig,
    state: tauri::State<'_, AppState>,
) -> Result<String, String> {
    crate::credentials::apply_mapillary_download_credential(&mut config).await?;
    core::validate_download_source(&config).map_err(|error| error.to_string())?;
    let panoids = parse_panoids_from_config(&config)
        .map_err(|error| error.to_string())?
        .panoids;
    if panoids.is_empty() && !(config.provider == "mapillary" && config.mapillary.bbox.is_some()) {
        return Err("No panoids found in selected sources.".to_string());
    }
    if config.output_dir.trim().is_empty() {
        return Err("Output directory is required.".to_string());
    }
    let job_id = Uuid::new_v4().to_string();
    let snapshot = Arc::new(Mutex::new(JobSnapshot::new(
        job_id.clone(),
        panoids.len(),
        config.output_dir.clone(),
    )));
    let cancel = Arc::new(AtomicBool::new(false));
    let pause = Arc::new(core::DownloadPauseGate::default());

    state.jobs.lock().unwrap().insert(
        job_id.clone(),
        JobHandle {
            snapshot: Arc::clone(&snapshot),
            cancel: Arc::clone(&cancel),
            pause: Arc::clone(&pause),
        },
    );

    tauri::async_runtime::spawn(async move {
        run_download_controlled(config, panoids, snapshot, cancel, pause).await;
    });

    Ok(job_id)
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn resume_download(
    config: JobConfig,
    job_id: Option<String>,
    state: tauri::State<'_, AppState>,
) -> Result<String, String> {
    let mut restored = tauri::async_runtime::spawn_blocking(move || {
        core::prepare_indexed_resume(config, job_id.as_deref()).map_err(|error| error.to_string())
    }).await.map_err(|error| format!("无法读取下载恢复记录：{error}"))??;
    core::validate_download_source(&restored.config).map_err(|error| error.to_string())?;
    crate::credentials::apply_mapillary_download_credential(&mut restored.config).await?;
    let job_id = restored.snapshot.id.clone();
    let snapshot = Arc::new(Mutex::new(restored.snapshot));
    let cancel = Arc::new(AtomicBool::new(false));
    let pause = Arc::new(core::DownloadPauseGate::default());
    {
        let mut jobs = state.jobs.lock().map_err(|_| "下载任务列表不可用")?;
        if let Some(existing) = jobs.get(&job_id) {
            let current = existing.snapshot.lock().map_err(|_| "下载任务状态不可用")?;
            if matches!(current.state.as_str(), "queued" | "running" | "pausing" | "paused" | "cancelling") {
                return Err("下载任务仍在运行，请使用当前任务的继续操作".to_string());
            }
        }
        jobs.insert(job_id.clone(), JobHandle {
            snapshot: Arc::clone(&snapshot),
            cancel: Arc::clone(&cancel),
            pause: Arc::clone(&pause),
        });
    }
    tauri::async_runtime::spawn(async move {
        run_download_controlled(restored.config, Vec::new(), snapshot, cancel, pause).await;
    });
    Ok(job_id)
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn retry_failed(
    config: JobConfig,
    job_id: String,
    retry_categories: Option<Vec<String>>,
    state: tauri::State<'_, AppState>,
) -> Result<String, String> {
    let (failed_path, failed_retry_path) = {
        let jobs = state.jobs.lock().unwrap();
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
        let text = fs::read_to_string(&path).map_err(|error| error.to_string())?;
        let entries: Vec<FailedRetryEntry> =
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
    start_download(retry_config, state).await
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn get_job_snapshot(
    job_id: String,
    state: tauri::State<'_, AppState>,
) -> Result<JobSnapshot, String> {
    let jobs = state.jobs.lock().unwrap();
    let Some(job) = jobs.get(&job_id) else {
        return Err("Job was not found.".to_string());
    };
    let mut snapshot = job.snapshot.lock().unwrap();
    refresh_job_snapshot(&mut snapshot);
    Ok(snapshot.clone())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn cancel_job(job_id: String, state: tauri::State<'_, AppState>) -> Result<(), String> {
    let jobs = state.jobs.lock().unwrap();
    let Some(job) = jobs.get(&job_id) else {
        return Err("Job was not found.".to_string());
    };
    job.cancel.store(true, Ordering::SeqCst);
    job.pause.wake();
    {
        let mut snapshot = job.snapshot.lock().unwrap();
        if matches!(snapshot.state.as_str(), "queued" | "running" | "pausing" | "paused") {
            snapshot.state = "cancelling".to_string();
            let now = Utc::now().timestamp_millis();
            snapshot.cancelling_started_at_millis = Some(now);
            snapshot.last_cancel_check_millis = Some(now);
        }
    }
    Ok(())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn set_download_paused(
    job_id: String,
    paused: bool,
    state: tauri::State<'_, AppState>,
) -> Result<JobSnapshot, String> {
    let (pause, snapshot) = {
        let jobs = state.jobs.lock().map_err(|_| "下载任务列表不可用")?;
        let job = jobs.get(&job_id).ok_or("未找到下载任务")?;
        (Arc::clone(&job.pause), Arc::clone(&job.snapshot))
    };
    // Pausing an idle job may force a checkpoint write. Keep this off the
    // native event loop and release the job map before touching disk.
    tauri::async_runtime::spawn_blocking(move || pause.request_paused(paused, &snapshot))
        .await.map_err(|error| format!("无法更改下载暂停状态：{error}"))?
}
