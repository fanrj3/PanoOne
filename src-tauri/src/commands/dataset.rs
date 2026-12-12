use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::core::ManifestRow;

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DatasetBrowseRequest {
    manifest_path: String,
    filter: DatasetFilter,
    page: usize,
    page_size: usize,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DatasetFilter {
    query: String,
    status: String,
    depth_map_status: String,
    missing_only: bool,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DatasetBrowseResult {
    manifest_path: String,
    run_summary_path: Option<String>,
    output_dir: String,
    total_rows: usize,
    filtered_rows: usize,
    page: usize,
    page_size: usize,
    page_count: usize,
    counts: DatasetCounts,
    rows: Vec<DatasetBrowserRow>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DatasetCounts {
    success: usize,
    existing: usize,
    failed: usize,
    no_metadata: usize,
    no_streetview: usize,
    missing_files: usize,
    depth_saved: usize,
    depth_missing: usize,
    depth_error: usize,
    depth_disabled: usize,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DatasetBrowserRow {
    provider: String,
    source_id: String,
    image_type: String,
    captured_at: String,
    sequence_id: String,
    metadata_path: String,
    index: usize,
    panoid: String,
    status: String,
    stage: String,
    failure_stage: String,
    failure_category: String,
    lat: String,
    lon: String,
    year: String,
    month: String,
    heading: String,
    expected_width: Option<u32>,
    expected_height: Option<u32>,
    actual_width: Option<u32>,
    actual_height: Option<u32>,
    zoom: String,
    filename: String,
    absolute_path: String,
    exists: bool,
    file_size: Option<u64>,
    depth_map_status: String,
    depth_map_path: String,
    depth_map_exists: bool,
    error: String,
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn browse_dataset_manifest(
    request: DatasetBrowseRequest,
) -> Result<DatasetBrowseResult, String> {
    tokio::task::spawn_blocking(move || browse_dataset_manifest_sync(request))
        .await
        .map_err(|error| format!("Dataset browser task failed: {error}"))?
}

pub(crate) fn browse_dataset_manifest_sync(
    request: DatasetBrowseRequest,
) -> Result<DatasetBrowseResult, String> {
    let manifest_path = normalize_manifest_path(&request.manifest_path)?;
    let output_dir = manifest_output_dir(&manifest_path)?;
    let rows = read_manifest_rows(&manifest_path)?;
    let path_index = DatasetPathIndex::build(&rows, &output_dir);
    let counts = dataset_counts(&rows, &path_index);
    let filtered: Vec<(usize, ManifestRow)> = rows
        .iter()
        .cloned()
        .enumerate()
        .filter(|(_, row)| dataset_row_matches(row, &request.filter, &path_index))
        .collect();
    let filtered_rows = filtered.len();
    let page_size = request.page_size.clamp(25, 200);
    let page_count = filtered_rows.max(1).div_ceil(page_size);
    let page = request.page.clamp(1, page_count);
    let start = (page - 1) * page_size;
    let page_rows = filtered
        .into_iter()
        .skip(start)
        .take(page_size)
        .map(|(index, row)| dataset_browser_row(index, row, &path_index))
        .collect::<Vec<_>>();
    let run_summary = output_dir.join("download_run_summary.json");

    Ok(DatasetBrowseResult {
        manifest_path: manifest_path.to_string_lossy().to_string(),
        run_summary_path: run_summary
            .exists()
            .then(|| run_summary.to_string_lossy().to_string()),
        output_dir: output_dir.to_string_lossy().to_string(),
        total_rows: rows.len(),
        filtered_rows,
        page,
        page_size,
        page_count,
        counts,
        rows: page_rows,
    })
}

pub(crate) fn normalize_manifest_path(value: &str) -> Result<PathBuf, String> {
    let raw_path = value.trim();
    if raw_path.is_empty() {
        return Err("Manifest path is empty.".to_string());
    }
    let path = PathBuf::from(raw_path);
    if !path.exists() {
        return Err(format!("Manifest does not exist: {}", path.display()));
    }
    if !path.is_file() {
        return Err(format!("Manifest path is not a file: {}", path.display()));
    }
    Ok(path)
}

pub(crate) fn manifest_output_dir(manifest_path: &Path) -> Result<PathBuf, String> {
    manifest_path
        .parent()
        .map(PathBuf::from)
        .ok_or_else(|| "Manifest has no parent directory.".to_string())
}

pub(crate) fn read_manifest_rows(manifest_path: &Path) -> Result<Vec<ManifestRow>, String> {
    let mut reader = csv::Reader::from_path(manifest_path).map_err(|error| error.to_string())?;
    reader
        .deserialize::<ManifestRow>()
        .collect::<Result<Vec<_>, _>>()
        .map_err(|error| error.to_string())
}

pub(crate) struct DatasetPathIndex {
    output_dir: PathBuf,
    recovered: HashMap<String, PathBuf>,
}

impl DatasetPathIndex {
    pub(crate) fn build(rows: &[ManifestRow], output_dir: &Path) -> Self {
        let mut unresolved = rows
            .iter()
            .filter(|row| row.filename.trim().is_empty() && row_expects_file(row))
            .map(|row| row.panoid.trim())
            .filter(|panoid| !panoid.is_empty())
            .map(str::to_string)
            .collect::<HashSet<_>>();
        let mut recovered = HashMap::new();
        let mut scanned_files = 0usize;
        if !unresolved.is_empty() {
            recover_dataset_paths(
                output_dir,
                output_dir,
                &mut unresolved,
                &mut recovered,
                &mut scanned_files,
            );
        }
        Self {
            output_dir: output_dir.to_path_buf(),
            recovered,
        }
    }

    pub(crate) fn resolve(&self, row: &ManifestRow) -> PathBuf {
        if !row.filename.trim().is_empty() {
            return self.output_dir.join(row.filename.trim());
        }
        self.recovered
            .get(row.panoid.trim())
            .cloned()
            .unwrap_or_default()
    }

    fn display_filename(&self, row: &ManifestRow, resolved: &Path) -> String {
        if !row.filename.trim().is_empty() {
            return row.filename.clone();
        }
        resolved
            .strip_prefix(&self.output_dir)
            .unwrap_or(resolved)
            .to_string_lossy()
            .to_string()
    }
}

fn row_expects_file(row: &ManifestRow) -> bool {
    matches!(row.status.as_str(), "success" | "exists")
}

fn recover_dataset_paths(
    root: &Path,
    directory: &Path,
    unresolved: &mut HashSet<String>,
    recovered: &mut HashMap<String, PathBuf>,
    scanned_files: &mut usize,
) {
    const MAX_DATASET_FILES: usize = 250_000;
    if unresolved.is_empty() || *scanned_files >= MAX_DATASET_FILES {
        return;
    }
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        if unresolved.is_empty() || *scanned_files >= MAX_DATASET_FILES {
            break;
        }
        let path = entry.path();
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() {
            if path != root {
                recover_dataset_paths(root, &path, unresolved, recovered, scanned_files);
            }
            continue;
        }
        if !file_type.is_file() || !is_dataset_image(&path) {
            continue;
        }
        *scanned_files += 1;
        let Some(file_name) = path.file_name().and_then(|value| value.to_str()) else {
            continue;
        };
        let matches = unresolved
            .iter()
            .filter(|panoid| file_name.contains(panoid.as_str()))
            .cloned()
            .collect::<Vec<_>>();
        for panoid in matches {
            recovered.insert(panoid.clone(), path.clone());
            unresolved.remove(&panoid);
        }
    }
}

fn is_dataset_image(path: &Path) -> bool {
    path.extension()
        .and_then(|value| value.to_str())
        .is_some_and(|value| {
            matches!(
                value.to_ascii_lowercase().as_str(),
                "jpg" | "jpeg" | "png" | "webp"
            )
        })
}

fn dataset_counts(rows: &[ManifestRow], path_index: &DatasetPathIndex) -> DatasetCounts {
    let mut counts = DatasetCounts::default();
    for row in rows {
        match row.status.as_str() {
            "success" => counts.success += 1,
            "exists" => counts.existing += 1,
            "no_metadata" => counts.no_metadata += 1,
            "no_streetview" => counts.no_streetview += 1,
            "failed" => counts.failed += 1,
            _ => {}
        }
        if row_expects_file(row) && !path_index.resolve(row).is_file() {
            counts.missing_files += 1;
        }
        match row.depth_map_status.as_str() {
            "saved" => counts.depth_saved += 1,
            "missing" => counts.depth_missing += 1,
            "error" => counts.depth_error += 1,
            "disabled" => counts.depth_disabled += 1,
            _ => {}
        }
    }
    counts
}

pub(crate) fn dataset_row_matches(
    row: &ManifestRow,
    filter: &DatasetFilter,
    path_index: &DatasetPathIndex,
) -> bool {
    let query = filter.query.trim().to_ascii_lowercase();
    if !query.is_empty() {
        let haystack = [
            row.panoid.as_str(),
            row.filename.as_str(),
            row.lat.as_str(),
            row.lon.as_str(),
            row.year.as_str(),
            row.month.as_str(),
            row.failure_category.as_str(),
            row.error.as_str(),
        ]
        .join(" ")
        .to_ascii_lowercase();
        if !haystack.contains(&query) {
            return false;
        }
    }
    match filter.status.as_str() {
        "" | "all" => {}
        "failed" => {
            if !matches!(
                row.status.as_str(),
                "failed" | "no_metadata" | "no_streetview"
            ) {
                return false;
            }
        }
        value if row.status != value => return false,
        _ => {}
    }
    match filter.depth_map_status.as_str() {
        "" | "all" => {}
        value if row.depth_map_status != value => return false,
        _ => {}
    }
    if filter.missing_only {
        if !row_expects_file(row) || path_index.resolve(row).is_file() {
            return false;
        }
    }
    true
}

fn dataset_browser_row(
    index: usize,
    row: ManifestRow,
    path_index: &DatasetPathIndex,
) -> DatasetBrowserRow {
    let absolute_path = path_index.resolve(&row);
    let metadata = absolute_path.metadata().ok();
    let dimensions = if absolute_path.exists() {
        image::image_dimensions(&absolute_path).ok()
    } else {
        None
    };
    let depth_map_path = if row.depth_map_path.trim().is_empty() {
        PathBuf::new()
    } else {
        path_index.output_dir.join(row.depth_map_path.trim())
    };
    let filename = path_index.display_filename(&row, &absolute_path);
    DatasetBrowserRow {
        provider: row.provider,
        source_id: row.source_id,
        image_type: row.image_type,
        captured_at: row.captured_at,
        sequence_id: row.sequence_id,
        metadata_path: row.metadata_path,
        index,
        panoid: row.panoid,
        status: row.status,
        stage: row.stage,
        failure_stage: row.failure_stage,
        failure_category: row.failure_category,
        lat: row.lat,
        lon: row.lon,
        year: row.year,
        month: row.month,
        heading: row.heading,
        expected_width: row.width.parse::<u32>().ok(),
        expected_height: row.height.parse::<u32>().ok(),
        actual_width: dimensions.map(|(width, _)| width),
        actual_height: dimensions.map(|(_, height)| height),
        zoom: row.zoom,
        filename,
        absolute_path: absolute_path.to_string_lossy().to_string(),
        exists: metadata.as_ref().is_some_and(|meta| meta.is_file()),
        file_size: metadata.map(|meta| meta.len()),
        depth_map_status: row.depth_map_status,
        depth_map_path: depth_map_path.to_string_lossy().to_string(),
        depth_map_exists: !depth_map_path.as_os_str().is_empty() && depth_map_path.exists(),
        error: row.error,
    }
}

#[cfg(all(test, feature = "desktop"))]
mod tests {
    use super::*;
    use chrono::Utc;

    use crate::commands::export::{export_dataset_selection, DatasetSelectionExportRequest};
    use crate::core;


    fn temp_dir(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "panoon-area-output-test-{}-{}",
            name,
            Utc::now().timestamp_nanos_opt().unwrap_or_default()
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn dataset_browser_reads_filters_marks_missing_and_exports() {
        let output = temp_dir("dataset-browser");
        let image_path = output.join("valid.jpg");
        let image = image::RgbImage::from_pixel(16, 8, image::Rgb([24, 128, 80]));
        image.save(&image_path).unwrap();
        image
            .save(output.join("35.1,139.1_pano-recovered_z1.jpg"))
            .unwrap();

        let manifest_path = output.join("download_manifest.csv");
        let mut writer = csv::Writer::from_path(&manifest_path).unwrap();
        writer
            .serialize(ManifestRow {
                provider: core::default_provider(), source_id: "pano-valid".to_string(), captured_at: String::new(), image_type: "panorama".to_string(), sequence_id: String::new(), metadata_path: String::new(),
                schema_version: 1,
                panoid: "pano-valid".to_string(),
                status: "success".to_string(),
                stage: "save".to_string(),
                failure_stage: String::new(),
                failure_category: String::new(),
                lat: "35.0".to_string(),
                lon: "139.0".to_string(),
                year: "2024".to_string(),
                month: "08".to_string(),
                heading: "180".to_string(),
                width: "16".to_string(),
                height: "8".to_string(),
                zoom: "1".to_string(),
                filename: "valid.jpg".to_string(),
                depth_map_status: "saved".to_string(),
                depth_map_path: "valid.depthmap.png".to_string(),
                depth_map_width: "512".to_string(),
                depth_map_height: "256".to_string(),
                depth_map_error: String::new(),
                error: String::new(),
            })
            .unwrap();
        writer
            .serialize(ManifestRow {
                provider: core::default_provider(), source_id: "pano-missing".to_string(), captured_at: String::new(), image_type: "panorama".to_string(), sequence_id: String::new(), metadata_path: String::new(),
                schema_version: 1,
                panoid: "pano-missing".to_string(),
                status: "success".to_string(),
                stage: "save".to_string(),
                failure_stage: String::new(),
                failure_category: String::new(),
                lat: "36.0".to_string(),
                lon: "140.0".to_string(),
                year: "2023".to_string(),
                month: "01".to_string(),
                heading: "90".to_string(),
                width: "16".to_string(),
                height: "8".to_string(),
                zoom: "1".to_string(),
                filename: "missing.jpg".to_string(),
                depth_map_status: "missing".to_string(),
                depth_map_path: String::new(),
                depth_map_width: String::new(),
                depth_map_height: String::new(),
                depth_map_error: String::new(),
                error: String::new(),
            })
            .unwrap();
        writer
            .serialize(ManifestRow {
                provider: core::default_provider(), source_id: "pano-recovered".to_string(), captured_at: String::new(), image_type: "panorama".to_string(), sequence_id: String::new(), metadata_path: String::new(),
                schema_version: 1,
                panoid: "pano-recovered".to_string(),
                status: "exists".to_string(),
                stage: "preflight".to_string(),
                failure_stage: String::new(),
                failure_category: String::new(),
                lat: "35.1".to_string(),
                lon: "139.1".to_string(),
                year: "2024".to_string(),
                month: "08".to_string(),
                heading: "0".to_string(),
                width: "16".to_string(),
                height: "8".to_string(),
                zoom: "1".to_string(),
                filename: String::new(),
                depth_map_status: "disabled".to_string(),
                depth_map_path: String::new(),
                depth_map_width: String::new(),
                depth_map_height: String::new(),
                depth_map_error: String::new(),
                error: String::new(),
            })
            .unwrap();
        writer.flush().unwrap();

        let result = browse_dataset_manifest_sync(DatasetBrowseRequest {
            manifest_path: manifest_path.to_string_lossy().to_string(),
            filter: DatasetFilter {
                query: "pano".to_string(),
                status: "all".to_string(),
                depth_map_status: "all".to_string(),
                missing_only: false,
            },
            page: 1,
            page_size: 25,
        })
        .unwrap();
        assert_eq!(result.total_rows, 3);
        assert_eq!(result.filtered_rows, 3);
        assert_eq!(result.counts.success, 2);
        assert_eq!(result.counts.existing, 1);
        assert_eq!(result.counts.missing_files, 1);
        assert_eq!(result.rows[0].actual_width, Some(16));
        assert_eq!(result.rows[0].actual_height, Some(8));
        let recovered = result
            .rows
            .iter()
            .find(|row| row.panoid == "pano-recovered")
            .unwrap();
        assert!(recovered.exists);
        assert!(recovered.filename.contains("pano-recovered"));

        let missing = browse_dataset_manifest_sync(DatasetBrowseRequest {
            manifest_path: manifest_path.to_string_lossy().to_string(),
            filter: DatasetFilter {
                query: String::new(),
                status: "all".to_string(),
                depth_map_status: "all".to_string(),
                missing_only: true,
            },
            page: 1,
            page_size: 25,
        })
        .unwrap();
        assert_eq!(missing.filtered_rows, 1);
        assert_eq!(missing.rows[0].panoid, "pano-missing");
        assert!(!missing.rows[0].exists);

        let selected_csv = output.join("chosen-dataset-selection.csv");
        let export = export_dataset_selection(DatasetSelectionExportRequest {
            manifest_path: manifest_path.to_string_lossy().to_string(),
            filter: DatasetFilter {
                query: "valid".to_string(),
                status: "success".to_string(),
                depth_map_status: "saved".to_string(),
                missing_only: false,
            },
            destination_path: Some(selected_csv.to_string_lossy().to_string()),
        })
        .unwrap();
        assert_eq!(export.count, 1);
        assert_eq!(PathBuf::from(&export.csv), selected_csv);
        assert_eq!(
            PathBuf::from(&export.txt),
            output.join("chosen-dataset-selection.txt")
        );
        assert_eq!(fs::read_to_string(&export.txt).unwrap(), "pano-valid\n");
        let exported_csv = fs::read_to_string(&export.csv).unwrap();
        assert!(exported_csv.contains("absolutePath"));
        assert!(exported_csv.contains("pano-valid"));
        let _ = fs::remove_dir_all(output);
    }
}
