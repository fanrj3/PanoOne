use super::*;
use serde::ser::SerializeSeq;
use sha2::{Digest, Sha256};
use std::io::Write;

pub struct IndexedResume {
    pub config: JobConfig,
    pub snapshot: JobSnapshot,
}

pub fn prepare_indexed_resume(config: JobConfig, job_id: Option<&str>) -> Result<IndexedResume> {
    let output = Path::new(&config.output_dir);
    if let Some(job) = DownloadIndex::find_job(output, &config, job_id)? {
        let mut restored = job.config;
        restored.output_dir = config.output_dir.clone();
        restored.workers = config.workers;
        restored.auto_workers = config.auto_workers;
        restored.metadata_retries = config.metadata_retries;
        restored.tile_retries = config.tile_retries;
        restored.request_timeout_secs = config.request_timeout_secs;
        restored.proxy_url = config.proxy_url;
        restored.no_proxy = config.no_proxy;
        restored.mapillary.access_token = config.mapillary.access_token;
        restored.diagnostics_context = config.diagnostics_context;
        let mut snapshot = JobSnapshot::new(job.job_id, job.summary.total, restored.output_dir.clone());
        restore_indexed_snapshot(&mut snapshot, &job.summary);
        snapshot.completed = snapshot.success + snapshot.exists;
        snapshot.restored_completed = snapshot.completed;
        snapshot.failed = 0;
        snapshot.no_metadata = 0;
        snapshot.no_streetview = 0;
        snapshot.queued = snapshot.total.saturating_sub(snapshot.completed);
        return Ok(IndexedResume { config: restored, snapshot });
    }
    let legacy = matching_legacy_checkpoints(output, &config, true)?;
    let checkpoint = legacy.into_iter()
        .filter(|saved| job_id.is_none_or(|id| saved.job_id == id))
        .filter(|saved| saved.state != "completed")
        .max_by_key(|saved| saved.updated_at_millis)
        .ok_or_else(|| anyhow!("没有找到所选任务的下载状态记录"))?;
    let mut saved = checkpoint.config;
    saved.output_dir = config.output_dir;
    saved.workers = config.workers;
    saved.auto_workers = config.auto_workers;
    saved.proxy_url = config.proxy_url;
    saved.no_proxy = config.no_proxy;
    saved.mapillary.access_token = config.mapillary.access_token;
    let snapshot = JobSnapshot::new(checkpoint.job_id, checkpoint.total, saved.output_dir.clone());
    Ok(IndexedResume { config: saved, snapshot })
}

pub(super) fn restore_indexed_snapshot(snapshot: &mut JobSnapshot, summary: &IndexedSummary) {
    snapshot.total = summary.total;
    snapshot.completed = summary.completed;
    snapshot.success = summary.success;
    snapshot.exists = summary.exists;
    snapshot.failed = summary.failed;
    snapshot.no_metadata = summary.no_metadata;
    snapshot.no_streetview = summary.no_streetview;
    snapshot.queued = summary.pending + summary.inflight;
    snapshot.restored_completed = summary.success + summary.exists;
    snapshot.run_completed = 0;
    snapshot.run_success = 0;
    snapshot.bytes_written = 0;
    snapshot.stage_progress = initial_stage_progress(summary.total);
    for stage in &mut snapshot.stage_progress {
        stage.completed = match stage.key.as_str() {
            "preflight" => 1,
            "metadata" | "write" => summary.success + summary.exists,
            "tiles" => summary.success,
            _ => 0,
        };
    }
    snapshot.speed_samples = VecDeque::from([(snapshot.started_at_millis, 0)]);
    snapshot.image_samples = VecDeque::from([(snapshot.started_at_millis, 0)]);
}

pub(super) fn indexed_download_inputs(index: Arc<DownloadIndex>, job_id: String,
    cancel: Arc<AtomicBool>, workers: usize,
) -> futures::stream::BoxStream<'static, Result<IndexedInput>> {
    let page_size = (workers * 2).clamp(16, 256);
    stream::try_unfold((index, job_id, cancel, -1_i64, VecDeque::<IndexedInput>::new()),
        move |(index, job_id, cancel, mut after, mut page)| async move {
            if cancel.load(Ordering::SeqCst) { return Ok(None); }
            if page.is_empty() {
                let reader = Arc::clone(&index);
                let task = job_id.clone();
                page = tokio::task::spawn_blocking(move || reader.pending_page(&task, after, page_size))
                    .await.context("下载队列读取线程异常结束")??.into();
            }
            let Some(input) = page.pop_front() else { return Ok(None); };
            after = input.ordinal;
            Ok(Some((input, (index, job_id, cancel, after, page))))
        }).boxed()
}

fn matching_legacy_checkpoints(output: &Path, config: &JobConfig, match_input: bool) -> Result<Vec<DownloadCheckpoint>> {
    let directory = output.join(".panoon/tasks");
    if !directory.try_exists()? { return Ok(Vec::new()); }
    let spec = download_spec_hash(config)?;
    let identity = download_input_identity(config)?;
    let mut values = Vec::new();
    for entry in std::fs::read_dir(directory)? {
        let entry = entry?;
        if !entry.file_type()?.is_file() || !entry.file_name().to_string_lossy().ends_with(".checkpoint.json") { continue; }
        let value: Value = serde_json::from_reader(std::fs::File::open(entry.path())?)?;
        if value["schemaVersion"] != 2 { continue; }
        let saved: DownloadCheckpoint = serde_json::from_value(value)?;
        if saved.task_type == "image-download" && download_spec_hash(&saved.config)? == spec
            && (!match_input || download_input_identity(&saved.config)? == identity) { values.push(saved); }
    }
    Ok(values)
}

pub(super) fn import_legacy_downloads(index: &DownloadIndex, _job_id: &str, config: &JobConfig, _panoids: &[String]) -> Result<()> {
    let output = Path::new(&config.output_dir);
    let migration = format!("legacy:{}", download_spec_hash(config)?);
    if index.migration(&migration)?.is_some_and(|record| record.state == "completed") { return Ok(()); }
    let manifest = output.join("download_manifest.csv");
    if !manifest.try_exists()? {
        let has_content = std::fs::read_dir(output)?.any(|entry| entry.map_or(true, |entry| entry.file_name() != ".panoon"));
        if !has_content { index.mark_coverage_complete()?; }
        index.save_migration(&migration, "completed", "0", 0)?;
        return Ok(());
    }
    let source = matching_legacy_checkpoints(output, config, false)?;
    let known = source.iter().flat_map(|saved| saved.completed.iter().map(move |id| (id.as_str(), &saved.config)))
        .collect::<HashMap<_, _>>();
    let previous = index.migration(&migration)?;
    let after = previous.as_ref().map(|entry| entry.cursor.parse::<usize>()).transpose()?.unwrap_or(0);
    let mut verified = previous.map_or(0, |entry| entry.verified);
    let mut reader = csv::Reader::from_path(&manifest)?;
    for (ordinal, row) in reader.deserialize::<ManifestRow>().enumerate() {
        let row = row?;
        if ordinal < after { continue; }
        index.import_legacy_result(&row)?;
        if row.status == "success" {
            if let Some(source_config) = known.get(row.panoid.as_str()) {
                let imported = index.import_verified_asset(&row, source_config)?;
                if imported.verified { verified += 1; }
            }
        }
        index.save_migration(&migration, "running", &(ordinal + 1).to_string(), verified)?;
    }
    index.save_migration(&migration, "completed", "0", verified)?;
    Ok(())
}

pub(super) struct IndexedOutputs {
    pub manifest_path: PathBuf,
    pub run_summary_path: PathBuf,
    pub failed_list_path: Option<PathBuf>,
    pub failed_retry_path: Option<PathBuf>,
}

pub(super) fn write_indexed_checkpoint(index: &DownloadIndex, context: &CheckpointContext,
    state: &str, stage: &str, outputs: Option<&IndexedOutputs>,
) -> Result<()> {
    let summary = index.summary(&context.job_id)?;
    std::fs::create_dir_all(context.path.parent().context("下载状态路径缺少目录")?)?;
    let value = serde_json::json!({"schemaVersion":3,"jobId":context.job_id,"taskType":"image-download",
        "state":state,"stage":stage,"createdAtMillis":context.created_at_millis,
        "updatedAtMillis":summary.updated_at_millis,"total":summary.total,"counts":summary,
        "indexPath":".panoon/downloads.sqlite","inputHash":context.input_hash,
        "config":context.config,
        "outputs":{"manifestPath":outputs.map(|paths| &paths.manifest_path),
            "runSummaryPath":outputs.map(|paths| &paths.run_summary_path),
            "failedListPath":outputs.and_then(|paths| paths.failed_list_path.as_ref()),
            "failedRetryPath":outputs.and_then(|paths| paths.failed_retry_path.as_ref())}});
    write_atomic_output(&context.path, |file| { serde_json::to_writer(file, &value)?; Ok(()) })
}

pub(super) fn write_indexed_outputs(index: &DownloadIndex, context: &CheckpointContext, state: &str) -> Result<IndexedOutputs> {
    let output = Path::new(&context.config.output_dir);
    let summary = index.summary(&context.job_id)?;
    let manifest_path = output.join("download_manifest.csv");
    write_atomic_output(&manifest_path, |file| {
        let mut writer = csv::Writer::from_writer(file);
        index.visit_output_rows(|row| { writer.serialize(row)?; Ok(()) })?;
        writer.flush()?;
        Ok(())
    })?;
    let failed_list_path = output.join("failed_panoids.txt");
    let failed_retry_path = output.join("failed_retries.json");
    let mut failures = 0;
    write_atomic_output(&failed_list_path, |file| {
        index.visit_rows(&context.job_id, |row| {
            if matches!(row.status.as_str(), "failed"|"no_metadata"|"no_streetview") {
                writeln!(file, "{}", row.panoid)?;
                failures += 1;
            }
            Ok(())
        })
    })?;
    write_atomic_output(&failed_retry_path, |file| {
        let mut serializer = serde_json::Serializer::new(file);
        let mut sequence = serde::Serializer::serialize_seq(&mut serializer, None)?;
        index.visit_rows(&context.job_id, |row| {
            if matches!(row.status.as_str(), "failed"|"no_metadata"|"no_streetview") {
                sequence.serialize_element(&FailedRetryEntry { provider: row.provider, panoid: row.panoid,
                    category: row.failure_category, stage: row.failure_stage, message: row.error, attempts: 1 })?;
            }
            Ok(())
        })?;
        sequence.end()?;
        Ok(())
    })?;
    let run_summary_path = output.join("download_run_summary.json");
    let value = serde_json::json!({"schemaVersion":2,"taskId":context.job_id,"type":"image-download",
        "state":state,"createdAtMillis":context.created_at_millis,"finishedAtMillis":Utc::now().timestamp_millis(),
        "appVersion":env!("CARGO_PKG_VERSION"),"input":{"sourceCount":summary.total,"inputHash":context.input_hash},
        "config":context.config,"counts":{"total":summary.total,"completed":summary.completed,
            "success":summary.success,"existing":summary.exists,"failed":summary.failed,
            "noMetadata":summary.no_metadata,"noStreetview":summary.no_streetview,
            "unfinished":summary.pending+summary.inflight,"bytesWritten":summary.bytes_written},
        "outputs":{"manifestCsv":manifest_path,"runSummaryJson":run_summary_path,
            "failedList":(failures>0).then_some(&failed_list_path),
            "failedRetryJson":(failures>0).then_some(&failed_retry_path)}});
    write_atomic_output(&run_summary_path, |file| { serde_json::to_writer_pretty(file, &value)?; Ok(()) })?;
    Ok(IndexedOutputs { manifest_path, run_summary_path,
        failed_list_path: (failures>0).then_some(failed_list_path),
        failed_retry_path: (failures>0).then_some(failed_retry_path) })
}

pub(super) fn prepare_indexed_output(index: &DownloadIndex, job_id: &str, job: &WriteJob) -> Result<()> {
    let row = ManifestRow::with_metadata_dimensions(&job.metadata, "success", job.zoom,
        job.filename.clone(), "", job.final_width, job.final_height, DepthMapInfo::disabled());
    let paths = vec![PathBuf::from(&job.filename)];
    let hash = format!("{:x}", Sha256::digest(&job.bytes));
    index.prepare_output_with_sha256(job_id, &job.panoid, &row, &paths, &hash)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "使用已下载的真实 JPEG 验证完整任务恢复"]
    async fn download_index_real_pipeline_resumes_without_source_or_completed_file_reads() -> Result<()> {
        let repository = Path::new(env!("CARGO_MANIFEST_DIR")).parent().context("缺少项目目录")?;
        let source = repository.join(".integration/acceptance/mapillary/2048-0x0-q95/1003182790398760.jpg");
        let raw: Value = serde_json::from_reader(std::fs::File::open(format!("{}.metadata.json", source.display()))?)?;
        let id = raw["id"].as_str().context("真实元信息缺少 ID")?.to_string();
        let output = repository.join(".integration/download-index-tests").join(format!("pipeline-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&output)?;
        let input = output.join("input.json");
        serde_json::to_writer(std::fs::File::create(&input)?, &vec![raw.clone()])?;
        let mut config = JobConfig { provider: "mapillary".into(), output_dir: output.to_string_lossy().into(), ..JobConfig::default() };
        config.mapillary.metadata_file = Some(input.to_string_lossy().into());
        let index = DownloadIndex::open(&output)?;
        index.create_job("pipeline-real", &config, &[id.clone()])?;
        index.set_input_metadata("pipeline-real", &id, &raw)?;
        index.set_job_state("pipeline-real", "running")?;
        index.save_migration(&format!("legacy:{}", download_spec_hash(&config)?), "completed", "0", 0)?;
        index.begin_item("pipeline-real", &id)?;
        let dimensions = image::image_dimensions(&source)?;
        let mut row = ManifestRow::status_for_provider("mapillary", &id, "success", 0, "");
        row.filename = format!("{id}.jpg");
        row.width = dimensions.0.to_string(); row.height = dimensions.1.to_string();
        let bytes = std::fs::read(&source)?;
        index.prepare_output_with_sha256("pipeline-real", &id, &row, &[PathBuf::from(&row.filename)], &format!("{:x}", Sha256::digest(&bytes)))?;
        std::fs::copy(&source, output.join(&row.filename))?;
        let committed = index.commit_row("pipeline-real", &row, bytes.len() as u64)?;
        assert_eq!(committed.status, "success");
        index.set_job_state("pipeline-real", "interrupted")?;
        drop(index);
        std::fs::remove_file(&input)?;
        std::fs::remove_file(output.join(&row.filename))?;
        let resumed = prepare_indexed_resume(config, Some("pipeline-real"))?;
        assert_eq!(resumed.snapshot.restored_completed, 1);
        let snapshot = Arc::new(Mutex::new(resumed.snapshot));
        super::super::pipeline::run_download_operation(resumed.config, Vec::new(), Arc::clone(&snapshot),
            Arc::new(AtomicBool::new(false)), Arc::new(DownloadPauseGate::default())).await?;
        let snapshot = snapshot.lock().unwrap();
        assert_eq!((snapshot.completed, snapshot.success, snapshot.restored_completed), (1,1,1));
        assert_eq!((snapshot.run_completed, snapshot.run_success, snapshot.bytes_written), (0,0,0));
        assert_eq!(snapshot.state, "completed");
        let checkpoint: Value = serde_json::from_reader(std::fs::File::open(checkpoint_path(&output, "pipeline-real"))?)?;
        assert_eq!(checkpoint["schemaVersion"], 3);
        assert_eq!(checkpoint["counts"]["success"], 1);
        let index = DownloadIndex::open(&output)?;
        assert_eq!(index.verify_assets()?.invalid, 1);
        assert_eq!(index.summary("pipeline-real")?.pending, 1);
        eprintln!("完整恢复验证目录：{}", output.display());
        Ok(())
    }
}
