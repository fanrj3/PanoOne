//! Output persistence: filename rendering, existing-output scanning,
//! image/manifest writing, and manifest verification.

use super::*;

#[cfg(test)]
pub(crate) const RUN_SUMMARY_SCHEMA_VERSION: u32 = 1;

const VERIFICATION_SCHEMA_VERSION: u32 = 1;

const MIN_JPEG_BYTES: u64 = 1;

const NEAR_BLANK_MAX_CHANNEL_RANGE: u8 = 3;

#[cfg(test)]
const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Deserialize)]
struct ManifestInputRow {
    #[serde(default)]
    panoid: String,
    #[serde(default)]
    status: String,
    #[serde(default)]
    filename: String,
    #[serde(default)]
    width: String,
    #[serde(default)]
    height: String,
}

/// A fully assembled panorama that still needs to be written to disk.
pub(crate) struct WriteJob {
    pub(crate) panoid: String,
    pub(crate) filename: String,
    pub(crate) destination: PathBuf,
    pub(crate) metadata: PanoramaMetadata,
    pub(crate) bytes: Vec<u8>,
    pub(crate) final_width: u32,
    pub(crate) final_height: u32,
    pub(crate) zoom: u8,
    pub(crate) memory_permit: Option<tokio::sync::OwnedSemaphorePermit>,
}

/// Result of fetching one panorama: either a row that needs no file write
/// (exists/failed/no-streetview/cancelled) or a file ready for the writer.
pub(crate) enum PendingRow {
    Row(ManifestRow),
    Write(WriteJob),
}

pub(crate) struct WriteOutcome {
    pub(crate) row: ManifestRow,
    pub(crate) successful_bytes: u64,
}

/// Writes a prepared JPEG to disk, verifies it, and returns the final
/// manifest row with successfully committed JPEG bytes.
pub(crate) fn write_job_to_disk(job: WriteJob) -> WriteOutcome {
    let _memory_permit = job.memory_permit;
    if let Some(parent) = job.destination.parent() {
        if let Err(error) = fs::create_dir_all(parent) {
            return WriteOutcome {
                row: ManifestRow::status_for_provider(&job.metadata.source.provider, &job.panoid, "failed", job.zoom, error.to_string()),
                successful_bytes: 0,
            };
        }
    }
    let temporary = temporary_image_path(&job.destination);
    if let Err(error) = (|| -> std::io::Result<()> {
        use std::io::Write;
        let mut file = fs::File::create(&temporary)?;
        file.write_all(&job.bytes)?;
        file.sync_all()
    })() {
        return WriteOutcome {
            row: ManifestRow::status_for_provider(&job.metadata.source.provider, &job.panoid, "failed", job.zoom, error.to_string()),
            successful_bytes: 0,
        };
    }
    if let Err(message) =
        validate_saved_image_header(&temporary, Some(job.final_width), Some(job.final_height))
    {
        let _ = fs::remove_file(&temporary);
        return WriteOutcome {
            row: ManifestRow::with_metadata_dimensions(
                &job.metadata,
                "failed",
                job.zoom,
                job.filename,
                format!("integrity check failed: {message}"),
                job.final_width,
                job.final_height,
                DepthMapInfo::disabled(),
            ),
            successful_bytes: 0,
        };
    }
    if let Err(error) = atomicwrites::replace_atomic(&temporary, &job.destination) {
        let _ = fs::remove_file(&temporary);
        return WriteOutcome {
            row: ManifestRow::with_metadata_dimensions(
                &job.metadata,
                "failed",
                job.zoom,
                job.filename,
                error.to_string(),
                job.final_width,
                job.final_height,
                DepthMapInfo::disabled(),
            ),
            successful_bytes: 0,
        };
    }
    WriteOutcome {
        successful_bytes: job.bytes.len() as u64,
        row: ManifestRow::with_metadata_dimensions(
            &job.metadata,
            "success",
            job.zoom,
            job.filename,
            "",
            job.final_width,
            job.final_height,
            DepthMapInfo::disabled(),
        ),
    }
}

fn temporary_image_path(destination: &Path) -> PathBuf {
    let filename = destination
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("panorama.jpg");
    destination.with_file_name(format!(".{filename}.panoon-part"))
}

fn validate_saved_image(
    path: &Path,
    expected_width: Option<u32>,
    expected_height: Option<u32>,
) -> std::result::Result<(u32, u32, u64), String> {
    let dimensions = validate_saved_image_header(path, expected_width, expected_height)?;
    let image = image::open(path).map_err(|error| format!("decode failed: {error}"))?;
    if is_near_blank(&image) {
        return Err("near-blank image".to_string());
    }
    Ok(dimensions)
}

pub(crate) fn validate_saved_image_header(
    path: &Path,
    expected_width: Option<u32>,
    expected_height: Option<u32>,
) -> std::result::Result<(u32, u32, u64), String> {
    let metadata = fs::metadata(path).map_err(|_| "missing file".to_string())?;
    let size = metadata.len();
    if size < MIN_JPEG_BYTES {
        return Err(format!("file is too small ({size} B)"));
    }
    let reader = ImageReader::open(path)
        .map_err(|error| format!("open failed: {error}"))?
        .with_guessed_format()
        .map_err(|error| format!("format check failed: {error}"))?;
    let (actual_width, actual_height) = reader
        .into_dimensions()
        .map_err(|error| format!("header decode failed: {error}"))?;
    if let (Some(width), Some(height)) = (expected_width, expected_height) {
        if actual_width != width || actual_height != height {
            return Err(format!(
                "dimension mismatch: expected {width}x{height}, got {actual_width}x{actual_height}"
            ));
        }
    }
    Ok((actual_width, actual_height, size))
}

fn is_near_blank(image: &DynamicImage) -> bool {
    let rgb = image.to_rgb8();
    if rgb.width() == 0 || rgb.height() == 0 {
        return true;
    }
    if rgb.width() == 1 && rgb.height() == 1 {
        return false;
    }
    let mut min = [u8::MAX; 3];
    let mut max = [u8::MIN; 3];
    for pixel in rgb.pixels() {
        for channel in 0..3 {
            let value = pixel[channel];
            min[channel] = min[channel].min(value);
            max[channel] = max[channel].max(value);
        }
    }
    max.iter()
        .zip(min.iter())
        .all(|(hi, lo)| hi.saturating_sub(*lo) <= NEAR_BLANK_MAX_CHANNEL_RANGE)
}

pub fn verify_output_manifest(
    manifest_path: &Path,
    export_report: bool,
) -> Result<VerificationReport> {
    let manifest_dir = manifest_path
        .parent()
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    let mut reader = csv::Reader::from_path(manifest_path)
        .with_context(|| format!("failed to read manifest {}", manifest_path.display()))?;
    let mut report = VerificationReport {
        schema_version: VERIFICATION_SCHEMA_VERSION,
        checked: 0,
        valid: 0,
        missing: 0,
        corrupt: 0,
        dimension_mismatch: 0,
        near_blank: 0,
        exported_path: None,
        rows: Vec::new(),
    };

    for row in reader.deserialize::<ManifestInputRow>() {
        let row = row?;
        if !matches!(row.status.as_str(), "success" | "exists") || row.filename.trim().is_empty() {
            continue;
        }
        report.checked += 1;
        let path = manifest_dir.join(row.filename.trim());
        let expected_width = parse_positive_u32(&row.width);
        let expected_height = parse_positive_u32(&row.height);
        let mut verification_row = VerificationRow {
            panoid: row.panoid,
            filename: row.filename,
            status: "valid".to_string(),
            expected_width,
            expected_height,
            actual_width: None,
            actual_height: None,
            file_size: None,
            message: String::new(),
        };
        match validate_saved_image(&path, expected_width, expected_height) {
            Ok((width, height, size)) => {
                report.valid += 1;
                verification_row.actual_width = Some(width);
                verification_row.actual_height = Some(height);
                verification_row.file_size = Some(size);
            }
            Err(message) => {
                if message.contains("missing") {
                    report.missing += 1;
                    verification_row.status = "missing".to_string();
                } else if message.contains("dimension mismatch") {
                    report.dimension_mismatch += 1;
                    verification_row.status = "dimension_mismatch".to_string();
                } else if message.contains("near-blank") {
                    report.near_blank += 1;
                    verification_row.status = "near_blank".to_string();
                } else {
                    report.corrupt += 1;
                    verification_row.status = "corrupt".to_string();
                }
                verification_row.message = message;
            }
        }
        report.rows.push(verification_row);
    }

    if export_report {
        let report_path = manifest_dir.join("download_verification_report.json");
        report.exported_path = Some(report_path.to_string_lossy().to_string());
        fs::write(&report_path, serde_json::to_vec_pretty(&report)?)?;
    }
    Ok(report)
}

pub(crate) fn parse_positive_u32(value: &str) -> Option<u32> {
    value.trim().parse::<u32>().ok().filter(|value| *value > 0)
}

pub(crate) const DEFAULT_OUTPUT_TEMPLATE: &str = "{lat},{lon}_{year}-{month}_{panoid}_d{heading}_z{zoom}.jpg";

pub(crate) fn render_filename(template: &str, metadata: &PanoramaMetadata, zoom: u8) -> String {
    let mut values = HashMap::new();
    values.insert("provider", if metadata.source.provider.is_empty() { default_provider() } else { metadata.source.provider.clone() });
    values.insert("source_id", metadata.panoid.clone());
    values.insert("lat", format!("{:.8}", metadata.lat));
    values.insert("lon", format!("{:.8}", metadata.lon));
    values.insert("year", metadata.year.to_string());
    values.insert("month", format!("{:02}", metadata.month));
    values.insert("panoid", metadata.panoid.clone());
    values.insert("heading", metadata.heading.to_string());
    values.insert("zoom", zoom.to_string());
    let mut output = if template.trim().is_empty() {
        DEFAULT_OUTPUT_TEMPLATE.to_string()
    } else {
        template.to_string()
    };
    for (key, value) in values {
        output = output.replace(&format!("{{{key}}}"), &value);
    }
    if !output.to_ascii_lowercase().ends_with(".jpg")
        && !output.to_ascii_lowercase().ends_with(".jpeg")
    {
        output.push_str(".jpg");
    }
    sanitize_relative_output_path(&output)
}

pub(crate) fn sanitize_relative_output_path(value: &str) -> String {
    value
        .replace('\\', "/")
        .split('/')
        .filter_map(|part| {
            let sanitized = sanitize_filename_part(part);
            (!sanitized.is_empty()).then_some(sanitized)
        })
        .collect::<Vec<_>>()
        .join("/")
}

fn sanitize_filename_part(value: &str) -> String {
    let mut cleaned = value
        .trim()
        .replace([':', '*', '?', '"', '<', '>', '|'], "_");
    while cleaned.contains("..") {
        cleaned = cleaned.replace("..", "_");
    }
    cleaned
}

pub(crate) fn valid_existing_output(output_dir: &Path, filename: &str) -> bool {
    let Ok(root) = output_dir.canonicalize() else {
        return false;
    };
    let Ok(path) = output_dir.join(filename.replace('\\', "/")).canonicalize() else {
        return false;
    };
    path.starts_with(root)
        && path.is_file()
        && validate_saved_image_header(&path, None, None).is_ok()
}

#[cfg(test)]
pub(crate) fn write_run_summary(
    output_dir: &Path,
    context: &CheckpointContext,
    rows: &[ManifestRow],
    state: &str,
    finished_at_millis: i64,
    manifest_path: Option<&Path>,
    failed_list_path: Option<&Path>,
    failed_retry_path: Option<&Path>,
) -> Result<PathBuf> {
    let summary_path = output_dir.join("download_run_summary.json");
    let counts = manifest_counts(rows, context.panoids.len());
    let area_metadata_file = context
        .config
        .input_paths
        .iter()
        .find(|path| path.to_ascii_lowercase().contains("area-metadata"))
        .cloned();
    let summary = serde_json::json!({
        "schemaVersion": RUN_SUMMARY_SCHEMA_VERSION,
        "taskId": &context.job_id,
        "type": "image-download",
        "state": state,
        "createdAtMillis": context.created_at_millis,
        "finishedAtMillis": finished_at_millis,
        "appVersion": APP_VERSION,
        "serverVersion": "",
        "input": {
            "sourceFiles": &context.config.input_paths,
            "areaMetadataFile": area_metadata_file,
            "sourceCount": context.panoids.len(),
            "inputHash": &context.input_hash,
        },
        "config": {
            "provider": &context.config.provider,
            "mapillary": &context.config.mapillary,
            "sourceSizeMode": &context.config.source_size_mode,
            "zoom": context.config.zoom,
            "resizeWidth": context.config.resize_width,
            "resizeHeight": context.config.resize_height,
            "jpegQuality": context.config.jpeg_quality,
            "workers": context.config.workers,
            "autoWorkers": context.config.auto_workers,
            "metadataRetries": context.config.metadata_retries,
            "tileRetries": context.config.tile_retries,
            "timeoutSecs": context.config.request_timeout_secs,
            "saveDepthMaps": context.config.save_depth_maps,
            "saveDepthMapMetadata": context.config.save_depth_map_metadata,
            "namingTemplate": &context.config.naming_template,
            "overwrite": context.config.overwrite,
        },
        "counts": counts,
        "outputs": {
            "manifestCsv": manifest_path.map(|path| path.to_string_lossy().to_string()),
            "runSummaryJson": summary_path.to_string_lossy().to_string(),
            "failedList": failed_list_path.map(|path| path.to_string_lossy().to_string()),
            "failedRetryJson": failed_retry_path.map(|path| path.to_string_lossy().to_string()),
        },
    });
    write_atomic_output(&summary_path, |file| {
        serde_json::to_writer_pretty(file, &summary)?;
        Ok(())
    })?;
    Ok(summary_path)
}

pub(crate) fn write_atomic_output(path: &Path, write: impl FnOnce(&mut fs::File) -> Result<()>) -> Result<()> {
    let parent = path.parent().ok_or_else(|| anyhow!("保存位置缺少目录：{}", path.display()))?.canonicalize()?;
    let target = parent.join(path.file_name().ok_or_else(|| anyhow!("保存位置缺少文件名：{}", path.display()))?);
    atomicwrites::AtomicFile::new(&target, atomicwrites::AllowOverwrite).write(write)
        .map_err(|error| anyhow!("保存文件失败：{}：{error}", path.display()))
}

#[cfg(test)]
fn manifest_counts(rows: &[ManifestRow], total: usize) -> Value {
    let success = rows.iter().filter(|row| row.status == "success").count();
    let existing = rows.iter().filter(|row| row.status == "exists").count();
    let failed = rows.iter().filter(|row| row.status == "failed").count();
    let no_metadata = rows
        .iter()
        .filter(|row| row.status == "no_metadata")
        .count();
    let no_streetview = rows
        .iter()
        .filter(|row| row.status == "no_streetview")
        .count();
    let cancelled = rows.iter().filter(|row| row.status == "cancelled").count();
    let depth_map_saved = rows
        .iter()
        .filter(|row| row.depth_map_status == "saved")
        .count();
    let depth_map_missing = rows
        .iter()
        .filter(|row| row.depth_map_status == "missing")
        .count();
    let depth_map_error = rows
        .iter()
        .filter(|row| row.depth_map_status == "error")
        .count();
    let depth_map_disabled = rows
        .iter()
        .filter(|row| row.depth_map_status == "disabled")
        .count();
    serde_json::json!({
        "total": total,
        "rows": rows.len(),
        "success": success,
        "existing": existing,
        "failed": failed,
        "noMetadata": no_metadata,
        "noStreetview": no_streetview,
        "cancelled": cancelled,
        "completed": success + existing + failed + no_metadata + no_streetview + cancelled,
        "unfinished": total.saturating_sub(rows.len()),
        "depthMapSaved": depth_map_saved,
        "depthMapMissing": depth_map_missing,
        "depthMapError": depth_map_error,
        "depthMapDisabled": depth_map_disabled,
    })
}

#[cfg(test)]
pub(crate) fn write_outputs(
    output_dir: &Path,
    rows: &[ManifestRow],
) -> Result<(Option<PathBuf>, Option<PathBuf>, Option<PathBuf>)> {
    let manifest_path = output_dir.join("download_manifest.csv");
    // 当前结果更新相同来源的影像，保留其余结果和仍待重试的记录。
    let current_ids: HashSet<(&str, &str)> = rows.iter().filter(|row| row.status != "cancelled")
        .map(|row| (row.provider.as_str(), row.panoid.as_str())).collect();
    let previous = if manifest_path.exists() {
        csv::Reader::from_path(&manifest_path)
            .with_context(|| format!("无法读取已有下载清单：{}", manifest_path.display()))?
            .deserialize::<ManifestRow>()
            .collect::<std::result::Result<Vec<_>, _>>()?
            .into_iter()
            .filter(|row| !current_ids.contains(&(row.provider.as_str(), row.panoid.as_str())))
            .collect::<Vec<_>>()
    } else { Vec::new() };
    let retained_ids: HashSet<(&str, &str)> = previous.iter().map(|row| (row.provider.as_str(), row.panoid.as_str())).collect();
    let saved_rows = rows.iter()
        .filter(|row| row.status != "cancelled" || !retained_ids.contains(&(row.provider.as_str(), row.panoid.as_str())))
        .chain(previous.iter()).collect::<Vec<_>>();
    write_atomic_output(&manifest_path, |file| {
        let mut writer = csv::Writer::from_writer(file);
        for row in &saved_rows {
            writer.serialize(row)?;
        }
        writer.flush()?;
        Ok(())
    })?;
    let failed_entries: Vec<FailedRetryEntry> = saved_rows.iter()
        .filter(|row| {
            matches!(
                row.status.as_str(),
                "failed" | "no_metadata" | "no_streetview"
            )
        })
        .map(|row| FailedRetryEntry {
            provider: row.provider.clone(),
            panoid: row.panoid.clone(),
            category: if row.failure_category.is_empty() {
                row.status.clone()
            } else {
                row.failure_category.clone()
            },
            stage: if row.failure_stage.is_empty() {
                row.stage.clone()
            } else {
                row.failure_stage.clone()
            },
            message: row.error.clone(),
            attempts: 1,
        })
        .collect();
    let failed_path = output_dir.join("failed_panoids.txt");
    write_atomic_output(&failed_path, |file| {
        use std::io::Write;
        for entry in &failed_entries { writeln!(file, "{}", entry.panoid)?; }
        Ok(())
    })?;
    let failed_retry_path = output_dir.join("failed_retries.json");
    write_atomic_output(&failed_retry_path, |file| {
        serde_json::to_writer_pretty(file, &failed_entries)?;
        Ok(())
    })?;
    Ok((Some(manifest_path), (!failed_entries.is_empty()).then_some(failed_path),
        (!failed_entries.is_empty()).then_some(failed_retry_path)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::test_support::{manifest_metadata, metadata, temp_dir, write_test_jpeg};

    #[test]
    fn writer_failure_preserves_context_and_records_no_successful_bytes() {
        let output = temp_dir("writer-failure-accounting");
        let blocking_file = output.join("not-a-directory");
        fs::write(&blocking_file, b"block child creation").unwrap();
        let outcome = write_job_to_disk(WriteJob {
            panoid: "writerFailurePanoid123".to_string(),
            filename: "child.jpg".to_string(),
            destination: blocking_file.join("child.jpg"),
            metadata: metadata(),
            bytes: vec![1, 2, 3],
            final_width: 256,
            final_height: 128,
            zoom: 4,
            memory_permit: None,
        });

        assert_eq!(outcome.row.panoid, "writerFailurePanoid123");
        assert_eq!(outcome.row.status, "failed");
        assert_eq!(outcome.row.zoom, "4");
        assert_eq!(outcome.successful_bytes, 0);
        let _ = fs::remove_dir_all(output);
    }

    #[test]
    fn writer_success_reports_the_verified_jpeg_size() {
        let output = temp_dir("writer-success-accounting");
        let source = output.join("source.jpg");
        write_test_jpeg(&source, 256, 128, false);
        let bytes = fs::read(&source).unwrap();
        let expected_bytes = bytes.len() as u64;
        let outcome = write_job_to_disk(WriteJob {
            panoid: "writerSuccessPanoid123".to_string(),
            filename: "result.jpg".to_string(),
            destination: output.join("result.jpg"),
            metadata: metadata(),
            bytes,
            final_width: 256,
            final_height: 128,
            zoom: 3,
            memory_permit: None,
        });

        assert_eq!(outcome.row.status, "success");
        assert_eq!(outcome.successful_bytes, expected_bytes);
        assert_eq!(
            fs::metadata(output.join("result.jpg")).unwrap().len(),
            expected_bytes
        );
        let _ = fs::remove_dir_all(output);
    }

    #[test]
    fn folder_template_preserves_safe_relative_subdirectories() {
        let rendered = render_filename(
            "{year}-{month}/../bad:name/{panoid}_z{zoom}",
            &metadata(),
            3,
        );
        assert_eq!(rendered, "2024-08/_/bad_name/XoqMpBltkgKHqLEhej0Rsg_z3.jpg");
    }

    #[test]
    fn manifest_rows_and_checkpoint_include_stage_breakdown() {
        let output = temp_dir("stage-breakdown");
        let panoid = "XoqMpBltkgKHqLEhej0Rsg";
        let success = ManifestRow::with_metadata_dimensions(
            &metadata(),
            "success",
            3,
            "ok.jpg",
            "",
            4096,
            2048,
            DepthMapInfo::disabled(),
        );
        let failed = ManifestRow::status_only(panoid, "failed", 3, "tile x=0 y=0 failed: timeout");
        let rows = vec![success.clone(), failed.clone()];
        let (manifest_path, _, retry_path) = write_outputs(&output, &rows).unwrap();
        let manifest_text = fs::read_to_string(manifest_path.unwrap()).unwrap();
        assert!(manifest_text.contains("schemaVersion"));
        assert!(manifest_text.contains("stage"));
        assert!(manifest_text.contains("failure_stage"));
        assert!(manifest_text.contains("failure_category"));
        let retries: Vec<FailedRetryEntry> =
            serde_json::from_slice(&fs::read(retry_path.as_ref().unwrap()).unwrap()).unwrap();
        assert_eq!(retries[0].category, "tile_error");
        assert_eq!(failed.failure_stage, "tiles");
        assert_eq!(failed.failure_category, "tile_error");

        let config = JobConfig {
            inline_panoids: format!("{panoid}\n"),
            output_dir: output.to_string_lossy().to_string(),
            ..JobConfig::default()
        };
        let panoids = vec![panoid.to_string()];
        let context = CheckpointContext {
            path: checkpoint_path(&output, "job-stage-breakdown"),
            job_id: "job-stage-breakdown".to_string(),
            config: config.clone(),
            input_hash: checkpoint_input_hash(&config, &panoids),
            panoids: panoids.clone(),
            created_at_millis: Utc::now().timestamp_millis(),
            last_written_completed: Mutex::new((0, Instant::now())),
        };
        write_download_checkpoint(&context, &rows, "running", "tiles", None, None, None, None)
            .unwrap();
        let checkpoint: DownloadCheckpoint =
            serde_json::from_slice(&fs::read(&context.path).unwrap()).unwrap();
        assert_eq!(checkpoint.schema_version, 2);
        assert_eq!(checkpoint.stage, "tiles");
        assert!(checkpoint
            .stage_progress
            .iter()
            .any(|stage| stage.key == "tiles" && stage.failed == 1));

        let summary_path = write_run_summary(
            &output,
            &context,
            &rows,
            "failed",
            Utc::now().timestamp_millis(),
            None,
            None,
            retry_path.as_deref(),
        )
        .unwrap();
        let summary: Value = serde_json::from_slice(&fs::read(summary_path).unwrap()).unwrap();
        assert_eq!(summary["schemaVersion"], RUN_SUMMARY_SCHEMA_VERSION);
        assert_eq!(summary["taskId"], "job-stage-breakdown");
        assert_eq!(summary["appVersion"], APP_VERSION);
        assert!(summary["serverVersion"].is_string());
        assert_eq!(summary["counts"]["total"], 1);
        assert_eq!(summary["counts"]["rows"], 2);
        assert!(summary["outputs"]["runSummaryJson"].is_string());
        let _ = fs::remove_dir_all(output);
    }

    #[test]
    fn verify_output_manifest_reports_integrity_categories_and_exports_json() {
        let output = temp_dir("verify-output");
        write_test_jpeg(&output.join("valid.jpg"), 128, 64, false);
        write_test_jpeg(&output.join("wrong-size.jpg"), 128, 64, false);
        write_test_jpeg(&output.join("blank.jpg"), 512, 256, true);
        fs::write(
            output.join("corrupt.jpg"),
            vec![b'x'; MIN_JPEG_BYTES as usize + 16],
        )
        .unwrap();

        let rows = vec![
            ManifestRow::with_metadata_dimensions(
                &manifest_metadata("valid-panoid", 128, 64),
                "success",
                3,
                "valid.jpg",
                "",
                128,
                64,
                DepthMapInfo::disabled(),
            ),
            ManifestRow::with_metadata_dimensions(
                &manifest_metadata("missing-panoid", 128, 64),
                "success",
                3,
                "missing.jpg",
                "",
                128,
                64,
                DepthMapInfo::disabled(),
            ),
            ManifestRow::with_metadata_dimensions(
                &manifest_metadata("corrupt-panoid", 128, 64),
                "success",
                3,
                "corrupt.jpg",
                "",
                128,
                64,
                DepthMapInfo::disabled(),
            ),
            ManifestRow::with_metadata_dimensions(
                &manifest_metadata("wrong-size-panoid", 64, 32),
                "success",
                3,
                "wrong-size.jpg",
                "",
                64,
                32,
                DepthMapInfo::disabled(),
            ),
            ManifestRow::with_metadata_dimensions(
                &manifest_metadata("blank-panoid", 512, 256),
                "success",
                3,
                "blank.jpg",
                "",
                512,
                256,
                DepthMapInfo::disabled(),
            ),
            ManifestRow::status_only("failed-panoid", "failed", 3, "tile failed"),
        ];
        let (manifest_path, _, _) = write_outputs(&output, &rows).unwrap();
        let report = verify_output_manifest(manifest_path.as_deref().unwrap(), true).unwrap();

        assert_eq!(report.schema_version, VERIFICATION_SCHEMA_VERSION);
        assert_eq!(report.checked, 5);
        assert_eq!(report.valid, 1);
        assert_eq!(report.missing, 1);
        assert_eq!(report.corrupt, 1);
        assert_eq!(report.dimension_mismatch, 1);
        assert_eq!(report.near_blank, 1);
        assert_eq!(report.rows.len(), 5);
        let exported = report.exported_path.unwrap();
        let exported_json: Value = serde_json::from_slice(&fs::read(exported).unwrap()).unwrap();
        assert_eq!(exported_json["schemaVersion"], VERIFICATION_SCHEMA_VERSION);
        assert_eq!(exported_json["nearBlank"], 1);
        let _ = fs::remove_dir_all(output);
    }
}
