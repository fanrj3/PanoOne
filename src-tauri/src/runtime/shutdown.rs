//! Desktop shutdown waits away from the window event loop. A slow diagnostics
//! archive must not make Windows mark an otherwise idle window unresponsive.
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde::Serialize;
use tauri::{Emitter, Manager};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppCloseState {
    pub status: &'static str,
    pub window_label: String,
    pub stage: &'static str,
    pub completed_steps: u8,
    pub total_steps: u8,
    pub elapsed_ms: u64,
    pub request_id: String,
    pub revision: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

struct CloseFlow { state: AppCloseState, started: Option<std::time::Instant>, exit_code: i32, complete: bool }
impl Default for CloseFlow {
    fn default() -> Self {
        Self { state: AppCloseState { status: "idle", window_label: "main".into(), stage: "confirm",
            completed_steps: 0, total_steps: 3, elapsed_ms: 0, request_id: String::new(), revision: 0, error: None },
            started: None, exit_code: 0, complete: false }
    }
}
impl CloseFlow {
    fn request(&mut self, label: String, exit_code: i32) {
        if self.complete || self.state.status != "idle" { return; }
        self.state.status = "confirming"; self.state.stage = "confirm";
        self.state.window_label = label; self.state.request_id = uuid::Uuid::new_v4().to_string();
        self.state.revision += 1; self.state.error = None; self.exit_code = exit_code;
    }
    fn check_request(&self, request_id: Option<&str>) -> Result<(), String> {
        if request_id.is_some_and(|id| id != self.state.request_id) {
            return Err("关闭请求已经更新，请重新读取状态".into());
        }
        Ok(())
    }
    fn confirm(&mut self, request_id: Option<&str>) -> Result<bool, String> {
        self.check_request(request_id)?;
        if self.state.status == "saving" { return Ok(false); }
        if !matches!(self.state.status, "confirming" | "error") { return Err("尚未请求关闭应用".into()); }
        self.state.status = "saving"; self.state.error = None; self.state.revision += 1;
        self.state.stage = match self.state.completed_steps { 0 => "downloads", 1 => "runtime", _ => "diagnostics" };
        self.started.get_or_insert_with(std::time::Instant::now);
        Ok(true)
    }
    fn cancel(&mut self, request_id: Option<&str>) -> Result<(), String> {
        self.check_request(request_id)?;
        if self.state.status != "confirming" { return Err("保存已经开始，不能取消关闭".into()); }
        self.state.status = "idle"; self.state.stage = "confirm"; self.state.revision += 1;
        self.state.error = None; self.started = None;
        Ok(())
    }
}
static CLOSE_FLOW: OnceLock<Mutex<CloseFlow>> = OnceLock::new();
fn close_flow() -> &'static Mutex<CloseFlow> { CLOSE_FLOW.get_or_init(|| Mutex::new(CloseFlow::default())) }

fn snapshot(flow: &CloseFlow) -> AppCloseState {
    let mut state = flow.state.clone();
    state.elapsed_ms = flow.started.map_or(0, |started| started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64);
    state
}

pub(crate) fn is_complete() -> bool { close_flow().lock().unwrap_or_else(|e| e.into_inner()).complete }
pub(crate) fn is_closing() -> bool { matches!(close_flow().lock().unwrap_or_else(|e| e.into_inner()).state.status, "saving" | "error") }

fn emit(app: &tauri::AppHandle, state: &AppCloseState) { let _ = app.emit("app-close-state", state); }

/// Only asks. No cancellation, service lease change or log close is performed.
pub(crate) fn request_close(app: &tauri::AppHandle, label: Option<&str>, exit_code: i32) {
    let label = label.filter(|label| matches!(*label, "main" | "start")).map(str::to_owned).unwrap_or_else(|| {
        ["main", "start"].into_iter().find(|label| app.get_webview_window(label)
            .is_some_and(|window| window.is_visible().unwrap_or(false))).unwrap_or("main").to_owned()
    });
    let state = {
        let mut flow = close_flow().lock().unwrap_or_else(|e| e.into_inner());
        if flow.complete { return; }
        flow.request(label, exit_code);
        snapshot(&flow)
    };
    emit(app, &state);
}

#[tauri::command]
pub(crate) fn get_app_close_state() -> AppCloseState {
    snapshot(&close_flow().lock().unwrap_or_else(|e| e.into_inner()))
}

#[tauri::command]
pub(crate) fn cancel_app_close(app: tauri::AppHandle, request_id: Option<String>) -> Result<AppCloseState, String> {
    let state = {
        let mut flow = close_flow().lock().map_err(|_| "关闭状态不可用")?;
        flow.cancel(request_id.as_deref())?;
        snapshot(&flow)
    };
    emit(&app, &state);
    Ok(state)
}

#[tauri::command]
pub(crate) fn confirm_app_close(app: tauri::AppHandle, request_id: Option<String>) -> Result<AppCloseState, String> {
    let state = {
        let mut flow = close_flow().lock().map_err(|_| "关闭状态不可用")?;
        if !flow.confirm(request_id.as_deref())? { return Ok(snapshot(&flow)); }
        snapshot(&flow)
    };
    emit(&app, &state);
    tauri::async_runtime::spawn(async move {
        let worker_app = app.clone();
        let worker = tauri::async_runtime::spawn(async move { finish_close(&worker_app).await });
        let mut worker = worker;
        let mut heartbeat = tokio::time::interval(Duration::from_millis(500));
        let result = loop {
            tokio::select! {
                result = &mut worker => break result.unwrap_or_else(|error| Err(format!("保存任务异常结束：{error}"))),
                _ = heartbeat.tick() => {
                    let state = {
                        let mut flow = close_flow().lock().unwrap_or_else(|e| e.into_inner());
                        flow.state.revision += 1;
                        snapshot(&flow)
                    };
                    emit(&app, &state);
                }
            }
        };
        let state = {
            let mut flow = close_flow().lock().unwrap_or_else(|e| e.into_inner());
            flow.state.revision += 1;
            match &result {
                Ok(()) => { flow.complete = true; flow.state.stage = "done"; flow.state.completed_steps = 3; }
                Err(error) => { flow.state.status = "error"; flow.state.error = Some(error.clone()); }
            }
            snapshot(&flow)
        };
        emit(&app, &state);
        if result.is_ok() {
            let code = close_flow().lock().unwrap_or_else(|e| e.into_inner()).exit_code;
            app.exit(code);
        }
    });
    Ok(state)
}

fn advance(app: &tauri::AppHandle, completed_steps: u8, stage: &'static str) {
    let state = {
        let mut flow = close_flow().lock().unwrap_or_else(|e| e.into_inner());
        flow.state.completed_steps = completed_steps; flow.state.stage = stage; flow.state.revision += 1;
        snapshot(&flow)
    };
    emit(app, &state);
}

async fn finish_close(app: &tauri::AppHandle) -> Result<(), String> {
    let completed = get_app_close_state().completed_steps;
    if completed < 1 {
        let state = app.state::<crate::app_state::AppState>();
        // Stop agent producers while download checkpoint cancellation drains.
        // Neither future waits for the other's independent IO before starting.
        tokio::try_join!(crate::commands::agent::stop_agent_bridge(),
            stop_local_downloads(&state))?;
        advance(app, 1, "runtime");
    }
    if completed < 2 {
        stop_runtime(app.clone())?.wait_finished().await?;
        advance(app, 2, "diagnostics");
    }
    let logger = crate::observability::global().map_err(|error| error.to_string())?;
    close_diagnostics(logger).wait_finished().await
}

pub(crate) struct Completion {
    result: OnceLock<Result<(), String>>,
    ready: tokio::sync::Notify,
}

impl Completion {
    fn new() -> Self { Self { result: OnceLock::new(), ready: tokio::sync::Notify::new() } }

    fn complete(&self, result: Result<(), String>) {
        let _ = self.result.set(result);
        // Only one close request waits at a time. notify_one retains a permit
        // if completion races between checking the result and polling notified.
        self.ready.notify_one();
    }

    pub(crate) async fn wait_finished(&self) -> Result<(), String> {
        loop {
            let notified = self.ready.notified();
            if let Some(result) = self.result.get() { return result.clone(); }
            notified.await;
        }
    }

    #[cfg(test)]
    pub(crate) async fn wait(&self, budget: Duration) -> Result<(), String> {
        let deadline = tokio::time::Instant::now() + budget;
        loop {
            // Register before reading the result to avoid missing completion.
            let notified = self.ready.notified();
            if let Some(result) = self.result.get() { return result.clone(); }
            tokio::time::timeout_at(deadline, notified).await
                .map_err(|_| "关闭收尾仍在后台进行，窗口保持响应；请稍后再次关闭".to_string())?;
        }
    }
}

/// Desktop close only; stopping a service does not cancel local downloads.
pub(crate) async fn stop_local_downloads(state: &crate::app_state::AppState) -> Result<(), String> {
    stop_local_downloads_with_budget(state, Duration::from_secs(30)).await
}

async fn stop_local_downloads_with_budget(state: &crate::app_state::AppState, budget: Duration) -> Result<(), String> {
    use std::sync::atomic::Ordering;
    let jobs = {
        let jobs = state.jobs.lock().map_err(|_| "本机下载任务列表不可用")?;
        jobs.values().map(|job| (Arc::clone(&job.snapshot), Arc::clone(&job.cancel), Arc::clone(&job.pause))).collect::<Vec<_>>()
    };
    for (snapshot, cancel, pause) in &jobs {
        let mut snap = snapshot.lock().map_err(|_| "本机下载任务状态不可用")?;
        if matches!(snap.state.as_str(), "queued" | "running" | "pausing" | "paused" | "cancelling") {
            let now = chrono::Utc::now().timestamp_millis();
            snap.state = "cancelling".into();
            snap.cancelling_started_at_millis.get_or_insert(now);
            snap.last_cancel_check_millis = Some(now);
            cancel.store(true, Ordering::SeqCst);
            drop(snap);
            pause.wake();
        }
    }
    let finished = async {
        loop {
            let mut active = false;
            for (snapshot, _, _) in &jobs {
                let snap = snapshot.lock().map_err(|_| "本机下载任务状态不可用")?;
                if !matches!(snap.state.as_str(), "completed" | "failed" | "cancelled") { active = true; }
            }
            if !active { return Ok(()); }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    };
    tokio::time::timeout(budget, finished).await
        .map_err(|_| "本机下载尚未完成取消和保存检查点；窗口保持响应，请稍后重试关闭".to_string())?
}

static LOG_CLOSE: Mutex<Option<Arc<Completion>>> = Mutex::new(None);
static RUNTIME_CLOSE: Mutex<Option<Arc<Completion>>> = Mutex::new(None);

pub(crate) fn stop_runtime(app: tauri::AppHandle) -> Result<Arc<Completion>, String> {
    use tauri::Manager;
    let mut current = RUNTIME_CLOSE.lock().map_err(|_| "后台关闭状态不可用")?;
    // A wait timeout leaves the same cleanup task and owned handles intact.
    // Completed failures may be retried; in-progress work is never duplicated.
    if let Some(completion) = current.as_ref() {
        if !matches!(completion.result.get(), Some(Err(_))) { return Ok(Arc::clone(completion)); }
    }
    let completion = Arc::new(Completion::new());
    let result = Arc::clone(&completion);
    tauri::async_runtime::spawn(async move {
        // Supervise the task as well: a panic must produce an actionable close
        // result rather than leave all later close requests waiting forever.
        let worker = tauri::async_runtime::spawn(async move {
            crate::runtime::service_supervisor::stop_owned_runtime(
                &app.state::<crate::app_state::AppState>(), &app.state::<crate::app_state::MetadataState>(), true).await.map(|_| ())
        });
        result.complete(worker.await.unwrap_or_else(|error| Err(format!("后台关闭任务异常结束：{error}"))));
    });
    *current = Some(Arc::clone(&completion));
    Ok(completion)
}

pub(crate) fn close_diagnostics(logger: Arc<crate::observability::RuntimeLogger>) -> Arc<Completion> {
    let mut current = LOG_CLOSE.lock().unwrap_or_else(|error| error.into_inner());
    if let Some(completion) = current.as_ref() {
        if !matches!(completion.result.get(), Some(Err(_))) { return Arc::clone(completion); }
    }
    let completion = Arc::new(Completion::new());
    let result = Arc::clone(&completion);
    if let Err(error) = std::thread::Builder::new().name("panoon-desktop-log-close".into()).spawn(move || {
        let closed = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| logger.close_for_desktop()))
            .map_err(|_| "诊断收尾线程异常结束；运行状态保留待下次恢复".to_string())
            .and_then(|result| result.map_err(|error| error.to_string()));
        result.complete(closed);
    }) { completion.complete(Err(format!("无法开始诊断收尾：{error}"))); }
    *current = Some(Arc::clone(&completion));
    completion
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn confirmation_can_cancel_without_starting_save_and_stale_requests_cannot_confirm() {
        let mut flow = CloseFlow::default();
        flow.request("start".into(), 0);
        let original = flow.state.request_id.clone();
        assert_eq!(flow.state.status, "confirming");
        assert!(flow.started.is_none());
        assert_eq!(flow.state.completed_steps, 0);
        flow.cancel(Some(&original)).unwrap();
        flow.request("main".into(), 0);
        assert_ne!(flow.state.request_id, original);
        assert!(flow.confirm(Some(&original)).is_err());
        assert_eq!(flow.state.status, "confirming");
    }

    #[test]
    fn duplicate_confirmation_is_idempotent_and_save_errors_retry_only_unfinished_steps() {
        let mut flow = CloseFlow::default();
        flow.request("main".into(), 0);
        assert!(flow.confirm(None).unwrap());
        let revision = flow.state.revision;
        assert!(!flow.confirm(None).unwrap());
        assert_eq!(flow.state.revision, revision);
        assert!(flow.cancel(None).is_err());
        flow.state.completed_steps = 2;
        flow.state.stage = "diagnostics"; flow.state.status = "error";
        flow.state.error = Some("save-failed".into());
        assert!(flow.cancel(None).is_err());
        assert!(flow.confirm(None).unwrap());
        assert_eq!(flow.state.stage, "diagnostics");
        assert_eq!(flow.state.completed_steps, 2);
        assert!(flow.state.error.is_none());
    }

    fn local_job(state: &crate::app_state::AppState, id: &str, status: &str) -> (crate::core::SharedSnapshot, Arc<std::sync::atomic::AtomicBool>) {
        let snapshot = Arc::new(Mutex::new(crate::core::JobSnapshot::new(id.into(), 2, "unused".into())));
        snapshot.lock().unwrap().state = status.into();
        let cancel = Arc::new(std::sync::atomic::AtomicBool::new(false));
        state.jobs.lock().unwrap().insert(id.into(), crate::app_state::JobHandle {
            snapshot: Arc::clone(&snapshot), cancel: Arc::clone(&cancel),
            pause: Arc::new(crate::core::DownloadPauseGate::default()),
        });
        (snapshot, cancel)
    }

    #[tokio::test]
    async fn local_close_waits_for_cancelled_paused_job_and_preserves_terminal_jobs() {
        use std::sync::atomic::Ordering;
        let state = crate::app_state::AppState::default();
        let (paused, cancel) = local_job(&state, "paused-job", "paused");
        let (done, done_cancel) = local_job(&state, "completed-job", "completed");
        let mut close = Box::pin(stop_local_downloads_with_budget(&state, Duration::from_millis(200)));
        assert!(tokio::time::timeout(Duration::from_millis(2), &mut close).await.is_err());
        assert!(cancel.load(Ordering::SeqCst));
        assert_eq!(paused.lock().unwrap().state, "cancelling");
        assert!(!done_cancel.load(Ordering::SeqCst));
        assert_eq!(done.lock().unwrap().state, "completed");
        // Actual JPEG/checkpoint ordering is covered in the pipeline test.
        paused.lock().unwrap().state = "cancelled".into();
        close.await.unwrap();
    }

    #[tokio::test]
    async fn local_close_timeout_keeps_task_state_and_native_work_responsive() {
        let state = crate::app_state::AppState::default();
        let (snapshot, cancel) = local_job(&state, "running-job", "running");
        let heartbeat = tokio::spawn(async { tokio::time::sleep(Duration::from_millis(1)).await; true });
        assert!(stop_local_downloads_with_budget(&state, Duration::from_millis(5)).await.is_err());
        assert!(heartbeat.await.unwrap());
        assert!(cancel.load(std::sync::atomic::Ordering::SeqCst));
        assert_eq!(snapshot.lock().unwrap().state, "cancelling");
        assert!(state.jobs.lock().unwrap().contains_key("running-job"));
        snapshot.lock().unwrap().state = "cancelled".into();
        stop_local_downloads_with_budget(&state, Duration::from_millis(5)).await.unwrap();
    }

    #[tokio::test]
    async fn slow_completion_times_out_without_blocking_other_work_or_losing_result() {
        let completion = Arc::new(Completion::new());
        let worker = Arc::clone(&completion);
        let heartbeat = tokio::spawn(async { tokio::time::sleep(Duration::from_millis(1)).await; true });
        assert!(completion.wait(Duration::from_millis(5)).await.is_err());
        assert!(heartbeat.await.unwrap());
        worker.complete(Ok(()));
        completion.wait(Duration::from_millis(5)).await.unwrap();
        completion.wait(Duration::from_millis(5)).await.unwrap();
    }

    #[tokio::test]
    async fn same_background_completion_finishes_after_a_feedback_deadline() {
        let completion = Arc::new(Completion::new());
        assert!(completion.wait(Duration::from_millis(1)).await.is_err());
        let work = Arc::clone(&completion);
        let worker = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(2)).await;
            work.complete(Ok(()));
        });
        // No new cleanup operation or second close request is needed.
        tokio::time::timeout(Duration::from_millis(100), completion.wait_finished()).await.unwrap().unwrap();
        worker.await.unwrap();
    }

    #[tokio::test]
    async fn completion_before_wait_and_failure_remain_available_for_retries() {
        let completion = Completion::new();
        completion.complete(Err("diagnostics unavailable".into()));
        assert_eq!(completion.wait(Duration::from_millis(5)).await.unwrap_err(), "diagnostics unavailable");
        assert_eq!(completion.wait(Duration::from_millis(5)).await.unwrap_err(), "diagnostics unavailable");
    }
}
