//! Download-job data model: configuration, result rows, snapshots, and
//! manifest/checkpoint records. These serde shapes are the contract shared
//! by the desktop app, the TUI, and the worker binary.

use super::*;

const MANIFEST_SCHEMA_VERSION: u32 = 1;

pub type SharedSnapshot = Arc<Mutex<JobSnapshot>>;

pub(crate) const DOWNLOAD_STAGES: [(&str, &str); 5] = [
    ("preflight", "Preflight"),
    ("metadata", "Metadata"),
    ("tiles", "Tiles"),
    ("write", "Write"),
    ("done", "Done"),
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobConfig {
    #[serde(skip)]
    pub indexed_output: bool,
    #[serde(default)]
    pub diagnostics_context: serde_json::Value,
    #[serde(default = "default_provider")]
    pub provider: String,
    #[serde(default)]
    pub mapillary: MapillaryOptions,
    pub input_paths: Vec<String>,
    pub inline_panoids: String,
    pub output_dir: String,
    #[serde(default = "default_source_size_mode")]
    pub source_size_mode: String,
    pub zoom: u8,
    pub resize_width: Option<u32>,
    pub resize_height: Option<u32>,
    pub workers: usize,
    #[serde(default)]
    pub auto_workers: bool,
    pub overwrite: bool,
    pub metadata_retries: u32,
    pub tile_retries: u32,
    pub request_timeout_secs: u64,
    pub jpeg_quality: u8,
    #[serde(default)]
    pub panorama_metadata: PanoramaMetadataOptions,
    #[serde(default)]
    pub save_depth_maps: bool,
    pub save_depth_map_metadata: bool,
    pub naming_template: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proxy_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub no_proxy: Option<String>,
}

impl<'de> Deserialize<'de> for JobConfig {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Input {
            #[serde(default)]
            diagnostics_context: serde_json::Value,
            #[serde(default = "default_provider")]
            provider: String,
            #[serde(default)]
            mapillary: MapillaryOptions,
            input_paths: Vec<String>,
            inline_panoids: String,
            output_dir: String,
            #[serde(default = "default_source_size_mode")]
            source_size_mode: String,
            zoom: u8,
            resize_width: Option<u32>,
            resize_height: Option<u32>,
            workers: usize,
            #[serde(default)]
            auto_workers: bool,
            overwrite: bool,
            metadata_retries: u32,
            tile_retries: u32,
            request_timeout_secs: u64,
            jpeg_quality: u8,
            #[serde(default)]
            panorama_metadata: PanoramaMetadataOptions,
            // The desktop UI keeps the metadata switches flat, so accept them at
            // the top level too and let them override the nested object.
            write_xmp360: Option<bool>,
            write_pano_id: Option<bool>,
            write_copyright: Option<bool>,
            write_software: Option<bool>,
            #[serde(default)]
            save_depth_maps: bool,
            save_depth_map_metadata: Option<bool>,
            naming_template: String,
            proxy_url: Option<String>,
            no_proxy: Option<String>,
        }
        let input = Input::deserialize(deserializer)?;
        let mut panorama_metadata = input.panorama_metadata;
        if let Some(value) = input.write_xmp360 { panorama_metadata.xmp360 = value; }
        if let Some(value) = input.write_pano_id { panorama_metadata.pano_id = value; }
        if let Some(value) = input.write_copyright { panorama_metadata.copyright = value; }
        if let Some(value) = input.write_software { panorama_metadata.software = value; }
        Ok(Self {
            indexed_output: false,
            diagnostics_context: input.diagnostics_context,
            provider: input.provider, mapillary: input.mapillary, input_paths: input.input_paths,
            inline_panoids: input.inline_panoids, output_dir: input.output_dir,
            source_size_mode: input.source_size_mode, zoom: input.zoom,
            resize_width: input.resize_width, resize_height: input.resize_height,
            workers: input.workers, auto_workers: input.auto_workers, overwrite: input.overwrite,
            metadata_retries: input.metadata_retries, tile_retries: input.tile_retries,
            request_timeout_secs: input.request_timeout_secs, jpeg_quality: input.jpeg_quality,
            panorama_metadata,
            save_depth_maps: input.save_depth_maps,
            save_depth_map_metadata: input.save_depth_map_metadata.unwrap_or(input.save_depth_maps),
            naming_template: input.naming_template, proxy_url: input.proxy_url, no_proxy: input.no_proxy,
        })
    }
}

impl Default for JobConfig {
    fn default() -> Self {
        Self {
            indexed_output: false,
            diagnostics_context: serde_json::json!({}),
            provider: default_provider(),
            mapillary: MapillaryOptions::default(),
            input_paths: Vec::new(),
            inline_panoids: String::new(),
            output_dir: String::new(),
            source_size_mode: default_source_size_mode(),
            zoom: 3,
            resize_width: None,
            resize_height: None,
            workers: 16,
            auto_workers: false,
            overwrite: false,
            metadata_retries: 6,
            tile_retries: 4,
            request_timeout_secs: 20,
            jpeg_quality: 80,
            panorama_metadata: PanoramaMetadataOptions::default(),
            save_depth_maps: false,
            save_depth_map_metadata: false,
            naming_template: "{lat},{lon}_{year}-{month}_{panoid}_d{heading}_z{zoom}.jpg"
                .to_string(),
            proxy_url: None,
            no_proxy: None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InvalidPanoIdLine {
    /// 1-based line number inside its source (inline text or the Nth file).
    pub line: usize,
    /// Input file name, absent for the inline textarea.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// Trimmed input, truncated so a pasted blob cannot bloat the payload.
    pub input: String,
    /// Legacy error code (`PANO_ID_VALUE_EMPTY`, `SHORTENED_URL_NOT_SUPPORTED`, ...).
    pub error: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseResult {
    pub count: usize,
    pub duplicate_count: usize,
    pub invalid_count: usize,
    pub sample: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub panoids: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub invalid_lines: Vec<InvalidPanoIdLine>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigPreflight {
    pub can_start: bool,
    pub source_count: usize,
    pub duplicate_count: usize,
    pub invalid_count: usize,
    pub existing_matching_count: usize,
    pub warnings: Vec<String>,
    pub template_unknown_tokens: Vec<String>,
    pub estimated_tile_requests: usize,
    pub estimated_pixels_per_panoid: u64,
    pub normalized_workers: usize,
    pub normalized_jpeg_quality: u8,
    pub normalized_timeout_secs: u64,
    pub output_dir_status: String,
    pub output_dir_message: String,
    pub resumable_checkpoint: Option<DownloadCheckpointSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobSnapshot {
    pub id: String,
    pub state: String,
    pub stage: String,
    pub stage_progress: Vec<JobStageProgress>,
    pub total: usize,
    pub queued: usize,
    pub completed: usize,
    pub success: usize,
    pub exists: usize,
    #[serde(default)]
    pub restored_completed: usize,
    #[serde(default)]
    pub run_completed: usize,
    #[serde(default)]
    pub run_success: usize,
    pub failed: usize,
    pub no_streetview: usize,
    pub no_metadata: usize,
    pub images_per_minute: f64,
    pub bytes_per_second: f64,
    pub bytes_written: u64,
    pub in_flight_workers: usize,
    pub last_cancel_check_millis: Option<i64>,
    pub cancelling_started_at_millis: Option<i64>,
    pub started_at_millis: i64,
    pub finished_at_millis: Option<i64>,
    pub output_dir: String,
    pub manifest_path: Option<String>,
    pub failed_list_path: Option<String>,
    pub failed_retry_path: Option<String>,
    pub preview_image_path: Option<String>,
    pub depth_map_preview_path: Option<String>,
    pub recent_errors: Vec<String>,
    #[serde(skip)]
    pub(crate) speed_samples: VecDeque<(i64, u64)>,
    #[serde(skip)]
    pub(crate) image_samples: VecDeque<(i64, usize)>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobStageProgress {
    pub key: String,
    pub label: String,
    pub total: usize,
    pub completed: usize,
    pub failed: usize,
    pub state: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadCheckpointSummary {
    pub job_id: String,
    pub state: String,
    pub checkpoint_path: String,
    pub updated_at_millis: i64,
    pub total: usize,
    pub completed: usize,
    pub skipped_existing: usize,
    pub failed: usize,
    pub unfinished: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadCheckpointFailure {
    pub id: String,
    pub category: String,
    pub message: String,
    pub attempts: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadCheckpointOutputs {
    pub manifest_path: Option<String>,
    #[serde(default)]
    pub run_summary_path: Option<String>,
    pub failed_list_path: Option<String>,
    #[serde(default)]
    pub failed_retry_path: Option<String>,
    pub area_metadata_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FailedRetryEntry {
    #[serde(default = "default_provider")]
    pub provider: String,
    pub panoid: String,
    pub category: String,
    pub stage: String,
    pub message: String,
    pub attempts: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadCheckpoint {
    pub schema_version: u32,
    pub job_id: String,
    pub task_type: String,
    pub state: String,
    #[serde(default = "default_download_stage")]
    pub stage: String,
    #[serde(default)]
    pub stage_progress: Vec<JobStageProgress>,
    pub created_at_millis: i64,
    pub updated_at_millis: i64,
    pub input_hash: String,
    pub total: usize,
    pub config: JobConfig,
    pub completed: Vec<String>,
    pub skipped_existing: Vec<String>,
    pub failed: Vec<DownloadCheckpointFailure>,
    pub outputs: DownloadCheckpointOutputs,
}

impl JobSnapshot {
    pub fn new(id: String, total: usize, output_dir: String) -> Self {
        let started_at_millis = Utc::now().timestamp_millis();
        Self {
            id,
            state: "queued".to_string(),
            stage: "preflight".to_string(),
            stage_progress: initial_stage_progress(total),
            total,
            queued: total,
            completed: 0,
            success: 0,
            exists: 0,
            restored_completed: 0,
            run_completed: 0,
            run_success: 0,
            failed: 0,
            no_streetview: 0,
            no_metadata: 0,
            images_per_minute: 0.0,
            bytes_per_second: 0.0,
            bytes_written: 0,
            in_flight_workers: 0,
            last_cancel_check_millis: None,
            cancelling_started_at_millis: None,
            started_at_millis,
            finished_at_millis: None,
            output_dir,
            manifest_path: None,
            failed_list_path: None,
            failed_retry_path: None,
            preview_image_path: None,
            depth_map_preview_path: None,
            recent_errors: Vec::new(),
            speed_samples: VecDeque::from([(started_at_millis, 0)]),
            image_samples: VecDeque::from([(started_at_millis, 0)]),
        }
    }
}

#[derive(Debug, Clone)]
pub struct PanoramaMetadata {
    pub source: SourceMetadata,
    pub panoid: String,
    pub lat: f64,
    pub lon: f64,
    pub heading: i32,
    pub year: i32,
    pub month: i32,
    pub width: u32,
    pub height: u32,
    pub depth_map: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct SourceMetadata {
    #[serde(default)]
    pub source_zoom: Option<u8>,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub heading: Option<f64>,
    #[serde(default)]
    pub captured_at: String,
    #[serde(default)]
    pub image_type: String,
    #[serde(default)]
    pub sequence_id: String,
    #[serde(default)]
    pub metadata_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ManifestRow {
    #[serde(default = "default_provider")]
    pub provider: String,
    #[serde(default)]
    pub source_id: String,
    #[serde(default)]
    pub captured_at: String,
    #[serde(default)]
    pub image_type: String,
    #[serde(default)]
    pub sequence_id: String,
    #[serde(default)]
    pub metadata_path: String,
    #[serde(rename = "schemaVersion")]
    #[serde(default)]
    pub schema_version: u32,
    #[serde(default)]
    pub panoid: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub stage: String,
    #[serde(default)]
    pub failure_stage: String,
    #[serde(default)]
    pub failure_category: String,
    #[serde(default)]
    pub lat: String,
    #[serde(default)]
    pub lon: String,
    #[serde(default)]
    pub year: String,
    #[serde(default)]
    pub month: String,
    #[serde(default)]
    pub heading: String,
    #[serde(default)]
    pub width: String,
    #[serde(default)]
    pub height: String,
    #[serde(default)]
    pub zoom: String,
    #[serde(default)]
    pub filename: String,
    #[serde(rename = "depthMapStatus")]
    #[serde(default)]
    pub depth_map_status: String,
    #[serde(rename = "depthMapPath")]
    #[serde(default)]
    pub depth_map_path: String,
    #[serde(rename = "depthMapWidth")]
    #[serde(default)]
    pub depth_map_width: String,
    #[serde(rename = "depthMapHeight")]
    #[serde(default)]
    pub depth_map_height: String,
    #[serde(rename = "depthMapError")]
    #[serde(default)]
    pub depth_map_error: String,
    #[serde(default)]
    pub error: String,
}

#[derive(Debug, Clone)]
pub(crate) struct DepthMapInfo {
    pub(crate) status: String,
    pub(crate) path: String,
    pub(crate) width: Option<u32>,
    pub(crate) height: Option<u32>,
    pub(crate) error: String,
}

impl DepthMapInfo {
    pub(crate) fn disabled() -> Self {
        Self {
            status: "disabled".to_string(),
            path: String::new(),
            width: None,
            height: None,
            error: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VerificationReport {
    pub schema_version: u32,
    pub checked: usize,
    pub valid: usize,
    pub missing: usize,
    pub corrupt: usize,
    pub dimension_mismatch: usize,
    pub near_blank: usize,
    pub exported_path: Option<String>,
    pub rows: Vec<VerificationRow>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VerificationRow {
    pub panoid: String,
    pub filename: String,
    pub status: String,
    pub expected_width: Option<u32>,
    pub expected_height: Option<u32>,
    pub actual_width: Option<u32>,
    pub actual_height: Option<u32>,
    pub file_size: Option<u64>,
    pub message: String,
}

impl ManifestRow {
    pub(crate) fn status_for_provider(provider: &str, panoid: &str, status: &str, zoom: u8, error: impl Into<String>) -> Self {
        let mut row = Self::status_only(panoid, status, zoom, error);
        row.provider = if provider.is_empty() { default_provider() } else { provider.to_string() };
        if row.provider == "mapillary" {
            row.zoom.clear();
        }
        row
    }

    pub(crate) fn status_only(panoid: &str, status: &str, zoom: u8, error: impl Into<String>) -> Self {
        let error = error.into();
        let stage = stage_for_status(status, &error);
        let failure_stage = failure_stage_for_status(status, &error);
        let failure_category = failure_category_for_status(status, &error);
        Self {
            schema_version: MANIFEST_SCHEMA_VERSION,
            panoid: panoid.to_string(),
            provider: default_provider(),
            source_id: panoid.to_string(),
            captured_at: String::new(),
            image_type: String::new(),
            sequence_id: String::new(),
            metadata_path: String::new(),
            status: status.to_string(),
            stage,
            failure_stage,
            failure_category,
            lat: String::new(),
            lon: String::new(),
            year: String::new(),
            month: String::new(),
            heading: String::new(),
            width: String::new(),
            height: String::new(),
            zoom: zoom.to_string(),
            filename: String::new(),
            depth_map_status: String::new(),
            depth_map_path: String::new(),
            depth_map_width: String::new(),
            depth_map_height: String::new(),
            depth_map_error: String::new(),
            error,
        }
    }

    pub(crate) fn with_metadata_dimensions(
        metadata: &PanoramaMetadata,
        status: &str,
        zoom: u8,
        filename: impl Into<String>,
        error: impl Into<String>,
        width: u32,
        height: u32,
        depth_map: DepthMapInfo,
    ) -> Self {
        Self {
            schema_version: MANIFEST_SCHEMA_VERSION,
            panoid: metadata.panoid.clone(),
            provider: if metadata.source.provider.is_empty() { default_provider() } else { metadata.source.provider.clone() },
            source_id: metadata.panoid.clone(),
            captured_at: metadata.source.captured_at.clone(),
            image_type: if metadata.source.image_type.is_empty() { "panorama".to_string() } else { metadata.source.image_type.clone() },
            sequence_id: metadata.source.sequence_id.clone(),
            metadata_path: metadata.source.metadata_path.clone(),
            status: status.to_string(),
            stage: stage_for_status(status, ""),
            failure_stage: failure_stage_for_status(status, ""),
            failure_category: failure_category_for_status(status, ""),
            lat: format!("{:.8}", metadata.lat),
            lon: format!("{:.8}", metadata.lon),
            year: if metadata.source.provider == "mapillary" && metadata.year == 0 { String::new() } else { metadata.year.to_string() },
            month: if metadata.source.provider == "mapillary" && metadata.month == 0 { String::new() } else { format!("{:02}", metadata.month) },
            heading: if metadata.source.provider == "mapillary" { metadata.source.heading.map(|v| v.to_string()).unwrap_or_default() } else { metadata.heading.to_string() },
            width: width.to_string(),
            height: height.to_string(),
            zoom: if metadata.source.provider == "mapillary" { String::new() } else { zoom.to_string() },
            filename: filename.into(),
            depth_map_status: depth_map.status,
            depth_map_path: depth_map.path,
            depth_map_width: depth_map
                .width
                .map(|value| value.to_string())
                .unwrap_or_default(),
            depth_map_height: depth_map
                .height
                .map(|value| value.to_string())
                .unwrap_or_default(),
            depth_map_error: depth_map.error,
            error: error.into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn depth_metadata_configuration_preserves_explicit_values_and_legacy_settings() -> Result<()> {
        for save_image in [false, true] {
            let config = JobConfig { save_depth_maps: save_image, ..JobConfig::default() };
            let mut legacy = serde_json::to_value(&config)?;
            legacy.as_object_mut().unwrap().remove("saveDepthMapMetadata");
            let loaded: JobConfig = serde_json::from_value(legacy.clone())?;
            assert_eq!(loaded.save_depth_maps, save_image);
            assert_eq!(loaded.save_depth_map_metadata, save_image);
            for save_metadata in [false, true] {
                legacy["saveDepthMapMetadata"] = serde_json::json!(save_metadata);
                let loaded: JobConfig = serde_json::from_value(legacy.clone())?;
                assert_eq!(loaded.save_depth_maps, save_image);
                assert_eq!(loaded.save_depth_map_metadata, save_metadata);
            }
        }
        Ok(())
    }
}
