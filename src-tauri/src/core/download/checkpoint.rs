//! Checkpoint identity and persistence: run hashes, resumable discovery,
//! and periodic checkpoint writes for interrupted downloads.

use super::*;

pub fn checkpoint_input_hash(config: &JobConfig, panoids: &[String]) -> String {
    let mut hash = 0xcbf29ce484222325u64;
    if config.source_size_mode == "auto" {
        fnv_update(&mut hash, b"source-size-auto");
    }
    if config.provider == "mapillary" {
        fnv_update(&mut hash, b"mapillary");
        fnv_update(&mut hash, config.mapillary.image_size.as_bytes());
        fnv_update(&mut hash, serde_json::to_string(&config.mapillary.bbox).unwrap().as_bytes());
    }
    for value in [
        config.zoom.to_string(),
        config
            .resize_width
            .map(|value| value.to_string())
            .unwrap_or_default(),
        config
            .resize_height
            .map(|value| value.to_string())
            .unwrap_or_default(),
        config.jpeg_quality.to_string(),
        config.naming_template.clone(),
    ] {
        fnv_update(&mut hash, value.as_bytes());
        fnv_update(&mut hash, b"\0");
    }
    for panoid in panoids.iter().filter(|_| config.provider != "mapillary" || config.mapillary.bbox.is_none()) {
        fnv_update(&mut hash, panoid.as_bytes());
        fnv_update(&mut hash, b"\n");
    }
    format!("panoon-fnv64-{hash:016x}")
}

fn fnv_update(hash: &mut u64, bytes: &[u8]) {
    for byte in bytes {
        *hash ^= u64::from(*byte);
        *hash = hash.wrapping_mul(0x100000001b3);
    }
}

fn checkpoint_tasks_dir(output_dir: &Path) -> PathBuf {
    output_dir.join(".panoon").join("tasks")
}

pub(crate) fn checkpoint_path(output_dir: &Path, job_id: &str) -> PathBuf {
    checkpoint_tasks_dir(output_dir).join(format!("{job_id}.checkpoint.json"))
}

pub(crate) fn find_resumable_checkpoint(
    output_dir: &Path,
    input_hash: &str,
) -> Option<DownloadCheckpointSummary> {
    let tasks_dir = checkpoint_tasks_dir(output_dir);
    let entries = fs::read_dir(tasks_dir).ok()?;
    entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if path.extension().and_then(|value| value.to_str()) != Some("json") {
                return None;
            }
            let text = fs::read_to_string(&path).ok()?;
            let checkpoint = serde_json::from_str::<DownloadCheckpoint>(&text).ok()?;
            if checkpoint.input_hash != input_hash || checkpoint.task_type != "image-download" {
                return None;
            }
            if matches!(checkpoint.state.as_str(), "completed") {
                return None;
            }
            Some(checkpoint_summary(checkpoint, path))
        })
        .max_by_key(|summary| summary.updated_at_millis)
}

fn checkpoint_summary(checkpoint: DownloadCheckpoint, path: PathBuf) -> DownloadCheckpointSummary {
    let completed = checkpoint.completed.len();
    let skipped_existing = checkpoint.skipped_existing.len();
    DownloadCheckpointSummary {
        job_id: checkpoint.job_id,
        state: checkpoint.state,
        checkpoint_path: path.to_string_lossy().to_string(),
        updated_at_millis: checkpoint.updated_at_millis,
        total: checkpoint.total,
        completed,
        skipped_existing,
        failed: checkpoint.failed.len(),
        unfinished: checkpoint
            .total
            .saturating_sub(completed + skipped_existing),
    }
}

pub(crate) fn write_download_checkpoint(
    context: &CheckpointContext,
    rows: &[ManifestRow],
    state: &str,
    stage: &str,
    manifest_path: Option<&Path>,
    run_summary_path: Option<&Path>,
    failed_list_path: Option<&Path>,
    failed_retry_path: Option<&Path>,
) -> Result<()> {
    fs::create_dir_all(context.path.parent().unwrap_or_else(|| Path::new(".")))?;
    let mut completed = Vec::new();
    let mut skipped_existing = Vec::new();
    let mut failed = Vec::new();
    for row in rows {
        match row.status.as_str() {
            "success" => completed.push(row.panoid.clone()),
            "exists" => skipped_existing.push(row.panoid.clone()),
            "failed" | "no_metadata" | "no_streetview" => {
                failed.push(DownloadCheckpointFailure {
                    id: row.panoid.clone(),
                    category: if row.failure_category.is_empty() {
                        row.status.clone()
                    } else {
                        row.failure_category.clone()
                    },
                    message: row.error.clone(),
                    attempts: 1,
                });
            }
            _ => {}
        }
    }
    let checkpoint = DownloadCheckpoint {
        schema_version: 2,
        job_id: context.job_id.clone(),
        task_type: "image-download".to_string(),
        state: state.to_string(),
        stage: stage.to_string(),
        stage_progress: stage_progress_from_rows(context.panoids.len(), rows, stage),
        created_at_millis: context.created_at_millis,
        updated_at_millis: Utc::now().timestamp_millis(),
        input_hash: context.input_hash.clone(),
        total: context.panoids.len(),
        config: context.config.clone(),
        completed,
        skipped_existing,
        failed,
        outputs: DownloadCheckpointOutputs {
            manifest_path: manifest_path.map(|path| path.to_string_lossy().to_string()),
            run_summary_path: run_summary_path.map(|path| path.to_string_lossy().to_string()),
            failed_list_path: failed_list_path.map(|path| path.to_string_lossy().to_string()),
            failed_retry_path: failed_retry_path.map(|path| path.to_string_lossy().to_string()),
            area_metadata_path: None,
        },
    };
    write_atomic_output(&context.path, |file| {
        serde_json::to_writer_pretty(file, &checkpoint)?;
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::test_support::{temp_dir, write_test_jpeg};

    #[test]
    fn preflight_uses_checkpoint_without_scanning_unindexed_files() {
        let output = temp_dir("checkpoint-preflight");
        let panoid = "XoqMpBltkgKHqLEhej0Rsg";
        write_test_jpeg(
            &output.join("35.68123600,139.76712500_2024-08_XoqMpBltkgKHqLEhej0Rsg_d180_z3.jpg"),
            128,
            64,
            false,
        );
        let config = JobConfig {
            inline_panoids: format!("{panoid}\n"),
            output_dir: output.to_string_lossy().to_string(),
            ..JobConfig::default()
        };
        let panoids = vec![panoid.to_string()];
        let context = CheckpointContext {
            path: checkpoint_path(&output, "job-checkpoint"),
            job_id: "job-checkpoint".to_string(),
            config: config.clone(),
            input_hash: checkpoint_input_hash(&config, &panoids),
            panoids: panoids.clone(),
            created_at_millis: Utc::now().timestamp_millis(),
            last_written_completed: Mutex::new((0, Instant::now())),
        };
        write_download_checkpoint(
            &context,
            &[ManifestRow::status_only(panoid, "exists", config.zoom, "")],
            "cancelled",
            "done",
            None,
            None,
            None,
            None,
        )
        .unwrap();

        let parsed = crate::core::ParseResult { count: 1, duplicate_count: 0, invalid_count: 0,
            sample: panoids.clone(), panoids, invalid_lines: Vec::new() };
        let report = preflight_config(&config, &parsed);
        assert_eq!(report.existing_matching_count, 0);
        let checkpoint = report.resumable_checkpoint.unwrap();
        assert_eq!(checkpoint.job_id, "job-checkpoint");
        assert_eq!(checkpoint.skipped_existing, 1);
        assert_eq!(checkpoint.unfinished, 0);
        let _ = fs::remove_dir_all(output);
    }
}
