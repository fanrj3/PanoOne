//! Pause stops admission and lets admitted image and writer work finish.
use super::*;

type CheckpointCallback = Arc<dyn Fn() -> std::result::Result<(), String> + Send + Sync>;

#[derive(Default)]
struct PauseState {
    requested: bool,
    active: usize,
    closed: bool,
    failure: Option<String>,
    checkpoint: Option<CheckpointCallback>,
}

#[derive(Default)]
pub struct DownloadPauseGate {
    state: Mutex<PauseState>,
    changed: tokio::sync::Notify,
}

pub(super) struct DownloadPausePermit {
    gate: Arc<DownloadPauseGate>,
    snapshot: SharedSnapshot,
}

impl DownloadPauseGate {
    pub fn request_paused(&self, paused: bool, snapshot: &SharedSnapshot) -> std::result::Result<JobSnapshot, String> {
        let mut state = self.state.lock().map_err(|_| "下载暂停状态不可用")?;
        if let Some(error) = &state.failure { return Err(error.clone()); }
        if state.closed { return Err("任务正在保存最终结果，无法更改暂停状态".into()); }
        {
            let mut snap = snapshot.lock().map_err(|_| "下载任务状态不可用")?;
            if !matches!(snap.state.as_str(), "queued" | "running" | "pausing" | "paused") {
                return Err("任务已结束或正在取消，无法更改暂停状态".into());
            }
            let was_paused = state.requested;
            state.requested = paused;
            snap.state = if paused { if state.active == 0 { "paused" } else { "pausing" } } else { "running" }.into();
            if paused && state.active == 0 {
                snap.bytes_per_second = 0.0;
                snap.images_per_minute = 0.0;
            } else if !paused && was_paused {
                let now = Utc::now().timestamp_millis();
                let bytes = snap.bytes_written;
                let completed = snap.run_success;
                snap.speed_samples = VecDeque::from([(now, bytes)]);
                snap.image_samples = VecDeque::from([(now, completed)]);
                snap.bytes_per_second = 0.0;
                snap.images_per_minute = 0.0;
            }
        }
        // Serialized with admission/resume, so a paused checkpoint cannot
        // overwrite work admitted after resume.
        if paused && state.active == 0 {
            if let Some(checkpoint) = &state.checkpoint { checkpoint()?; }
        }
        let result = snapshot.lock().map_err(|_| "下载任务状态不可用")?.clone();
        drop(state);
        self.changed.notify_waiters();
        Ok(result)
    }

    pub(super) fn begin(&self, snapshot: &SharedSnapshot) {
        let state = self.state.lock().unwrap();
        let mut snap = snapshot.lock().unwrap();
        if matches!(snap.state.as_str(), "queued" | "running" | "paused" | "pausing") {
            snap.state = if state.requested { "paused" } else { "running" }.into();
        }
    }

    pub(super) async fn acquire(self: &Arc<Self>, snapshot: &SharedSnapshot, cancel: &AtomicBool) -> Result<DownloadPausePermit> {
        loop {
            let notified = self.changed.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if cancel.load(Ordering::SeqCst) { return Err(anyhow!("cancelled")); }
            {
                let mut state = self.state.lock().unwrap();
                if let Some(error) = &state.failure { return Err(anyhow!(error.clone())); }
                if state.closed { return Err(anyhow!("下载任务已停止接收新图片")); }
                if !state.requested {
                    state.active += 1;
                    return Ok(DownloadPausePermit { gate: Arc::clone(self), snapshot: Arc::clone(snapshot) });
                }
            }
            // Shutdown can cancel without a desktop command. Polling also
            // wakes a fully paused job in that case.
            tokio::select! {
                _ = &mut notified => {},
                _ = sleep(Duration::from_millis(25)) => {},
            }
        }
    }

    pub(super) fn attach_checkpoint(&self, checkpoint: CheckpointCallback) {
        self.state.lock().unwrap().checkpoint = Some(checkpoint);
    }

    pub fn wake(&self) { self.changed.notify_waiters(); }

    pub(super) fn fail(&self, error: String) {
        let mut state = self.state.lock().unwrap();
        state.closed = true;
        state.failure = Some(error);
        state.checkpoint = None;
        drop(state);
        self.changed.notify_waiters();
    }

    pub(super) fn finish(&self) {
        let mut state = self.state.lock().unwrap();
        state.closed = true;
        state.checkpoint = None;
    }

    fn release(&self, snapshot: &SharedSnapshot) {
        let mut state = self.state.lock().unwrap();
        state.active = state.active.saturating_sub(1);
        if state.requested && state.active == 0 && !state.closed {
            let paused = {
                let mut snap = snapshot.lock().unwrap();
                if matches!(snap.state.as_str(), "running" | "pausing" | "paused") {
                    snap.state = "paused".into();
                    snap.bytes_per_second = 0.0;
                    snap.images_per_minute = 0.0;
                    true
                } else { false }
            };
            if paused {
                if let Some(checkpoint) = &state.checkpoint {
                    if let Err(error) = checkpoint() {
                        let mut snap = snapshot.lock().unwrap();
                        snap.recent_errors.push(format!("暂停成功，但无法保存检查点：{error}"));
                        if snap.recent_errors.len() > 8 { snap.recent_errors.remove(0); }
                    }
                }
            }
        }
        drop(state);
        self.changed.notify_waiters();
    }
}

impl Drop for DownloadPausePermit {
    fn drop(&mut self) { self.gate.release(&self.snapshot); }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (Arc<DownloadPauseGate>, SharedSnapshot, Arc<AtomicBool>) {
        let snapshot = Arc::new(Mutex::new(JobSnapshot::new("same-job".into(), 3, "unused".into())));
        let gate = Arc::new(DownloadPauseGate::default());
        gate.begin(&snapshot);
        (gate, snapshot, Arc::new(AtomicBool::new(false)))
    }

    #[tokio::test]
    async fn pause_drains_admitted_work_and_resume_keeps_the_job() {
        let (gate, snapshot, cancel) = fixture();
        let first = gate.acquire(&snapshot, &cancel).await.unwrap();
        let second = gate.acquire(&snapshot, &cancel).await.unwrap();
        assert_eq!(gate.request_paused(true, &snapshot).unwrap().state, "pausing");
        let mut blocked = Box::pin(gate.acquire(&snapshot, &cancel));
        assert!(tokio::time::timeout(Duration::from_millis(5), &mut blocked).await.is_err());
        drop(first);
        assert_eq!(snapshot.lock().unwrap().state, "pausing");
        drop(second);
        assert_eq!(snapshot.lock().unwrap().state, "paused");
        assert!(tokio::time::timeout(Duration::from_millis(5), &mut blocked).await.is_err());
        let resumed = gate.request_paused(false, &snapshot).unwrap();
        assert_eq!(resumed.id, "same-job");
        assert_eq!(resumed.state, "running");
        let permit = tokio::time::timeout(Duration::from_millis(100), blocked).await.unwrap().unwrap();
        drop(permit);
    }

    #[tokio::test]
    async fn cancelled_paused_job_wakes_without_a_resume() {
        let (gate, snapshot, cancel) = fixture();
        gate.request_paused(true, &snapshot).unwrap();
        let mut blocked = Box::pin(gate.acquire(&snapshot, &cancel));
        assert!(tokio::time::timeout(Duration::from_millis(5), &mut blocked).await.is_err());
        cancel.store(true, Ordering::SeqCst);
        let result = tokio::time::timeout(Duration::from_millis(100), blocked).await.unwrap();
        assert_eq!(result.err().unwrap().to_string(), "cancelled");
    }

    #[tokio::test]
    async fn writer_failure_wakes_already_paused_admission() {
        let (gate, snapshot, cancel) = fixture();
        gate.request_paused(true, &snapshot).unwrap();
        let mut blocked = Box::pin(gate.acquire(&snapshot, &cancel));
        assert!(tokio::time::timeout(Duration::from_millis(5), &mut blocked).await.is_err());
        gate.fail("synthetic writer failed".into());
        let result = tokio::time::timeout(Duration::from_millis(100), blocked).await.unwrap();
        assert_eq!(result.err().unwrap().to_string(), "synthetic writer failed");
        assert!(gate.request_paused(false, &snapshot).is_err());
    }

    #[tokio::test]
    async fn finalizing_prevents_late_pause_and_checkpoint_overwrite() {
        let (gate, snapshot, _) = fixture();
        let writes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counted = Arc::clone(&writes);
        gate.attach_checkpoint(Arc::new(move || { counted.fetch_add(1, Ordering::SeqCst); Ok(()) }));
        gate.request_paused(true, &snapshot).unwrap();
        assert_eq!(writes.load(Ordering::SeqCst), 1);
        gate.finish();
        assert!(gate.request_paused(true, &snapshot).is_err());
        assert!(gate.request_paused(false, &snapshot).is_err());
        assert_eq!(writes.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn terminal_or_cancelling_jobs_cannot_be_resumed() {
        let (gate, snapshot, cancel) = fixture();
        let permit = gate.acquire(&snapshot, &cancel).await.unwrap();
        gate.request_paused(true, &snapshot).unwrap();
        snapshot.lock().unwrap().state = "cancelling".into();
        drop(permit);
        assert_eq!(snapshot.lock().unwrap().state, "cancelling");
        assert!(gate.request_paused(false, &snapshot).is_err());
        snapshot.lock().unwrap().state = "completed".into();
        assert!(gate.request_paused(true, &snapshot).is_err());
    }
}
