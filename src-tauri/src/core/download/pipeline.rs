//! Download job orchestration: worker scheduling, cancellation, the
//! downloader-to-writer handoff, run snapshots, and final outputs.

use super::*;

pub async fn run_download(
    config: JobConfig,
    panoids: Vec<String>,
    snapshot: SharedSnapshot,
    cancel: Arc<AtomicBool>,
) {
    run_download_controlled(config, panoids, snapshot, cancel, Arc::new(DownloadPauseGate::default())).await;
}

pub async fn run_download_controlled(
    config: JobConfig,
    panoids: Vec<String>,
    snapshot: SharedSnapshot,
    cancel: Arc<AtomicBool>,
    pause: Arc<DownloadPauseGate>,
) {
    let mut context = if config.diagnostics_context.is_object() { config.diagnostics_context.clone() } else { serde_json::json!({}) };
    context["jobId"] = serde_json::json!(snapshot.lock().unwrap().id);
    if context["traceId"].is_null() { context["traceId"] = serde_json::json!(uuid::Uuid::new_v4().to_string()); }
    if context["operationId"].is_null() { context["operationId"] = serde_json::json!(uuid::Uuid::new_v4().to_string()); }
    crate::observability::context::validate_context(&context).expect("下载操作关联信息无效");
    crate::observability::context::scope(context, async {
        let _logging = DownloadLogGuard::start(&config, &snapshot);
        let result = run_download_operation(config, panoids, Arc::clone(&snapshot), Arc::clone(&cancel), Arc::clone(&pause)).await;
        pause.finish();
        if let Err(error) = result {
            finish_failed_download(&snapshot, &cancel, error);
        }
    }).await;
}

pub(super) fn finish_failed_download(snapshot: &SharedSnapshot, cancel: &AtomicBool, error: anyhow::Error) {
    let message = format!("{error:#}");
    let terminal = if cancel.load(Ordering::SeqCst) && message.contains("cancelled") { "cancelled" } else { "failed" };
    let (output, job_id) = {
        let mut snap = snapshot.lock().unwrap();
        snap.state = terminal.to_string();
        snap.finished_at_millis = Some(Utc::now().timestamp_millis());
        snap.in_flight_workers = 0;
        (PathBuf::from(&snap.output_dir), snap.id.clone())
    };
    push_error(snapshot, message);
    if DownloadIndex::path(&output).is_file() {
        let saved = (|| -> Result<()> {
            let index = DownloadIndex::open(&output)?;
            if index.job_exists(&job_id)? { index.set_job_state(&job_id, terminal)?; }
            Ok(())
        })();
        if let Err(error) = saved { push_error(snapshot, format!("无法保存下载失败状态：{error:#}")); }
    }
    // 已有任务记录保持失败状态，保存记录产生的错误同样进入诊断信息。
    for path in [checkpoint_path(&output, &job_id), output.join("download_run_summary.json")] {
        if !path.exists() { continue; }
        let saved = (|| -> Result<()> {
            let mut document: Value = serde_json::from_reader(fs::File::open(&path)?)?;
            if document["jobId"] != job_id && document["taskId"] != job_id { return Ok(()); }
            document["state"] = serde_json::json!(terminal);
            write_atomic_output(&path, |file| {
                serde_json::to_writer_pretty(file, &document)?;
                Ok(())
            })
        })();
        if let Err(error) = saved { push_error(snapshot, format!("无法保存任务失败状态：{error:#}")); }
    }
}

pub(super) async fn run_download_operation(
    mut config: JobConfig,
    mut panoids: Vec<String>,
    snapshot: SharedSnapshot,
    cancel: Arc<AtomicBool>,
    pause: Arc<DownloadPauseGate>,
) -> Result<()> {
    pause.begin(&snapshot);
    let preparation = pause.acquire(&snapshot, &cancel).await?;
    set_stage(&snapshot, "preflight");
    let output_dir = PathBuf::from(config.output_dir.clone());
    fs::create_dir_all(&output_dir).with_context(|| format!("无法创建下载目录：{}", output_dir.display()))?;
    let job_id = snapshot.lock().unwrap().id.clone();
    let index = Arc::new(DownloadIndex::open(&output_dir)?);
    let resuming = index.job_exists(&job_id)?;
    let saved_discovery = !resuming && config.provider == "mapillary"
        && config.mapillary.metadata_file.as_ref().is_some_and(|path| Path::new(path).is_file())
        && checkpoint_path(&output_dir, &job_id).is_file();
    if !resuming && panoids.is_empty() && (config.mapillary.bbox.is_none() || saved_discovery) {
        panoids = parse_panoids_from_config(&config)?.panoids;
    }
    if config.provider == "mapillary" && !resuming && !saved_discovery {
        let discovery_checkpoint = CheckpointContext {
            path: checkpoint_path(&output_dir, &job_id), job_id: job_id.clone(), config: config.clone(),
            input_hash: checkpoint_input_hash(&config, &panoids), panoids: panoids.clone(),
            created_at_millis: Utc::now().timestamp_millis(), last_written_completed: Mutex::new((0, Instant::now())),
        };
        if !discovery_checkpoint.path.is_file() {
            write_download_checkpoint(&discovery_checkpoint, &[], "running", "metadata", None, None, None, None)?;
        }
        if let Some(discovered) = mapillary::prepare(&mut config, &snapshot, &cancel).await? { panoids = discovered; }
        let mut snap = snapshot.lock().unwrap();
        snap.total = panoids.len();
        snap.queued = panoids.len();
        snap.stage_progress = initial_stage_progress(panoids.len());
    }
    if resuming {
        index.resume_job(&job_id, true)?;
    } else {
        index.create_job(&job_id, &config, &panoids)?;
        if config.provider == "mapillary" {
            if let Some(path) = &config.mapillary.metadata_file {
                let mut batch = Vec::with_capacity(256);
                let selected: HashSet<&str> = panoids.iter().map(String::as_str).collect();
                mapillary::visit_metadata(Path::new(path), |raw| {
                    let id = raw["id"].as_str().map(str::to_owned)
                        .or_else(|| raw["id"].as_u64().map(|value| value.to_string()))
                        .ok_or_else(|| anyhow!("下载元信息缺少影像 ID"))?;
                    if !selected.contains(id.as_str()) { return Ok(()); }
                    batch.push((id, raw));
                    if batch.len() == 256 {
                        index.set_input_metadata_batch(&job_id, &batch)?;
                        batch.clear();
                    }
                    Ok(())
                })?;
                if !batch.is_empty() { index.set_input_metadata_batch(&job_id, &batch)?; }
            }
        }
        index.set_job_state(&job_id, "queued")?;
    }
    import_legacy_downloads(&index, &job_id, &config, &panoids)?;
    index.reuse_assets(&job_id)?;
    index.set_job_state(&job_id, "running")?;
    let saved = index.summary(&job_id)?;
    restore_indexed_snapshot(&mut snapshot.lock().unwrap(), &saved);
    let checkpoint = Arc::new(CheckpointContext {
        path: checkpoint_path(&output_dir, &job_id),
        job_id: job_id.clone(),
        config: config.clone(),
        input_hash: download_input_identity(&config)?,
        panoids: Vec::new(),
        created_at_millis: index.job(&job_id)?.created_at_millis,
        last_written_completed: Mutex::new((0, Instant::now())),
    });

    let workers = effective_worker_count(&config, saved.total.saturating_sub(saved.completed));
    let image_processing_semaphore = global_image_processing_semaphore();
    let client = build_download_client(
        config.request_timeout_secs,
        workers,
        config.proxy_url.as_deref(),
        config.no_proxy.as_deref(),
    )?;

    let accumulator = Arc::new(Mutex::new(RunAccumulator {
        index: Some(Arc::clone(&index)),
        stage_progress: snapshot.lock().unwrap().stage_progress.clone(),
        ..RunAccumulator::default()
    }));
    set_stage(&snapshot, "metadata");
    write_indexed_checkpoint(&index, &checkpoint, "running", "metadata", None)?;
    set_stage(&snapshot, "tiles");
    attach_pause_checkpoint(&pause, &snapshot, &accumulator, &checkpoint);
    // Metadata discovery is allowed to settle before pausing; image requests
    // and the write queue are covered by their own admission permits.
    drop(preparation);

    let (write_tx, write_rx) = mpsc::channel::<(WriteJob, DownloadPausePermit)>(write_queue_capacity());
    let writer_pause = Arc::clone(&pause);
    let writer_snapshot = Arc::clone(&snapshot);
    let writer_accumulator = Arc::clone(&accumulator);
    let writer_checkpoint = Arc::clone(&checkpoint);
    let writer_task = tokio::spawn(crate::observability::context::scope(crate::observability::context::current(), async move {
        let result = write_pipeline_task(write_rx, writer_snapshot, writer_accumulator, writer_checkpoint).await;
        // A paused scheduler must observe a disk failure without resuming.
        if let Err(error) = &result { writer_pause.fail(format!("图片保存任务已经停止：{error:#}")); }
        result
    }));
    let inputs = indexed_download_inputs(Arc::clone(&index), job_id.clone(), Arc::clone(&cancel), workers);
    let mut worker_config = config.clone();
    worker_config.inline_panoids.clear();
    worker_config.input_paths.clear();
    let download_result = inputs
        .try_for_each_concurrent(workers, |input| {
            let panoid = input.source_id;
            let metadata = input.metadata;
            let client = client.clone();
            let mut config = worker_config.clone();
            config.indexed_output = true;
            if let Some(metadata) = metadata { config.mapillary.metadata = Some(metadata); }
            let output_dir = output_dir.clone();
            let snapshot = Arc::clone(&snapshot);
            let accumulator = Arc::clone(&accumulator);
            let cancel = Arc::clone(&cancel);
            let checkpoint = Arc::clone(&checkpoint);
            let image_processing_semaphore = Arc::clone(&image_processing_semaphore);
            let write_tx = write_tx.clone();
            let pause = Arc::clone(&pause);
            let index = Arc::clone(&index);
            let job_id = job_id.clone();
            async move {
                if cancel.load(Ordering::SeqCst) {
                    mark_cancel_check(&snapshot);
                    return Ok(());
                }

                let permit = match pause.acquire(&snapshot, &cancel).await {
                    Ok(permit) => permit,
                    Err(_) if cancel.load(Ordering::SeqCst) => {
                        mark_cancel_check(&snapshot);
                        return Ok(());
                    }
                    Err(error) => return Err(error),
                };
                index.begin_item(&job_id, &panoid)?;
                mark_worker_started(&snapshot);
                let pending = download_one(
                    &client,
                    &config,
                    &output_dir,
                    &panoid,
                    &cancel,
                    &image_processing_semaphore,
                )
                .await;
                mark_worker_finished(&snapshot);
                match pending {
                    Ok(PendingRow::Write(job)) => {
                        let job_panoid = job.panoid.clone();
                        let job_zoom = job.zoom;
                        let job_provider = job.metadata.source.provider.clone();
                        let row = tokio::select! {
                            _ = wait_for_cancel(&cancel) => Some(ManifestRow::status_for_provider(
                                &job_provider,
                                &job_panoid,
                                "cancelled",
                                job_zoom,
                                "",
                            )),
                            result = write_tx.send((job, permit)) => {
                                result.map_err(|_| anyhow!("图片保存任务已经停止"))?;
                                None
                            },
                        };
                        if let Some(row) = row {
                            record_row(&snapshot, &accumulator, row, 0, Some(&checkpoint))?;
                        }
                    }
                    Ok(PendingRow::Row(row)) => {
                        record_row(&snapshot, &accumulator, row, 0, Some(&checkpoint))?;
                    }
                    Err(error)
                        if cancel.load(Ordering::SeqCst)
                            && error.to_string().contains("cancelled") =>
                    {
                        let row = ManifestRow::status_for_provider(&config.provider, &panoid, "cancelled", config.zoom, "");
                        record_row(&snapshot, &accumulator, row, 0, Some(&checkpoint))?;
                    }
                    Err(error) => {
                        let row = ManifestRow::status_for_provider(
                            &config.provider,
                            &panoid,
                            "failed",
                            config.zoom,
                            error.to_string(),
                        );
                        record_row(&snapshot, &accumulator, row, 0, Some(&checkpoint))?;
                    }
                }
                Ok(())
            }
        })
        .await;

    // 等待图片写入完成后保存任务结果。
    drop(write_tx);
    let writer_failed = match writer_task.await {
        Ok(Ok(())) => false,
        Ok(Err(error)) => {
            push_error(&snapshot, format!("保存下载记录失败：{error:#}"));
            true
        }
        Err(error) => {
            push_error(&snapshot, format!("write pipeline failed: {error}"));
            true
        }
    };
    if let Err(error) = &download_result { push_error(&snapshot, format!("下载流程失败：{error:#}")); }

    // All admitted images and checkpoint writes have settled. Serialize the
    // last possible pause callback before writing the terminal checkpoint.
    pause.finish();
    set_stage(&snapshot, "write");
    let terminal_state = if writer_failed || download_result.is_err() {
        "failed"
    } else if cancel.load(Ordering::SeqCst) {
        "cancelled"
    } else {
        "completed"
    };
    let finished_at_millis = Utc::now().timestamp_millis();
    let outputs = write_indexed_outputs(&index, &checkpoint, terminal_state)?;
    index.set_job_state(&job_id, terminal_state)?;
    write_indexed_checkpoint(&index, &checkpoint, terminal_state, "done", Some(&outputs))?;
    {
        let mut snap = snapshot.lock().unwrap();
        snap.stage = "done".to_string();
        update_stage_states(&mut snap.stage_progress, "done");
        snap.manifest_path = Some(outputs.manifest_path.to_string_lossy().into());
        snap.failed_list_path = outputs.failed_list_path.map(|p| p.to_string_lossy().into());
        snap.failed_retry_path = outputs.failed_retry_path.map(|p| p.to_string_lossy().into());
        snap.finished_at_millis = Some(finished_at_millis);
        snap.in_flight_workers = 0;
        snap.state = terminal_state.to_string();
    }
    Ok(())
}

fn mark_worker_started(snapshot: &SharedSnapshot) {
    let mut snap = snapshot.lock().unwrap();
    snap.in_flight_workers += 1;
    snap.last_cancel_check_millis = Some(Utc::now().timestamp_millis());
}

fn mark_worker_finished(snapshot: &SharedSnapshot) {
    let mut snap = snapshot.lock().unwrap();
    snap.in_flight_workers = snap.in_flight_workers.saturating_sub(1);
    snap.last_cancel_check_millis = Some(Utc::now().timestamp_millis());
}

fn mark_cancel_check(snapshot: &SharedSnapshot) {
    snapshot.lock().unwrap().last_cancel_check_millis = Some(Utc::now().timestamp_millis());
}

#[cfg(test)]
fn record_existing_rows(
    snapshot: &SharedSnapshot,
    accumulator: &Arc<Mutex<RunAccumulator>>,
    rows: Vec<ManifestRow>,
) {
    if rows.is_empty() {
        return;
    }
    let count = rows.len();
    let total = snapshot.lock().unwrap().total;
    let stages = {
        let mut acc = accumulator.lock().unwrap();
        acc.rows.extend(rows);
        acc.stage_progress = stage_progress_from_rows(total, &acc.rows, "preflight");
        acc.stage_progress.clone()
    };
    let mut snap = snapshot.lock().unwrap();
    snap.completed += count;
    snap.exists += count;
    snap.queued = snap.total.saturating_sub(snap.completed);
    snap.stage_progress = stages;
}

fn record_row(
    snapshot: &SharedSnapshot,
    accumulator: &Arc<Mutex<RunAccumulator>>,
    mut row: ManifestRow,
    bytes_written: u64,
    checkpoint: Option<&Arc<CheckpointContext>>,
) -> Result<()> {
    if let Some(context) = checkpoint {
        row.provider = context.config.provider.clone();
        row.source_id = row.panoid.clone();
        if row.provider == "mapillary" { row.zoom.clear(); }
    }
    let (total, job_id) = { let snap = snapshot.lock().unwrap(); (snap.total, snap.id.clone()) };
    let index = accumulator.lock().unwrap().index.clone();
    if let Some(index) = &index { row = index.commit_row(&job_id, &row, bytes_written)?; }
    let bytes_written = if row.status == "success" { bytes_written } else { 0 };
    let (stage_progress, recent_errors) = {
        let mut acc = accumulator.lock().unwrap();
        if !row.error.is_empty() {
            acc.recent_errors
                .push_back(format!("{}: {}", row.panoid, row.error));
            while acc.recent_errors.len() > 8 {
                acc.recent_errors.pop_front();
            }
        }
        if index.is_none() { acc.rows.push(row.clone()); }
        if acc.stage_progress.is_empty() {
            acc.stage_progress = stage_progress_from_rows(total, &[], "preflight");
        }
        let active_stage = if matches!(row.status.as_str(), "success" | "exists") {
            "tiles"
        } else {
            row.stage.as_str()
        };
        apply_row_to_stages(&mut acc.stage_progress, &row);
        update_stage_states(&mut acc.stage_progress, active_stage);
        (
            acc.stage_progress.clone(),
            acc.recent_errors.iter().cloned().collect::<Vec<_>>(),
        )
    };

    let mut snap = snapshot.lock().unwrap();
    if row.status != "cancelled" { snap.completed += 1; }
    if row.status != "exists" && row.status != "cancelled" { snap.run_completed += 1; }
    snap.queued = snap.total.saturating_sub(snap.completed);
    snap.bytes_written += bytes_written;
    match row.status.as_str() {
        "success" => {
            snap.success += 1;
            snap.run_success += 1;
            if !row.filename.is_empty() {
                snap.preview_image_path = Some(
                    PathBuf::from(&snap.output_dir)
                        .join(&row.filename)
                        .to_string_lossy()
                        .to_string(),
                );
            }
            if row.depth_map_status == "saved" && !row.depth_map_path.is_empty() {
                snap.depth_map_preview_path = Some(
                    PathBuf::from(&snap.output_dir)
                        .join(&row.depth_map_path)
                        .to_string_lossy()
                        .to_string(),
                );
            }
        }
        "exists" => snap.exists += 1,
        "no_streetview" => snap.no_streetview += 1,
        "no_metadata" => snap.no_metadata += 1,
        "cancelled" => {}
        _ => snap.failed += 1,
    }
    update_runtime_rates(&mut snap, Utc::now().timestamp_millis());
    snap.stage_progress = stage_progress;
    snap.recent_errors = recent_errors;
    let completed = snap.completed;
    let state = snap.state.clone();
    drop(snap);

    if let Some(context) = checkpoint.filter(|_| index.is_none()) {
        if context.should_write(completed, false) {
            let rows = accumulator.lock().unwrap().rows.clone();
            let stage = snapshot.lock().unwrap().stage.clone();
            write_download_checkpoint(context, &rows, &state, &stage, None, None, None, None)?;
        }
    }
    Ok(())
}

fn update_runtime_rates(snap: &mut JobSnapshot, now_millis: i64) {
    let elapsed_millis = (now_millis - snap.started_at_millis).max(1) as f64;
    let elapsed_sec = (elapsed_millis / 1_000.0).max(0.001);

    // Real-time download speed: average over the last ~10s window;
    // falls back to the cumulative average before enough samples exist.
    let bytes_written = snap.bytes_written;
    snap.speed_samples.push_back((now_millis, bytes_written));
    prune_rate_samples(&mut snap.speed_samples, now_millis, 10_000);
    snap.bytes_per_second = windowed_rate(
        &snap.speed_samples,
        bytes_written as f64 / elapsed_sec,
        |value| value as f64,
    );

    // Images per minute for the ETA: ~30s window keeps the estimate stable
    // while still reacting to current throughput; falls back to cumulative.
    let completed = snap.run_success;
    snap.image_samples.push_back((now_millis, completed));
    prune_rate_samples(&mut snap.image_samples, now_millis, 30_000);
    snap.images_per_minute = windowed_rate(
        &snap.image_samples,
        completed as f64 / elapsed_sec,
        |value| value as f64,
    ) * 60.0;
}

pub fn refresh_job_snapshot(snapshot: &mut JobSnapshot) {
    if matches!(snapshot.state.as_str(), "running" | "pausing" | "cancelling") {
        update_runtime_rates(snapshot, Utc::now().timestamp_millis());
    }
}

fn prune_rate_samples<T>(samples: &mut VecDeque<(i64, T)>, now_millis: i64, window: i64) {
    while samples.len() > 1
        && samples
            .get(1)
            .is_some_and(|sample| now_millis - sample.0 > window)
    {
        samples.pop_front();
    }
}

/// Computes a per-second rate from a sliding window of samples.
/// Falls back to the cumulative rate when the window is too small or empty.
fn windowed_rate<T: Copy>(
    samples: &VecDeque<(i64, T)>,
    cumulative_per_second: f64,
    value: impl Fn(T) -> f64,
) -> f64 {
    if samples.len() < 2 {
        return cumulative_per_second;
    }
    let first = samples.front().copied();
    let last = samples.back().copied();
    if let (Some((first_millis, first_value)), Some((last_millis, last_value))) = (first, last) {
        let dt_secs = ((last_millis - first_millis).max(1) as f64) / 1_000.0;
        let delta = value(last_value) - value(first_value);
        if dt_secs >= 0.5 && delta >= 0.0 {
            return delta / dt_secs;
        }
    }
    cumulative_per_second
}

pub(crate) fn set_stage(snapshot: &SharedSnapshot, stage: &str) {
    let mut snap = snapshot.lock().unwrap();
    snap.stage = stage.to_string();
    for item in &mut snap.stage_progress {
        item.state = if item.key == stage {
            "active".to_string()
        } else if item.completed >= item.total {
            "completed".to_string()
        } else if item.failed > 0 {
            "failed".to_string()
        } else {
            "pending".to_string()
        };
    }
    let job_id = snap.id.clone();
    drop(snap);
    crate::observability::global().expect("运行日志不可用").record("info", "operation.stage_changed", "下载阶段改变",
        serde_json::json!({"stage": stage}), serde_json::json!({"jobId": job_id}), None).expect("无法保存下载阶段");
}

fn push_error(snapshot: &SharedSnapshot, message: String) {
    let mut snap = snapshot.lock().unwrap();
    snap.recent_errors.push(message.clone());
    let context = serde_json::json!({"jobId": snap.id});
    let stage = snap.stage.clone();
    drop(snap);
    let error = anyhow::anyhow!(message);
    crate::observability::global().expect("运行日志不可用").record("error", "operation.failed", "下载操作失败",
        serde_json::json!({"stage": stage}), context, Some(crate::observability::event::normalize_error(&error, "DOWNLOAD_FAILED", "download"))).expect("无法保存下载错误");
}

struct DownloadLogGuard { snapshot: SharedSnapshot }
impl DownloadLogGuard {
    fn start(config: &JobConfig, snapshot: &SharedSnapshot) -> Self {
        let context = serde_json::json!({"jobId": snapshot.lock().unwrap().id});
        crate::observability::global().expect("运行日志不可用").record("info", "operation.started", "下载操作开始",
            serde_json::json!({"provider": config.provider, "configuration": {"workers": config.workers,
                "timeoutSecs": config.request_timeout_secs, "metadataRetries": config.metadata_retries, "tileRetries": config.tile_retries,
                "jpegQuality": config.jpeg_quality, "zoom": config.zoom}}), context, None).expect("无法保存下载配置");
        Self { snapshot: Arc::clone(snapshot) }
    }
}
impl Drop for DownloadLogGuard {
    fn drop(&mut self) {
        let snapshot = self.snapshot.lock().unwrap().clone();
        let context = serde_json::json!({"jobId": snapshot.id});
        let failed = snapshot.state == "failed" || snapshot.failed > 0;
        let error = failed.then(|| crate::observability::event::normalize_error(&anyhow::anyhow!(snapshot.recent_errors.join("；")), "DOWNLOAD_RESULT_FAILED", "download"));
        crate::observability::global().expect("运行日志不可用").record(if failed {"error"} else {"info"}, "operation.finished", "下载操作结束",
            serde_json::json!({"outcome": snapshot.state, "successCount": snapshot.success, "failedCount": snapshot.failed,
                "bytesWritten": snapshot.bytes_written, "completed": snapshot.completed, "total": snapshot.total}), context, error).expect("无法保存下载结果");
    }
}

#[derive(Default)]
pub struct PanoidDownloadClients {
    last: Mutex<Option<(PanoidDownloadClientOptions, Client)>>,
}

#[derive(PartialEq, Eq)]
struct PanoidDownloadClientOptions {
    http1_only: bool,
    timeout_secs: u64,
    proxy_url: Option<String>,
    no_proxy: Option<String>,
}

impl PanoidDownloadClients {
    fn client_for(&self, config: &JobConfig) -> Result<Client> {
        let options = PanoidDownloadClientOptions {
            http1_only: config.provider == "mapillary" && config.proxy_url.is_some(),
            timeout_secs: config.request_timeout_secs.max(5),
            proxy_url: config.proxy_url.clone(),
            no_proxy: config.no_proxy.clone(),
        };
        let mut last = self.last.lock().unwrap();
        if let Some((previous, client)) = last.as_ref() {
            if previous == &options {
                return Ok(client.clone());
            }
        }
        let mut builder = download_client_builder(
            options.timeout_secs,
            1,
            options.proxy_url.as_deref(),
            options.no_proxy.as_deref(),
        )?;
        // Concurrent image requests get independent proxy tunnels. Idle HTTP/1.1
        // connections still serve later images without a fresh TLS handshake.
        if options.http1_only {
            builder = builder.http1_only();
        }
        let client = builder.build()?;
        *last = Some((options, client.clone()));
        Ok(client)
    }
}

pub async fn download_panoid_task(
    clients: &PanoidDownloadClients,
    config: &JobConfig,
    panoid: &str,
    cancel: &AtomicBool,
) -> Result<ManifestRow> {
    validate_download_source(config)?;
    let client = clients.client_for(config)?;
    let output_dir = PathBuf::from(&config.output_dir);
    let image_processing_semaphore = global_image_processing_semaphore();
    match download_one(
        &client,
        config,
        &output_dir,
        panoid,
        cancel,
        &image_processing_semaphore,
    )
    .await?
    {
        PendingRow::Row(row) => Ok(row),
        PendingRow::Write(job) => Ok(write_job_to_disk(job).row),
    }
}

pub(crate) async fn wait_for_cancel(cancel: &AtomicBool) {
    while !cancel.load(Ordering::SeqCst) {
        sleep(Duration::from_millis(25)).await;
    }
}

pub(crate) async fn sleep_or_cancel(duration: Duration, cancel: &AtomicBool) -> Result<()> {
    tokio::select! {
        _ = sleep(duration) => Ok(()),
        _ = wait_for_cancel(cancel) => Err(anyhow!("cancelled")),
    }
}

async fn download_one(
    client: &Client,
    config: &JobConfig,
    output_dir: &Path,
    panoid: &str,
    cancel: &AtomicBool,
    image_processing_semaphore: &Arc<Semaphore>,
) -> Result<PendingRow> {
    // validate_download_source admits Mapillary only.
    mapillary::download_one(client, config, output_dir, panoid, cancel, image_processing_semaphore).await
}

/// Dedicated writer task: drains the downloader-to-writer queue, writes files on
/// the blocking thread pool, and records rows so the download pipeline never
/// stalls on disk I/O.
async fn write_pipeline_task(
    mut receiver: mpsc::Receiver<(WriteJob, DownloadPausePermit)>,
    snapshot: SharedSnapshot,
    accumulator: Arc<Mutex<RunAccumulator>>,
    checkpoint: Arc<CheckpointContext>,
) -> Result<()> {
    while let Some((job, permit)) = receiver.recv().await {
        let index = accumulator.lock().unwrap().index.clone();
        let job_id = checkpoint.job_id.clone();
        let outcome = tokio::task::spawn_blocking(move || {
            if let Some(index) = &index { prepare_indexed_output(index, &job_id, &job)?; }
            Ok::<_, anyhow::Error>(write_job_to_disk(job))
        }).await
            .context("图片保存任务异常退出")??;
        record_row(
            &snapshot,
            &accumulator,
            outcome.row,
            outcome.successful_bytes,
            Some(&checkpoint),
        )?;
        // The final permit is released only after both bytes and row have
        // persisted; only then may the gate publish the paused state.
        drop(permit);
    }
    Ok(())
}

fn attach_pause_checkpoint(
    pause: &DownloadPauseGate,
    snapshot: &SharedSnapshot,
    accumulator: &Arc<Mutex<RunAccumulator>>,
    checkpoint: &Arc<CheckpointContext>,
) {
    let snapshot = Arc::clone(snapshot);
    let accumulator = Arc::clone(accumulator);
    let checkpoint = Arc::clone(checkpoint);
    pause.attach_checkpoint(Arc::new(move || {
        let index = accumulator.lock().unwrap().index.clone();
        if let Some(index) = index {
            let stage = snapshot.lock().unwrap().stage.clone();
            index.set_job_state(&checkpoint.job_id, "paused").map_err(|error| format!("{error:#}"))?;
            write_indexed_checkpoint(&index, &checkpoint, "paused", &stage, None)
                .map_err(|error| format!("{error:#}"))?;
            return Ok(());
        }
        let rows = accumulator.lock().unwrap().rows.clone();
        let stage = snapshot.lock().unwrap().stage.clone();
        write_download_checkpoint(&checkpoint, &rows, "paused", &stage, None, None, None, None)
            .map_err(|error| format!("{error:#}"))?;
        checkpoint.should_write(rows.len(), true);
        Ok(())
    }));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::test_support::{temp_dir, write_test_jpeg};

    #[tokio::test]
    async fn paused_checkpoint_waits_for_the_writer_and_preserves_completed_images() -> Result<()> {
        let output = temp_dir("pause-writer-checkpoint");
        let source = output.join("source.jpg");
        write_test_jpeg(&source, 256, 128, false);
        let config = JobConfig { output_dir: output.to_string_lossy().into(), ..JobConfig::default() };
        let metadata = crate::core::test_support::manifest_metadata("pause-test-panoid", 256, 128);
        let id = metadata.panoid.clone();
        let checkpoint = Arc::new(CheckpointContext {
            path: checkpoint_path(&output, "same-job"), job_id: "same-job".into(),
            input_hash: checkpoint_input_hash(&config, &[id.clone(), "remaining-panoid".into()]),
            config, panoids: vec![id.clone(), "remaining-panoid".into()],
            created_at_millis: Utc::now().timestamp_millis(),
            last_written_completed: Mutex::new((0, Instant::now())),
        });
        let snapshot = Arc::new(Mutex::new(JobSnapshot::new("same-job".into(), 2, output.to_string_lossy().into())));
        let accumulator = Arc::new(Mutex::new(RunAccumulator::default()));
        let pause = Arc::new(DownloadPauseGate::default());
        pause.begin(&snapshot);
        attach_pause_checkpoint(&pause, &snapshot, &accumulator, &checkpoint);
        let cancel = AtomicBool::new(false);
        let permit = pause.acquire(&snapshot, &cancel).await?;
        let (sender, receiver) = mpsc::channel(1);
        sender.send((WriteJob {
            panoid: id.clone(), filename: "saved.jpg".into(), destination: output.join("saved.jpg"),
            metadata, bytes: fs::read(&source)?, final_width: 256, final_height: 128,
            zoom: 3, memory_permit: None,
        }, permit)).await.map_err(|_| anyhow!("synthetic writer closed"))?;
        assert_eq!(pause.request_paused(true, &snapshot).unwrap().state, "pausing");
        assert!(!checkpoint.path.exists(), "queued writer has not persisted its checkpoint");
        drop(sender);
        write_pipeline_task(receiver, Arc::clone(&snapshot), Arc::clone(&accumulator), Arc::clone(&checkpoint)).await?;
        let saved: DownloadCheckpoint = serde_json::from_slice(&fs::read(&checkpoint.path)?)?;
        assert_eq!(saved.state, "paused");
        assert_eq!(saved.completed, vec![id]);
        assert_eq!(saved.total, 2);
        assert_eq!(snapshot.lock().unwrap().state, "paused");
        assert_eq!(snapshot.lock().unwrap().success, 1);
        assert!(output.join("saved.jpg").is_file());
        let resumed = pause.request_paused(false, &snapshot).unwrap();
        assert_eq!(resumed.id, "same-job");
        assert_eq!(resumed.completed, 1);
        assert_eq!(resumed.success, 1);
        pause.finish();
        let _ = fs::remove_dir_all(output);
        Ok(())
    }

    #[test]
    fn windowed_rate_uses_window_average_when_samples_exist() {
        // 10 seconds, 50 MiB gained => 5 MiB/s
        let samples: VecDeque<(i64, u64)> = [
            (1_000, 0),
            (3_000, 10_485_760),
            (6_000, 31_457_280),
            (11_000, 52_428_800),
        ]
        .into_iter()
        .collect();
        let rate = windowed_rate(&samples, 0.0, |value| value as f64);
        assert!((rate - 5_242_880.0).abs() < 1.0, "rate={rate}");
    }

    #[test]
    fn windowed_rate_falls_back_to_cumulative_when_window_is_empty() {
        let samples: VecDeque<(i64, u64)> = VecDeque::new();
        let rate = windowed_rate(&samples, 123.0, |value| value as f64);
        assert_eq!(rate, 123.0);
    }

    #[test]
    fn windowed_rate_returns_zero_when_the_window_has_no_progress() {
        let samples: VecDeque<(i64, u64)> = [(1_000, 100), (11_000, 100)].into_iter().collect();
        let rate = windowed_rate(&samples, 10.0, |value| value as f64);
        assert_eq!(rate, 0.0);
    }

    #[test]
    fn active_snapshot_rates_decay_to_zero_during_a_stall() {
        let mut snapshot = JobSnapshot::new("rate-decay".to_string(), 10, "out".to_string());
        snapshot.state = "running".to_string();
        snapshot.started_at_millis = 0;
        snapshot.bytes_written = 100;
        snapshot.completed = 1;
        snapshot.run_success = 1;
        snapshot.speed_samples = VecDeque::from([(1_000, 0), (9_000, 100)]);
        snapshot.image_samples = VecDeque::from([(1_000, 0), (9_000, 1)]);

        update_runtime_rates(&mut snapshot, 20_000);

        assert_eq!(snapshot.bytes_per_second, 0.0);
        assert_eq!(snapshot.images_per_minute, 60.0 / 19.0);

        update_runtime_rates(&mut snapshot, 40_001);
        assert_eq!(snapshot.images_per_minute, 0.0);
    }

    #[test]
    fn batch_existing_progress_is_linear_and_preserved_by_new_downloads() {
        let count = 100_000;
        let snapshot = Arc::new(Mutex::new(JobSnapshot::new(
            "bulk-skip".into(),
            count + 1,
            "unused".into(),
        )));
        let accumulator = Arc::new(Mutex::new(RunAccumulator::default()));
        let started = Instant::now();
        let rows = (0..count)
            .map(|index| ManifestRow::status_only(&format!("existing-{index}"), "exists", 3, ""))
            .collect();
        record_existing_rows(&snapshot, &accumulator, rows);
        assert_eq!(snapshot.lock().unwrap().exists, count);
        assert_eq!(snapshot.lock().unwrap().queued, 1);
        record_row(
            &snapshot,
            &accumulator,
            ManifestRow::status_only("new-image", "success", 3, ""),
            1024,
            None,
        ).unwrap();
        let acc = accumulator.lock().unwrap();
        let snap = snapshot.lock().unwrap();
        assert_eq!(snap.completed, count + 1);
        assert_eq!(snap.exists, count);
        assert_eq!(snap.success, 1);
        assert_eq!(snap.bytes_written, 1024);
        assert_eq!(
            serde_json::to_value(&snap.stage_progress).unwrap(),
            serde_json::to_value(stage_progress_from_rows(count + 1, &acc.rows, "tiles")).unwrap()
        );
        println!(
            "batch_existing_progress: rows={count} elapsed_seconds={:.3}",
            started.elapsed().as_secs_f64()
        );
    }

    #[test]
    fn worker_inflight_tracking_is_saturating_and_updates_cancel_check() {
        let output = temp_dir("inflight");
        let snapshot = Arc::new(Mutex::new(JobSnapshot::new(
            "job_test".to_string(),
            10,
            output.to_string_lossy().to_string(),
        )));

        mark_worker_started(&snapshot);
        mark_worker_started(&snapshot);
        mark_worker_finished(&snapshot);
        mark_worker_finished(&snapshot);
        mark_worker_finished(&snapshot);

        let snap = snapshot.lock().unwrap();
        assert_eq!(snap.in_flight_workers, 0);
        assert!(snap.last_cancel_check_millis.is_some());
        let _ = fs::remove_dir_all(output);
    }

    #[tokio::test]
    async fn sleep_or_cancel_returns_quickly_when_cancelled() {
        let cancel = Arc::new(AtomicBool::new(false));
        let cancel_for_waiter = Arc::clone(&cancel);
        let started = std::time::Instant::now();
        let waiter = tokio::spawn(async move {
            sleep_or_cancel(Duration::from_secs(5), &cancel_for_waiter).await
        });

        sleep(Duration::from_millis(30)).await;
        cancel.store(true, Ordering::SeqCst);

        let result = waiter.await.unwrap();
        assert!(result.is_err());
        assert!(started.elapsed() < Duration::from_millis(300));
    }
}
