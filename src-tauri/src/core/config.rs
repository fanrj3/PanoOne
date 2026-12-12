//! Source parsing, preflight validation, worker/tile concurrency tuning,
//! and the defaults shared by every entry point.

use super::*;

pub fn default_provider() -> String {
    "google".to_string()
}

pub fn default_source_size_mode() -> String {
    "manual".to_string()
}

/// GSV downloads run as Kernel acquisition tasks (`/v2/acquisitions`) since M5;
/// the in-process engine, the LAN room and Workers no longer download GSV.
pub const GSV_ACQUISITION_ONLY: &str = "GSV 下载改由采集任务执行，这个下载入口不再支持 GSV";
pub const GSV_IDS_IN_PLUGIN: &str = "GSV ID 改由 GSV 插件解析（本机服务的 /v2/sources/gsv/parse-ids）";

/// Edge of a GSV tile, for the request and memory estimates of a preflight.
const TILE_SIZE: u32 = 512;

pub fn validate_download_source(config: &JobConfig) -> Result<()> {
    if !matches!(config.source_size_mode.as_str(), "manual" | "auto") {
        return Err(anyhow!("来源尺寸选择方式必须为 manual 或 auto"));
    }
    match config.provider.as_str() {
        "google" => Err(anyhow!(GSV_ACQUISITION_ONLY)),
        "mapillary" => mapillary::validate(config),
        _ => Err(anyhow!("不支持的数据来源：{}", config.provider)),
    }
}

const TILE_CONCURRENCY_PER_PANO_ENV: &str = "PANOON_TILE_CONCURRENCY_PER_PANO";

const TILE_CONCURRENCY_GLOBAL_ENV: &str = "PANOON_TILE_CONCURRENCY_GLOBAL";

const TILE_CONCURRENCY_PER_PANO_DEFAULT: usize = 8;

const TILE_CONCURRENCY_PER_PANO_MAX: usize = 32;

const TILE_CONCURRENCY_GLOBAL_DEFAULT: usize = 64;

const TILE_CONCURRENCY_GLOBAL_MAX: usize = 256;

const METADATA_CONCURRENCY_ENV: &str = "PANOON_METADATA_CONCURRENCY";

const METADATA_CONCURRENCY_DEFAULT: usize = 8;

const METADATA_CONCURRENCY_MAX: usize = 64;

const IMAGE_PROCESSING_CONCURRENCY_ENV: &str = "PANOON_IMAGE_PROCESSING_CONCURRENCY";

const IMAGE_PROCESSING_CONCURRENCY_MAX: usize = 16;

const WRITE_QUEUE_CAPACITY_ENV: &str = "PANOON_WRITE_QUEUE_CAPACITY";

const WRITE_QUEUE_CAPACITY_DEFAULT: usize = 16;

const WRITE_QUEUE_CAPACITY_MAX: usize = 64;


static GLOBAL_IMAGE_PROCESSING_SEMAPHORE: OnceLock<Arc<Semaphore>> = OnceLock::new();

static GLOBAL_METADATA_SEMAPHORE: OnceLock<Arc<Semaphore>> = OnceLock::new();

struct ImageMemoryBudget {
    semaphore: Arc<Semaphore>,
    mebibytes: u32,
}

static IMAGE_MEMORY_BUDGET: OnceLock<std::result::Result<ImageMemoryBudget, String>> = OnceLock::new();

fn image_memory_budget() -> Result<&'static ImageMemoryBudget> {
    IMAGE_MEMORY_BUDGET.get_or_init(|| {
        let mebibytes = match env::var("PANOON_IMAGE_MEMORY_MIB") {
            Ok(value) => value.parse::<u32>().map_err(|_| "PANOON_IMAGE_MEMORY_MIB 必须为整数".to_string())?,
            Err(env::VarError::NotPresent) => 2048,
            Err(error) => return Err(error.to_string()),
        };
        if !(64..=65536).contains(&mebibytes) {
            return Err("PANOON_IMAGE_MEMORY_MIB 必须处于 64 至 65536 范围内".to_string());
        }
        Ok(ImageMemoryBudget { semaphore: Arc::new(Semaphore::new(mebibytes as usize)), mebibytes })
    }).as_ref().map_err(|error| anyhow!(error.clone()))
}

pub(crate) fn estimated_image_memory_mib(
    width: u32,
    height: u32,
    resize_width: Option<u32>,
    resize_height: Option<u32>,
    additional_bytes: u64,
) -> Result<u32> {
    if width == 0 || height == 0 { return Err(anyhow!("影像尺寸必须大于零")); }
    let (output_width, output_height) = match (resize_width, resize_height) {
        (Some(w), Some(h)) if w > 0 && h > 0 => (w, h),
        _ => (width, height),
    };
    // 计算解码图像、RGB 转换、编码结果以及 Lanczos 中间缓冲区的占用。
    let source = u64::from(width) * u64::from(height);
    let output = u64::from(output_width) * u64::from(output_height);
    let intermediate = if (width, height) != (output_width, output_height) {
        u64::from(width) * u64::from(output_height)
    } else { 0 };
    let bytes = source.checked_mul(8)
        .and_then(|value| value.checked_add(output.checked_mul(8)?))
        .and_then(|value| value.checked_add(intermediate.checked_mul(16)?))
        .and_then(|value| value.checked_add(additional_bytes))
        .ok_or_else(|| anyhow!("影像尺寸超过内存计算范围"))?;
    u32::try_from(bytes.div_ceil(1024 * 1024).max(1)).map_err(|_| anyhow!("影像需要的内存超过允许范围"))
}

pub(crate) async fn acquire_image_memory(
    width: u32,
    height: u32,
    resize_width: Option<u32>,
    resize_height: Option<u32>,
    additional_bytes: u64,
    cancel: &AtomicBool,
) -> Result<tokio::sync::OwnedSemaphorePermit> {
    tokio::select! {
        biased;
        _ = wait_for_cancel(cancel) => Err(anyhow!("cancelled")),
        permit = image_memory_permit(width, height, resize_width, resize_height, additional_bytes) => permit,
    }
}

pub(super) async fn image_memory_permit(
    width: u32,
    height: u32,
    resize_width: Option<u32>,
    resize_height: Option<u32>,
    additional_bytes: u64,
) -> Result<tokio::sync::OwnedSemaphorePermit> {
    let budget = image_memory_budget()?;
    let required = checked_image_memory_mib(width, height, resize_width, resize_height, additional_bytes)?;
    Arc::clone(&budget.semaphore).acquire_many_owned(required).await
        .map_err(|_| anyhow!("图片内存许可已经关闭"))
}

pub(super) fn checked_image_memory_mib(
    width: u32,
    height: u32,
    resize_width: Option<u32>,
    resize_height: Option<u32>,
    additional_bytes: u64,
) -> Result<u32> {
    let budget = image_memory_budget()?;
    let required = estimated_image_memory_mib(width, height, resize_width, resize_height, additional_bytes)?;
    if required > budget.mebibytes {
        return Err(anyhow!("影像处理预计需要 {required} MiB，超过当前 {} MiB 限制；请通过 PANOON_IMAGE_MEMORY_MIB 设置可用内存", budget.mebibytes));
    }
    Ok(required)
}

pub fn parse_panoids_from_config(config: &JobConfig) -> Result<ParseResult> {
    if config.provider == "mapillary" {
        return mapillary::parse_sources(config);
    }
    if config.provider == "google" {
        return Err(anyhow!(GSV_IDS_IN_PLUGIN));
    }
    Err(anyhow!("不支持的数据来源：{}", config.provider))
}

/// GSV IDs from the input files and inline text, read by the GSV plugin on the
/// local service (M5). Reading the files stays here.
pub async fn parse_gsv_ids(client: &crate::kernel_api::KernelClient, config: &JobConfig) -> Result<ParseResult, String> {
    let mut texts = Vec::new();
    for path in &config.input_paths {
        let text = tokio::fs::read_to_string(path).await.map_err(|error| format!("failed to read {path}: {error}"))?;
        let name = Path::new(path).file_name().and_then(|value| value.to_str()).map(str::to_string);
        texts.push((name, text));
    }
    if !config.inline_panoids.trim().is_empty() {
        texts.push((None, config.inline_panoids.clone()));
    }
    let parsed = crate::kernel_api::parse_source_ids(client, "gsv", &texts).await?;
    let invalid_lines = parsed.invalid.iter().take(MAX_INVALID_PANOID_LINES).map(|line| InvalidPanoIdLine {
        line: line.line,
        source: line.label.clone(),
        input: line.source.chars().take(120).collect(),
        error: line.reason.clone(),
    }).collect();
    Ok(ParseResult {
        count: parsed.ids.len(),
        duplicate_count: parsed.duplicates,
        invalid_count: parsed.invalid.len(),
        sample: parsed.ids.iter().take(8).cloned().collect(),
        panoids: parsed.ids,
        invalid_lines,
    })
}

/// How many per-line rejections are returned to the UI; the total count is still
/// reported in `invalid_count` when this cap is hit.
const MAX_INVALID_PANOID_LINES: usize = 50;

/// `parsed` holds IDs read elsewhere: GSV IDs come from the GSV plugin.
pub fn inspect_download_config(config: &JobConfig, parsed: Option<ParseResult>) -> Result<(ParseResult, ConfigPreflight)> {
    let parsed = if let Some(job) = DownloadIndex::find_job(Path::new(&config.output_dir), config, None)? {
        ParseResult { count: job.summary.total, duplicate_count: 0, invalid_count: 0,
            sample: Vec::new(), panoids: Vec::new(), invalid_lines: Vec::new() }
    } else if let Some(parsed) = parsed {
        parsed
    } else {
        parse_panoids_from_config(config)?
    };
    let preflight = preflight_config(config, &parsed);
    Ok((parsed, preflight))
}

pub fn preflight_config(config: &JobConfig, parsed: &ParseResult) -> ConfigPreflight {
    let template_unknown_tokens = find_unknown_template_tokens(&config.naming_template);
    let (output_dir_status, output_dir_message) = inspect_output_dir(&config.output_dir);
    let output_dir = Path::new(config.output_dir.trim());
    let indexed = DownloadIndex::find_job(output_dir, config, None);
    let index_error = indexed.as_ref().err().map(|error| format!("无法读取下载索引：{error:#}"));
    let indexed = indexed.ok().flatten();
    let existing_matching_count = if config.overwrite { 0 } else {
        indexed.as_ref().map_or(0, |job| job.summary.success + job.summary.exists)
    };
    let resumable_checkpoint = if let Some(job) = indexed {
        Some(DownloadCheckpointSummary {
            job_id: job.job_id, state: job.summary.state,
            checkpoint_path: DownloadIndex::path(output_dir).to_string_lossy().into(),
            updated_at_millis: job.summary.updated_at_millis, total: job.summary.total,
            completed: job.summary.success, skipped_existing: job.summary.exists,
            failed: job.summary.failed + job.summary.no_metadata + job.summary.no_streetview,
            unfinished: job.summary.total.saturating_sub(job.summary.success + job.summary.exists),
        })
    } else if output_dir.is_dir() && !DownloadIndex::path(output_dir).is_file() {
        find_resumable_checkpoint(output_dir, &checkpoint_input_hash(config, &parsed.panoids))
    } else {
        None
    };
    let normalized_workers = effective_worker_count(config, parsed.count);
    let normalized_jpeg_quality = config.jpeg_quality.clamp(50, 100);
    let normalized_timeout_secs = config.request_timeout_secs.max(5);
    let estimated_tile_requests = if config.provider == "mapillary" { parsed.count } else if config.source_size_mode == "auto" { 0 } else { estimate_tiles_per_panoid(config.zoom) * parsed.count };
    let estimated_pixels_per_panoid = if config.provider == "mapillary" || config.source_size_mode == "auto" { 0 } else { estimate_pixels_per_panoid(config.zoom) };
    let mut warnings = Vec::new();
    if let Some(error) = &index_error { warnings.push(error.clone()); }
    if config.source_size_mode == "auto" {
        warnings.push("自动来源尺寸将在读取每张影像元信息后确定。".to_string());
    }
    if config.auto_workers {
        warnings.push(format!(
            "Auto workers selected {normalized_workers} workers."
        ));
    } else if config.workers != normalized_workers {
        warnings.push(format!("Workers will be clamped to {normalized_workers}."));
    }
    if config.jpeg_quality != normalized_jpeg_quality {
        warnings.push(format!(
            "JPEG quality will be clamped to {normalized_jpeg_quality}."
        ));
    }
    if config.request_timeout_secs != normalized_timeout_secs {
        warnings.push(format!(
            "Timeout will be raised to {normalized_timeout_secs} seconds."
        ));
    }
    if parsed.duplicate_count > 0 {
        warnings.push(format!(
            "{} duplicate panoids will be skipped.",
            parsed.duplicate_count
        ));
    }
    if parsed.invalid_count > 0 {
        warnings.push(format!(
            "{} non-panoid lines were ignored.",
            parsed.invalid_count
        ));
    }
    if existing_matching_count > 0 && !config.overwrite {
        warnings.push(format!(
            "{existing_matching_count} existing matching files will be skipped."
        ));
    }
    if let Some(checkpoint) = &resumable_checkpoint {
        warnings.push(format!(
            "Resumable checkpoint found: {} completed, {} unfinished.",
            checkpoint.completed, checkpoint.unfinished
        ));
    }
    if !template_unknown_tokens.is_empty() {
        warnings.push(format!(
            "Unknown naming tokens: {}.",
            template_unknown_tokens.join(", ")
        ));
    }
    if config.provider == "mapillary" {
        if let Err(error) = mapillary::validate(config) {
            warnings.push(error.to_string());
        }
    }
    let can_start = (parsed.count > 0 || (config.provider == "mapillary" && config.mapillary.bbox.is_some()))
        && index_error.is_none()
        && (config.provider != "mapillary" || mapillary::validate(config).is_ok())
        && output_dir_status != "missing"
        && output_dir_status != "blocked"
        && template_unknown_tokens.is_empty();
    ConfigPreflight {
        can_start,
        source_count: parsed.count,
        duplicate_count: parsed.duplicate_count,
        invalid_count: parsed.invalid_count,
        existing_matching_count,
        warnings,
        template_unknown_tokens,
        estimated_tile_requests,
        estimated_pixels_per_panoid,
        normalized_workers,
        normalized_jpeg_quality,
        normalized_timeout_secs,
        output_dir_status,
        output_dir_message,
        resumable_checkpoint,
    }
}

pub fn find_unknown_template_tokens(template: &str) -> Vec<String> {
    let allowed = HashSet::from(["lat", "lon", "year", "month", "panoid", "heading", "zoom", "provider", "source_id"]);
    Regex::new(r"\{([^}]+)\}")
        .unwrap()
        .captures_iter(template)
        .filter_map(|capture| capture.get(1).map(|value| value.as_str().to_string()))
        .filter(|token| !allowed.contains(token.as_str()))
        .collect()
}

fn inspect_output_dir(value: &str) -> (String, String) {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return (
            "missing".to_string(),
            "Choose an output directory before starting.".to_string(),
        );
    }
    let path = Path::new(trimmed);
    if path.exists() {
        if path.is_dir() {
            return (
                "ready".to_string(),
                "Output directory already exists.".to_string(),
            );
        }
        return (
            "blocked".to_string(),
            "Output path exists but is not a directory.".to_string(),
        );
    }
    if path.parent().is_some_and(Path::exists) {
        return (
            "creatable".to_string(),
            "Output directory will be created.".to_string(),
        );
    }
    (
        "blocked".to_string(),
        "Parent directory does not exist.".to_string(),
    )
}

fn estimate_tiles_per_panoid(zoom: u8) -> usize {
    let zoom = zoom.clamp(0, 6) as usize;
    let columns = 2usize.pow(zoom as u32);
    let rows = 2usize.pow(zoom.saturating_sub(1) as u32).max(1);
    columns * rows
}

fn estimate_pixels_per_panoid(zoom: u8) -> u64 {
    estimate_tiles_per_panoid(zoom) as u64 * u64::from(TILE_SIZE) * u64::from(TILE_SIZE)
}

pub fn effective_worker_count(config: &JobConfig, source_count: usize) -> usize {
    if !config.auto_workers {
        return config.workers.clamp(1, 256);
    }
    match source_count {
        0..=24 => 6,
        25..=199 => 12,
        200..=999 => 20,
        1_000..=4_999 => 32,
        _ => 48,
    }
}

fn normalize_positive_usize(value: Option<&str>, default: usize, max: usize) -> usize {
    value
        .and_then(|value| value.trim().parse::<usize>().ok())
        .filter(|value| *value > 0)
        .map(|value| value.min(max))
        .unwrap_or(default)
}

fn parse_positive_env_usize(name: &str, default: usize, max: usize) -> usize {
    let value = env::var(name).ok();
    normalize_positive_usize(value.as_deref(), default, max)
}

/// Fair-share tile concurrency. A single panorama can use the full 32-request
/// window, while batches retain the global request cap.
fn fair_share_tile_concurrency(global_limit: usize, active_panoramas: usize) -> usize {
    global_limit.div_ceil(active_panoramas.max(1)).clamp(
        TILE_CONCURRENCY_PER_PANO_DEFAULT,
        TILE_CONCURRENCY_PER_PANO_MAX,
    )
}

pub(crate) fn tile_concurrency_per_pano(active_panoramas: usize) -> usize {
    if env::var(TILE_CONCURRENCY_PER_PANO_ENV).is_ok() {
        return parse_positive_env_usize(
            TILE_CONCURRENCY_PER_PANO_ENV,
            TILE_CONCURRENCY_PER_PANO_DEFAULT,
            TILE_CONCURRENCY_PER_PANO_MAX,
        );
    }
    fair_share_tile_concurrency(tile_concurrency_global(), active_panoramas)
}

/// Global cap on concurrent tile requests across all workers; keeps the
/// pipeline full while staying polite to the tile CDN.
pub(crate) fn tile_concurrency_global() -> usize {
    parse_positive_env_usize(
        TILE_CONCURRENCY_GLOBAL_ENV,
        TILE_CONCURRENCY_GLOBAL_DEFAULT,
        TILE_CONCURRENCY_GLOBAL_MAX,
    )
}

/// Bounded size of the downloader-to-writer queue; backpressure pauses download
/// workers when the writer is slower than the network.
pub(crate) fn write_queue_capacity() -> usize {
    parse_positive_env_usize(
        WRITE_QUEUE_CAPACITY_ENV,
        WRITE_QUEUE_CAPACITY_DEFAULT,
        WRITE_QUEUE_CAPACITY_MAX,
    )
}

fn image_processing_concurrency() -> usize {
    let default = std::thread::available_parallelism()
        .map(|value| (value.get() / 2).clamp(1, 4))
        .unwrap_or(2);
    parse_positive_env_usize(
        IMAGE_PROCESSING_CONCURRENCY_ENV,
        default,
        IMAGE_PROCESSING_CONCURRENCY_MAX,
    )
}

fn metadata_concurrency() -> usize {
    parse_positive_env_usize(
        METADATA_CONCURRENCY_ENV,
        METADATA_CONCURRENCY_DEFAULT,
        METADATA_CONCURRENCY_MAX,
    )
}

/// Cap concurrent Google metadata requests separately from tile requests.
///
/// A photometa response is around 360 KB. Letting every worker request it at
/// once (48 × 360 KB) starved the first panorama's tiles and made the first
/// image appear minutes after the task started. A small metadata window keeps
/// the tile pipeline moving and gets the first preview on screen quickly.
pub(crate) fn global_metadata_semaphore() -> Arc<Semaphore> {
    Arc::clone(
        GLOBAL_METADATA_SEMAPHORE
            .get_or_init(|| Arc::new(Semaphore::new(metadata_concurrency()))),
    )
}

pub(crate) fn global_image_processing_semaphore() -> Arc<Semaphore> {
    Arc::clone(
        GLOBAL_IMAGE_PROCESSING_SEMAPHORE
            .get_or_init(|| Arc::new(Semaphore::new(image_processing_concurrency()))),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_memory_estimate_checks_dimensions_and_resize_buffers() {
        assert_eq!(estimated_image_memory_mib(1024, 1024, None, None, 0).unwrap(), 16);
        assert_eq!(estimated_image_memory_mib(1024, 1024, Some(512), Some(512), 0).unwrap(), 18);
        assert!(estimated_image_memory_mib(0, 1024, None, None, 0).is_err());
        assert!(estimated_image_memory_mib(u32::MAX, u32::MAX, None, None, 0).is_err());
    }

    #[tokio::test]
    async fn image_memory_wait_cancels_and_releases_permits() -> Result<()> {
        let budget = image_memory_budget()?;
        let held = Arc::clone(&budget.semaphore).acquire_many_owned(budget.mebibytes).await?;
        let cancel = AtomicBool::new(false);
        let waiting = acquire_image_memory(1024, 1024, None, None, 0, &cancel);
        tokio::pin!(waiting);
        assert!(tokio::time::timeout(Duration::from_millis(50), &mut waiting).await.is_err());
        cancel.store(true, Ordering::SeqCst);
        assert!(tokio::time::timeout(Duration::from_secs(1), &mut waiting).await?.is_err());
        drop(held);
        cancel.store(false, Ordering::SeqCst);
        let permit = acquire_image_memory(1024, 1024, None, None, 0, &cancel).await?;
        assert_eq!(budget.semaphore.available_permits(), budget.mebibytes as usize - 16);
        drop(permit);
        assert_eq!(budget.semaphore.available_permits(), budget.mebibytes as usize);
        Ok(())
    }
    use crate::core::test_support::temp_dir;

    #[test]
    fn pipeline_limits_use_defaults_and_hard_upper_bounds() {
        assert_eq!(normalize_positive_usize(None, 8, 32), 8);
        assert_eq!(normalize_positive_usize(Some(""), 8, 32), 8);
        assert_eq!(normalize_positive_usize(Some("0"), 8, 32), 8);
        assert_eq!(normalize_positive_usize(Some("invalid"), 8, 32), 8);
        assert_eq!(normalize_positive_usize(Some(" 12 "), 8, 32), 12);
        assert_eq!(normalize_positive_usize(Some("999"), 8, 32), 32);
        assert_eq!(fair_share_tile_concurrency(64, 1), 32);
        assert_eq!(fair_share_tile_concurrency(64, 2), 32);
        assert_eq!(fair_share_tile_concurrency(64, 4), 16);
        assert_eq!(fair_share_tile_concurrency(64, 8), 8);
        assert_eq!(fair_share_tile_concurrency(64, 64), 8);
    }

    #[test]
    fn preflight_reports_warnings_estimates_and_normalized_values() {
        let output = temp_dir("preflight").join("new-output");
        let config = JobConfig {
            inline_panoids: "XoqMpBltkgKHqLEhej0Rsg\n".to_string(),
            output_dir: output.to_string_lossy().to_string(),
            workers: 999,
            jpeg_quality: 120,
            request_timeout_secs: 1,
            naming_template: "{panoid}_{bad}.jpg".to_string(),
            ..JobConfig::default()
        };
        let panoids = vec!["XoqMpBltkgKHqLEhej0Rsg".to_string()];
        let parsed = ParseResult { count: 1, duplicate_count: 0, invalid_count: 0, sample: panoids.clone(),
            panoids, invalid_lines: Vec::new() };
        let report = preflight_config(&config, &parsed);
        assert!(!report.can_start);
        assert_eq!(report.normalized_workers, 256);
        assert_eq!(report.normalized_jpeg_quality, 100);
        assert_eq!(report.normalized_timeout_secs, 5);
        assert_eq!(report.template_unknown_tokens, vec!["bad"]);
        assert_eq!(report.output_dir_status, "creatable");
        assert_eq!(report.estimated_tile_requests, 32);
        assert!(report
            .warnings
            .iter()
            .any(|item| item.contains("Unknown naming tokens")));
        let _ = fs::remove_dir_all(output.parent().unwrap());
    }

    #[test]
    fn auto_workers_are_selected_from_source_count() {
        let mut config = JobConfig {
            auto_workers: true,
            ..JobConfig::default()
        };
        assert_eq!(effective_worker_count(&config, 10), 6);
        assert_eq!(effective_worker_count(&config, 500), 20);
        assert_eq!(effective_worker_count(&config, 5_000), 48);
        config.auto_workers = false;
        config.workers = 300;
        assert_eq!(effective_worker_count(&config, 5_000), 256);
    }

    #[test]
    fn unknown_template_tokens_are_reported() {
        assert_eq!(
            find_unknown_template_tokens("{panoid}_{camera}_{zoom}_{bad}"),
            vec!["camera", "bad"]
        );
    }
}
