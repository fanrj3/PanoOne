use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use serde_json::Value;

use crate::app_state::MetadataState;
use crate::metadata;

/// The Start window opens a project before the workbench is shown, then hands
/// the already-inspected workspace to the main window so it does not have to
/// spawn the metadata runtime a second time.
static STAGED_PROJECT_WORKSPACE: Mutex<Option<(String, Value)>> = Mutex::new(None);

fn normalize_handoff_path(path: &str) -> String {
    path.trim().trim_end_matches(|character| character == '/' || character == '\\').to_string()
}

pub(crate) fn metadata_start_stage(action: &str) -> &'static str {
    // The Python runtime can take a while to start on a cold machine. Surface
    // the concrete step immediately instead of leaving every request on a
    // generic "starting" label.
    match action {
        "session_open" => "opening_project",
        "session_create" => "creating_project",
        "session_fetch" => "fetching_metadata",
        "session_import" => "importing_metadata",
        "session_process" => "processing_metadata",
        "session_prepare_download" => "prepare_download",
        "session_record_download" => "record_download",
        "session_inspect" => "inspecting_project",
        _ => "starting",
    }
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn metadata_request(
    request: Value,
    wait_for_idle: Option<bool>,
    stage_for_launch: Option<bool>,
    state: tauri::State<'_, MetadataState>,
) -> Result<Value, String> {
    let stage_workspace = stage_for_launch.unwrap_or(false)
        && matches!(request["action"].as_str(), Some("session_open" | "session_create"));
    if request["action"] == "operations" {
        return metadata::run_metadata(request, &AtomicBool::new(false), |_| {}).await
            .map_err(crate::observability::event::render_error);
    }
    let _request = state.acquire_request(wait_for_idle.unwrap_or(false)).await?;
    state.running.store(true, Ordering::SeqCst);
    let _running = metadata::MetadataRunningGuard(&state.running);
    state.cancel.store(false, Ordering::SeqCst);
    let stage = metadata_start_stage(request["action"].as_str().unwrap_or_default());
    *state.progress.lock().unwrap() = serde_json::json!({"stage": stage, "operationId": request["operationId"]});
    let result = metadata::run_metadata(request, &state.cancel, |event| {
        *state.progress.lock().unwrap() = event;
    }).await.map_err(crate::observability::event::render_error)?;
    if stage_workspace {
        return stage_launch_result(result);
    }
    Ok(result)
}

// Keep rows and map points in Rust until the workbench takes them. Passing
// them through the startup WebView twice stalls the loading animation.
#[cfg(feature = "desktop")]
fn stage_launch_result(workspace: Value) -> Result<Value, String> {
    let path = workspace["workspaceDir"].as_str()
        .filter(|path| !path.trim().is_empty())
        .ok_or_else(|| "项目路径不可用".to_string())?
        .to_owned();
    stage_project_workspace(path.clone(), workspace)?;
    Ok(serde_json::json!({ "workspaceDir": path }))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn stage_project_workspace(path: String, workspace: Value) -> Result<(), String> {
    *STAGED_PROJECT_WORKSPACE.lock().map_err(|error| error.to_string())? =
        Some((normalize_handoff_path(&path), workspace));
    Ok(())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn take_project_workspace(path: String) -> Option<Value> {
    let requested = normalize_handoff_path(&path);
    let mut staged = STAGED_PROJECT_WORKSPACE.lock().ok()?;
    // Leave a workspace staged for a different, newer project untouched.
    if staged.as_ref().is_some_and(|(staged_path, _)| staged_path == &requested) {
        return staged.take().map(|(_, workspace)| workspace);
    }
    None
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn metadata_progress(state: tauri::State<'_, MetadataState>) -> Value {
    state.progress.lock().unwrap().clone()
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn cancel_metadata(state: tauri::State<'_, MetadataState>) {
    state.cancel.store(true, Ordering::SeqCst);
}

#[cfg(all(test, feature = "desktop"))]
mod tests {
    use super::*;

    #[test]
    fn launch_returns_only_the_directory_and_hands_off_the_workspace_once() {
        let workspace = serde_json::json!({
            "workspaceDir": "/Projects/滨江 2",
            "rows": [{"id": 42}],
            "points": [[121.5, 31.2]]
        });
        let reply = stage_launch_result(workspace.clone()).unwrap();
        assert_eq!(reply, serde_json::json!({"workspaceDir": "/Projects/滨江 2"}));
        assert!(stage_launch_result(serde_json::json!({})).is_err());
        assert!(take_project_workspace("/Projects/滨江".into()).is_none());
        assert_eq!(take_project_workspace("/Projects/滨江 2/".into()), Some(workspace));
        assert!(take_project_workspace("/Projects/滨江 2".into()).is_none());
    }
}
