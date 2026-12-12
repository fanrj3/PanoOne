//! Job progress bookkeeping: stage definitions, per-stage counters, and the
//! run accumulator used by the download pipeline.

use super::*;

pub(crate) fn initial_stage_progress(total: usize) -> Vec<JobStageProgress> {
    DOWNLOAD_STAGES
        .iter()
        .map(|(key, label)| JobStageProgress {
            key: (*key).to_string(),
            label: (*label).to_string(),
            total: if *key == "preflight" || *key == "done" {
                1
            } else {
                total
            },
            completed: 0,
            failed: 0,
            state: if *key == "preflight" {
                "active".to_string()
            } else {
                "pending".to_string()
            },
        })
        .collect()
}

pub(crate) fn stage_for_status(status: &str, error: &str) -> String {
    match status {
        "success" | "exists" => "done".to_string(),
        "no_metadata" | "no_streetview" => "metadata".to_string(),
        "cancelled" => "done".to_string(),
        "failed" if error.to_ascii_lowercase().contains("tile") => "tiles".to_string(),
        "failed" if error.to_ascii_lowercase().contains("metadata") => "metadata".to_string(),
        "failed" if error.to_ascii_lowercase().contains("integrity") => "write".to_string(),
        "failed" if !error.is_empty() => "write".to_string(),
        "failed" => "metadata".to_string(),
        _ => "done".to_string(),
    }
}

pub(crate) fn default_download_stage() -> String {
    "preflight".to_string()
}

pub(crate) fn failure_stage_for_status(status: &str, error: &str) -> String {
    match status {
        "success" | "exists" | "cancelled" => String::new(),
        _ => stage_for_status(status, error),
    }
}

pub(crate) fn failure_category_for_status(status: &str, error: &str) -> String {
    match status {
        "success" | "exists" | "cancelled" => String::new(),
        "no_metadata" => "no_metadata".to_string(),
        "no_streetview" => "no_streetview".to_string(),
        "failed" if error.to_ascii_lowercase().contains("tile") => "tile_error".to_string(),
        "failed" if error.to_ascii_lowercase().contains("metadata") => "metadata_error".to_string(),
        "failed" if error.to_ascii_lowercase().contains("integrity") => {
            "integrity_error".to_string()
        }
        "failed" => "download_error".to_string(),
        other => other.to_string(),
    }
}

pub(crate) fn stage_progress_from_rows(
    total: usize,
    rows: &[ManifestRow],
    active_stage: &str,
) -> Vec<JobStageProgress> {
    let mut stages = initial_stage_progress(total);
    if let Some(preflight) = stages.iter_mut().find(|stage| stage.key == "preflight") {
        preflight.completed = 1;
    }
    for row in rows {
        apply_row_to_stages(&mut stages, row);
    }
    update_stage_states(&mut stages, active_stage);
    stages
}

pub(crate) fn apply_row_to_stages(stages: &mut [JobStageProgress], row: &ManifestRow) {
    match row.status.as_str() {
        "success" => {
            complete_stage(stages, "metadata");
            complete_stage(stages, "tiles");
            complete_stage(stages, "write");
        }
        "exists" => {
            complete_stage(stages, "metadata");
            complete_stage(stages, "write");
        }
        "no_metadata" | "no_streetview" => fail_stage(stages, "metadata"),
        "failed" => fail_stage(stages, row.failure_stage.as_str()),
        "cancelled" => {}
        _ => fail_stage(stages, "write"),
    }
}

pub(crate) fn update_stage_states(stages: &mut [JobStageProgress], active_stage: &str) {
    for stage in stages.iter_mut() {
        stage.state = if stage.failed > 0 {
            "failed".to_string()
        } else if stage.completed >= stage.total {
            "completed".to_string()
        } else if stage.key == active_stage {
            "active".to_string()
        } else if stage.completed > 0 {
            "active".to_string()
        } else {
            "pending".to_string()
        };
    }
    if matches!(active_stage, "done" | "completed") {
        for stage in stages.iter_mut() {
            if stage.failed == 0 && stage.completed >= stage.total {
                stage.state = "completed".to_string();
            }
        }
        if let Some(done) = stages.iter_mut().find(|stage| stage.key == "done") {
            done.completed = 1;
            done.state = "completed".to_string();
        }
    }
}

fn complete_stage(stages: &mut [JobStageProgress], key: &str) {
    if let Some(stage) = stages.iter_mut().find(|stage| stage.key == key) {
        stage.completed = (stage.completed + 1).min(stage.total);
    }
}

fn fail_stage(stages: &mut [JobStageProgress], key: &str) {
    let key = if key.is_empty() { "write" } else { key };
    if let Some(stage) = stages.iter_mut().find(|stage| stage.key == key) {
        stage.failed = (stage.failed + 1).min(stage.total);
    }
}

#[derive(Default)]
pub(crate) struct RunAccumulator {
    pub(crate) rows: Vec<ManifestRow>,
    pub(crate) stage_progress: Vec<JobStageProgress>,
    pub(crate) recent_errors: VecDeque<String>,
    pub(crate) index: Option<Arc<DownloadIndex>>,
}

pub(crate) struct CheckpointContext {
    pub(crate) path: PathBuf,
    pub(crate) job_id: String,
    pub(crate) config: JobConfig,
    pub(crate) input_hash: String,
    pub(crate) panoids: Vec<String>,
    pub(crate) created_at_millis: i64,
    pub(crate) last_written_completed: Mutex<(usize, Instant)>,
}

impl CheckpointContext {
    pub(crate) fn should_write(&self, completed: usize, force: bool) -> bool {
        if force {
            *self.last_written_completed.lock().unwrap() = (completed, Instant::now());
            return true;
        }
        let mut last = self.last_written_completed.lock().unwrap();
        if completed == 0
            || completed.saturating_sub(last.0) < 10
            || last.1.elapsed() < Duration::from_secs(5)
        {
            return false;
        }
        *last = (completed, Instant::now());
        true
    }
}
