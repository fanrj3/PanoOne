use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use chrono::Utc;
use serde_json::Value;

use crate::app_state::AppState;
#[cfg(feature = "desktop")]
use crate::commands::files::open_path;
use crate::core::JobSnapshot;
use crate::diagnostics::{
    build_diagnostics_bundle, DiagnosticsApp, DiagnosticsEnvironment,
    DiagnosticsError, DiagnosticsExportRequest, DiagnosticsFileRef,
    DiagnosticsFiles, DiagnosticsJobSummary,
};

#[cfg(feature = "desktop")]
fn diagnostics_output_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let _ = app;
    let dir = crate::observability::context::diagnostics_dir().map_err(|error| error.to_string())?;
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    Ok(dir)
}

pub(crate) fn diagnostics_environment() -> DiagnosticsEnvironment {
    DiagnosticsEnvironment {
        os: env::consts::OS.to_string(),
        arch: env::consts::ARCH.to_string(),
        family: env::consts::FAMILY.to_string(),
        cpu_count: std::thread::available_parallelism()
            .ok()
            .map(|count| count.get()),
        memory_bytes: None,
        locale: env::var("LANG")
            .ok()
            .or_else(|| env::var("LC_ALL").ok())
            .or_else(|| env::var("LANGUAGE").ok()),
    }
}

fn diagnostics_file_ref(label: impl Into<String>, path: impl AsRef<Path>) -> DiagnosticsFileRef {
    let path = path.as_ref();
    let metadata = fs::metadata(path).ok();
    let modified_at_millis = metadata
        .as_ref()
        .and_then(|metadata| metadata.modified().ok())
        .and_then(|modified| modified.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis() as i64);
    DiagnosticsFileRef {
        label: label.into(),
        path_hint: path.to_string_lossy().to_string(),
        size_bytes: metadata.map(|metadata| metadata.len()),
        modified_at_millis,
    }
}

fn push_optional_file_ref(
    files: &mut Vec<DiagnosticsFileRef>,
    label: impl Into<String>,
    path: Option<&String>,
) {
    if let Some(path) = path {
        if !path.trim().is_empty() {
            files.push(diagnostics_file_ref(label, path));
        }
    }
}

pub(crate) fn merge_diagnostics_files(target: &mut DiagnosticsFiles, source: DiagnosticsFiles) {
    target.logs.extend(source.logs);
    target.manifests.extend(source.manifests);
    target.checkpoints.extend(source.checkpoints);
    target.run_summaries.extend(source.run_summaries);
    target.failed_lists.extend(source.failed_lists);
}

fn diagnostics_job_summary_from_snapshot(snapshot: &JobSnapshot) -> DiagnosticsJobSummary {
    let checkpoint_present = !snapshot.output_dir.trim().is_empty()
        && PathBuf::from(&snapshot.output_dir)
            .join(".panoon")
            .join("tasks")
            .join(format!("{}.checkpoint.json", snapshot.id))
            .is_file();
    DiagnosticsJobSummary {
        job_id: snapshot.id.clone(),
        kind: "image".to_string(),
        state: snapshot.state.clone(),
        stage: snapshot.stage.clone(),
        started_at_millis: Some(snapshot.started_at_millis),
        finished_at_millis: snapshot.finished_at_millis,
        total: snapshot.total,
        queued: snapshot.queued,
        completed: snapshot.completed,
        success: snapshot.success,
        exists: snapshot.exists,
        failed: snapshot.failed,
        no_streetview: snapshot.no_streetview,
        no_metadata: snapshot.no_metadata,
        bytes_written: snapshot.bytes_written,
        bytes_per_second: snapshot.bytes_per_second,
        images_per_minute: snapshot.images_per_minute,
        in_flight_workers: snapshot.in_flight_workers,
        last_cancel_check_millis: snapshot.last_cancel_check_millis,
        output_dir_present: !snapshot.output_dir.trim().is_empty(),
        manifest_path_present: snapshot.manifest_path.is_some(),
        checkpoint_path_present: checkpoint_present,
        recent_errors: snapshot.recent_errors.clone(),
    }
}

fn diagnostics_files_from_snapshot(snapshot: &JobSnapshot) -> DiagnosticsFiles {
    let mut files = DiagnosticsFiles::default();
    push_optional_file_ref(
        &mut files.manifests,
        format!("{} manifest", snapshot.id),
        snapshot.manifest_path.as_ref(),
    );
    push_optional_file_ref(
        &mut files.failed_lists,
        format!("{} failed list", snapshot.id),
        snapshot.failed_list_path.as_ref(),
    );
    push_optional_file_ref(
        &mut files.failed_lists,
        format!("{} retry list", snapshot.id),
        snapshot.failed_retry_path.as_ref(),
    );
    if !snapshot.output_dir.trim().is_empty() {
        let output_dir = PathBuf::from(&snapshot.output_dir);
        files.checkpoints.push(diagnostics_file_ref(
            format!("{} checkpoint", snapshot.id),
            output_dir
                .join(".panoon")
                .join("tasks")
                .join(format!("{}.checkpoint.json", snapshot.id)),
        ));
        files.run_summaries.push(diagnostics_file_ref(
            format!("{} run summary", snapshot.id),
            output_dir.join("download_run_summary.json"),
        ));
    }
    files
}

pub(crate) fn collect_backend_diagnostics(
    state: &AppState,
) -> (
    Vec<DiagnosticsJobSummary>,
    DiagnosticsFiles,
    Vec<DiagnosticsError>,
) {
    let snapshots = state
        .jobs
        .lock()
        .unwrap()
        .values()
        .filter_map(|job| job.snapshot.lock().ok().map(|snapshot| snapshot.clone()))
        .collect::<Vec<_>>();
    let mut files = DiagnosticsFiles::default();
    let mut errors = Vec::new();
    for snapshot in &snapshots {
        merge_diagnostics_files(&mut files, diagnostics_files_from_snapshot(snapshot));
        errors.extend(
            snapshot
                .recent_errors
                .iter()
                .map(|message| DiagnosticsError {
                    source: format!("download:{}", snapshot.id),
                    message: message.clone(),
                    timestamp_millis: snapshot.finished_at_millis,
                }),
        );
    }
    let jobs = snapshots
        .iter()
        .map(diagnostics_job_summary_from_snapshot)
        .collect();
    (jobs, files, errors)
}

#[cfg(feature = "desktop")]
#[tauri::command]
#[cfg(feature = "desktop")]
pub(crate) fn export_diagnostics_bundle(
    state: tauri::State<'_, AppState>,
    request: DiagnosticsExportRequest,
) -> Result<Value, String> {
    export_report(&state, request).map_err(|error| error.to_string())
}

pub(crate) fn export_report(state: &AppState, mut request: DiagnosticsExportRequest) -> anyhow::Result<Value> {
    let logger = crate::observability::global()?;
    logger.flush()?;
    let scope = request.scope.clone();
    let (backend_jobs, backend_files, backend_errors) = collect_backend_diagnostics(&state);
    request.jobs.extend(backend_jobs);
    request.recent_errors.extend(backend_errors);
    merge_diagnostics_files(&mut request.files, backend_files);

    let payload = build_diagnostics_bundle(
        Utc::now().to_rfc3339(),
        DiagnosticsApp {
            name: "PanoOne".to_string(),
            version: env!("CARGO_PKG_VERSION").to_string(),
            build_id: option_env!("PANOON_BUILD_ID").unwrap_or("").to_string(),
        },
        diagnostics_environment(),
        request,
        Vec::new(),
    );
    let result = crate::observability::export::create_report(&logger.root, &logger.identity, serde_json::to_value(payload)?, scope);
    crate::observability::observe("diagnostics.export", serde_json::json!({}), result)
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn append_frontend_log_events(events: Vec<Value>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::observability::global().and_then(|logger| logger.append_frontend(events)).map_err(|error| error.to_string())
    }).await.map_err(|error| error.to_string())?
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn get_logging_status(settings_only: Option<bool>) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::observability::global().and_then(|logger| {
            if settings_only.unwrap_or(false) { logger.settings_status() } else { logger.status() }
        }).map_err(|error| error.to_string())
    }).await.map_err(|error| error.to_string())?
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn list_diagnostics_reports(offset: Option<usize>, limit: Option<usize>) -> Result<Value, String> {
    crate::observability::global().and_then(|logger| crate::observability::export::list_reports(&logger.root, offset.unwrap_or(0), limit.unwrap_or(25))).map_err(|error| error.to_string())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn get_diagnostics_report(report_id: String) -> Result<Value, String> {
    let logger = crate::observability::global().map_err(|error| error.to_string())?;
    let path = crate::observability::export::report_path(&logger.root, &report_id).map_err(|error| error.to_string())?;
    let details = crate::observability::export::report_details(&logger.root, &report_id).map_err(|error| error.to_string())?;
    Ok(serde_json::json!({"reportId": report_id, "path": path, "details": details}))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn save_diagnostics_report(report_id: String, destination: String) -> Result<Value, String> {
    let result = crate::observability::global().and_then(|logger|
        crate::observability::export::save_report(&logger.root, &report_id, std::path::Path::new(&destination)));
    crate::observability::observe("diagnostics.save", serde_json::json!({}), result).map_err(crate::observability::event::render_error)
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn update_logging_settings(settings: crate::observability::settings::LoggingSettings) -> Result<Value, String> {
    crate::observability::global().and_then(|logger| logger.update_settings(settings)).map_err(|error| error.to_string())
}

pub(crate) fn clear_history(report_ids: Vec<String>, run_ids: Vec<String>) -> anyhow::Result<Value> {
    let logger = crate::observability::global()?;
    if report_ids.len() + run_ids.len() > 100 { anyhow::bail!("每次最多选择 100 项历史记录"); }
    let _first_slot = crate::observability::writer::export_slot(&logger.root)?;
    let _second_slot = crate::observability::writer::export_slot(&logger.root)?;
    let _guard = crate::observability::writer::DirectoryLock::acquire(logger.root.join("retention.guard"))?;
    let mut selected = Vec::new();
    let mut unique = std::collections::HashSet::new();
    for id in &report_ids {
        if !unique.insert(id) { anyhow::bail!("历史记录选择包含重复标识"); }
        let path = crate::observability::export::report_path(&logger.root, id)?;
        for entry in fs::read_dir(logger.root.join("incidents"))? {
            let incident: Value = serde_json::from_reader(fs::File::open(entry?.path())?)?;
            if incident["reportId"] == *id {
                if matches!(incident["state"].as_str(), Some("pending" | "collecting")) { anyhow::bail!("错误报告仍在更新"); }
                let run_id = incident["runId"].as_str().ok_or_else(|| anyhow::anyhow!("错误报告缺少运行标识"))?;
                let run_path = logger.root.join("runs").join(run_id).join("run.json");
                if run_path.is_file() {
                    let run: Value = serde_json::from_reader(fs::File::open(run_path)?)?;
                    if run["state"] != "closed" { anyhow::bail!("错误报告仍在更新"); }
                }
            }
        }
        selected.push((id.clone(), path, false));
    }
    for id in &run_ids {
        if !unique.insert(id) { anyhow::bail!("历史记录选择包含重复标识"); }
        uuid::Uuid::parse_str(id)?;
        if *id == logger.identity.run_id { anyhow::bail!("当前运行仍在使用日志文件"); }
        let path = logger.root.join("runs").join(id);
        if !crate::observability::retention::owned_uuid_directory(&logger.root.join("runs"), &path)? { anyhow::bail!("诊断清理范围无效"); }
        let record: Value = serde_json::from_reader(fs::File::open(path.join("run.json"))?)?;
        if record["identity"]["runId"] != *id { anyhow::bail!("诊断运行身份不匹配"); }
        if record["state"] != "closed" { anyhow::bail!("仅可删除已关闭运行的日志"); }
        if crate::observability::retention::run_protected(&logger.root, &path, &serde_json::json!(id))? { anyhow::bail!("历史运行仍有正在使用或等待收集的日志"); }
        if !crate::observability::retention::owned_uuid_directory(&logger.root.join("runs"), &path)? { anyhow::bail!("诊断清理范围无效"); }
        selected.push((id.clone(), path, true));
    }
    let mut deleted = Vec::new();
    for (id, path, directory) in selected {
        if directory { fs::remove_dir_all(path)?; }
        else { fs::remove_file(path)?; fs::remove_file(logger.root.join("reports").join(format!("{id}.index")))?; }
        deleted.push(id);
    }
    Ok(serde_json::json!({"deleted": deleted}))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn clear_diagnostics_history(report_ids: Vec<String>, run_ids: Vec<String>) -> Result<Value, String> {
    clear_history(report_ids, run_ids).map_err(|error| error.to_string())
}

#[cfg(feature = "desktop")]
#[tauri::command]
#[cfg(feature = "desktop")]
pub(crate) fn open_diagnostics_folder(app: tauri::AppHandle) -> Result<(), String> {
    let dir = diagnostics_output_dir(&app)?;
    open_path(dir.to_string_lossy().to_string())
}

#[cfg(all(test, feature = "desktop"))]
mod tests {
    use super::*;
    use std::sync::{
        atomic::AtomicBool,
        Arc, Mutex,
    };

    use crate::app_state::JobHandle;


    fn temp_dir(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "panoon-area-output-test-{}-{}",
            name,
            Utc::now().timestamp_nanos_opt().unwrap_or_default()
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn diagnostics_collection_includes_backend_job_files_and_errors() {
        let output = temp_dir("diagnostics-collection");
        fs::create_dir_all(output.join(".panoon").join("tasks")).unwrap();
        let manifest = output.join("download_manifest.csv");
        let failed = output.join("failed_panoids.txt");
        let retry = output.join("failed_retry.json");
        let summary = output.join("download_run_summary.json");
        let checkpoint = output
            .join(".panoon")
            .join("tasks")
            .join("job-diagnostics.checkpoint.json");
        fs::write(&manifest, "panoid,status\npano-1,success\n").unwrap();
        fs::write(&failed, "pano-failed\n").unwrap();
        fs::write(&retry, "[]\n").unwrap();
        fs::write(&summary, "{}\n").unwrap();
        fs::write(&checkpoint, "{}\n").unwrap();

        let mut snapshot = JobSnapshot::new(
            "job-diagnostics".to_string(),
            3,
            output.to_string_lossy().to_string(),
        );
        snapshot.state = "running".to_string();
        snapshot.stage = "tiles".to_string();
        snapshot.queued = 1;
        snapshot.completed = 2;
        snapshot.success = 1;
        snapshot.exists = 1;
        snapshot.failed = 1;
        snapshot.bytes_written = 2048;
        snapshot.bytes_per_second = 1024.0;
        snapshot.images_per_minute = 12.0;
        snapshot.in_flight_workers = 2;
        snapshot.last_cancel_check_millis = Some(44);
        snapshot.manifest_path = Some(manifest.to_string_lossy().to_string());
        snapshot.failed_list_path = Some(failed.to_string_lossy().to_string());
        snapshot.failed_retry_path = Some(retry.to_string_lossy().to_string());
        snapshot.recent_errors = vec!["tile failed".to_string()];

        let state = AppState::default();
        state.jobs.lock().unwrap().insert(
            snapshot.id.clone(),
            JobHandle {
                snapshot: Arc::new(Mutex::new(snapshot)),
                cancel: Arc::new(AtomicBool::new(false)),
                pause: Arc::new(crate::core::DownloadPauseGate::default()),
            },
        );

        let (jobs, files, errors) = collect_backend_diagnostics(&state);

        assert_eq!(jobs.len(), 1);
        let job = &jobs[0];
        assert_eq!(job.job_id, "job-diagnostics");
        assert_eq!(job.stage, "tiles");
        assert_eq!(job.queued, 1);
        assert_eq!(job.success, 1);
        assert_eq!(job.exists, 1);
        assert_eq!(job.bytes_written, 2048);
        assert_eq!(job.in_flight_workers, 2);
        assert!(job.manifest_path_present);
        assert!(job.checkpoint_path_present);
        assert_eq!(errors.len(), 1);
        assert_eq!(errors[0].message, "tile failed");
        assert_eq!(files.manifests.len(), 1);
        assert_eq!(files.checkpoints.len(), 1);
        assert_eq!(files.run_summaries.len(), 1);
        assert_eq!(files.failed_lists.len(), 2);
        assert!(files.manifests[0].size_bytes.is_some());
        assert!(files.checkpoints[0]
            .path_hint
            .ends_with("job-diagnostics.checkpoint.json"));
        let _ = fs::remove_dir_all(output);
    }
}
