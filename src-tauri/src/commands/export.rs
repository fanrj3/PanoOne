use crate::observability::io::{self as fs, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use chrono::Utc;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::commands::dataset::{
    dataset_row_matches, manifest_output_dir, normalize_manifest_path, read_manifest_rows,
    DatasetFilter, DatasetPathIndex,
};

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AreaSelectionExportRequest {
    pub(crate) output_path: String,
    #[serde(default)]
    pub(crate) destination_path: Option<String>,
    pub(crate) rows: Vec<AreaSelectionExportRow>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AreaSelectionExportRow {
    pub(crate) pano_id: String,
    pub(crate) lat: f64,
    pub(crate) lng: f64,
    pub(crate) year: Option<i64>,
    pub(crate) month: Option<i64>,
    pub(crate) day: Option<i64>,
    pub(crate) source: String,
    pub(crate) status: String,
    pub(crate) message: String,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AreaSelectionExportResult {
    pub(crate) txt: String,
    pub(crate) csv: String,
    pub(crate) count: usize,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DatasetSelectionExportRequest {
    pub(crate) manifest_path: String,
    pub(crate) filter: DatasetFilter,
    #[serde(default)]
    pub(crate) destination_path: Option<String>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DatasetSelectionExportResult {
    pub(crate) txt: String,
    pub(crate) csv: String,
    pub(crate) count: usize,
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn export_dataset_selection(
    request: DatasetSelectionExportRequest,
) -> Result<DatasetSelectionExportResult, String> {
    let manifest_path = normalize_manifest_path(&request.manifest_path)?;
    let output_dir = manifest_output_dir(&manifest_path)?;
    let all_rows = read_manifest_rows(&manifest_path)?;
    let path_index = DatasetPathIndex::build(&all_rows, &output_dir);
    let rows = all_rows
        .into_iter()
        .filter(|row| dataset_row_matches(row, &request.filter, &path_index))
        .collect::<Vec<_>>();
    if rows.is_empty() {
        return Err("No dataset rows match the current filters.".to_string());
    }

    let timestamp = Utc::now().format("%Y%m%d-%H%M%S");
    let (txt_path, csv_path) = paired_export_paths(
        &output_dir,
        &format!("dataset-selection-{timestamp}"),
        request.destination_path.as_deref(),
    )?;
    let txt = rows
        .iter()
        .filter_map(|row| {
            let value = row.panoid.trim();
            (!value.is_empty()).then_some(value)
        })
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";
    fs::write(&txt_path, txt).map_err(|error| error.to_string())?;

    let mut writer = csv::Writer::from_path(&csv_path).map_err(|error| error.to_string())?;
    writer
        .write_record([
            "provider",
            "source_id",
            "captured_at",
            "image_type",
            "sequence_id",
            "metadata_path",
            "panoid",
            "status",
            "lat",
            "lon",
            "year",
            "month",
            "filename",
            "absolutePath",
            "exists",
            "failureCategory",
            "depthMapStatus",
        ])
        .map_err(|error| error.to_string())?;
    for row in &rows {
        let absolute_path = path_index.resolve(row);
        writer
            .write_record([
                row.provider.clone(),
                row.source_id.clone(),
                row.captured_at.clone(),
                row.image_type.clone(),
                row.sequence_id.clone(),
                row.metadata_path.clone(),
                row.panoid.clone(),
                row.status.clone(),
                row.lat.clone(),
                row.lon.clone(),
                row.year.clone(),
                row.month.clone(),
                row.filename.clone(),
                absolute_path.to_string_lossy().to_string(),
                absolute_path.exists().to_string(),
                row.failure_category.clone(),
                row.depth_map_status.clone(),
            ])
            .map_err(|error| error.to_string())?;
    }
    writer.flush().map_err(|error| error.to_string())?;

    Ok(DatasetSelectionExportResult {
        txt: txt_path.to_string_lossy().to_string(),
        csv: csv_path.to_string_lossy().to_string(),
        count: rows.len(),
    })
}

pub(crate) fn paired_export_paths(
    default_dir: &Path,
    default_stem: &str,
    destination_path: Option<&str>,
) -> Result<(PathBuf, PathBuf), String> {
    let Some(raw_destination) = destination_path
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return Ok((
            default_dir.join(format!("{default_stem}.txt")),
            default_dir.join(format!("{default_stem}.csv")),
        ));
    };
    let mut csv_path = PathBuf::from(raw_destination);
    if !csv_path
        .extension()
        .and_then(|value| value.to_str())
        .is_some_and(|value| value.eq_ignore_ascii_case("csv"))
    {
        csv_path.set_extension("csv");
    }
    let parent = csv_path
        .parent()
        .ok_or_else(|| "Export path has no parent directory.".to_string())?;
    if !parent.is_dir() {
        return Err(format!(
            "Export directory does not exist: {}",
            parent.display()
        ));
    }
    let txt_path = csv_path.with_extension("txt");
    Ok((txt_path, csv_path))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn export_area_selection(
    request: AreaSelectionExportRequest,
) -> Result<AreaSelectionExportResult, String> {
    let source_path = PathBuf::from(request.output_path.trim());
    let output_dir = source_path
        .parent()
        .map(PathBuf::from)
        .ok_or_else(|| "Area result path has no parent directory.".to_string())?;
    if !output_dir.exists() {
        return Err(format!(
            "Output directory does not exist: {}",
            output_dir.display()
        ));
    }
    let rows = request
        .rows
        .into_iter()
        .filter(|row| !row.pano_id.trim().is_empty())
        .collect::<Vec<_>>();
    if rows.is_empty() {
        return Err("No panoids are available for export.".to_string());
    }

    let timestamp = Utc::now().format("%Y%m%d-%H%M%S");
    let (txt_path, csv_path) = paired_export_paths(
        &output_dir,
        &format!("area-selection-{timestamp}"),
        request.destination_path.as_deref(),
    )?;
    let txt = rows
        .iter()
        .map(|row| row.pano_id.trim())
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";
    fs::write(&txt_path, txt).map_err(|error| error.to_string())?;

    let mut writer = csv::Writer::from_path(&csv_path).map_err(|error| error.to_string())?;
    writer
        .write_record([
            "panoid", "lat", "lng", "year", "month", "day", "source", "status", "message",
        ])
        .map_err(|error| error.to_string())?;
    for row in &rows {
        writer
            .write_record([
                row.pano_id.trim().to_string(),
                format!("{:.8}", row.lat),
                format!("{:.8}", row.lng),
                row.year.map(|value| value.to_string()).unwrap_or_default(),
                row.month.map(|value| value.to_string()).unwrap_or_default(),
                row.day.map(|value| value.to_string()).unwrap_or_default(),
                row.source.clone(),
                row.status.clone(),
                row.message.clone(),
            ])
            .map_err(|error| error.to_string())?;
    }
    writer.flush().map_err(|error| error.to_string())?;

    Ok(AreaSelectionExportResult {
        txt: txt_path.to_string_lossy().to_string(),
        csv: csv_path.to_string_lossy().to_string(),
        count: rows.len(),
    })
}

pub(crate) fn area_retry_export_paths(
    output_dir: &Path,
    timestamp: &str,
) -> Result<(PathBuf, PathBuf, PathBuf), String> {
    for attempt in 0..1000usize {
        let suffix = if attempt == 0 {
            String::new()
        } else {
            format!("-{attempt}")
        };
        let stem = format!("area-retry-candidates-{timestamp}{suffix}");
        let json = output_dir.join(format!("{stem}.json"));
        let geojson = output_dir.join(format!("{stem}.geojson"));
        let csv = output_dir.join(format!("{stem}.csv"));
        if !json.exists() && !geojson.exists() && !csv.exists() {
            return Ok((json, geojson, csv));
        }
    }
    Err("AREA_RETRY_EXPORT_FAILED: could not allocate a unique filename".to_string())
}

pub(crate) fn write_area_retry_export_bundle(files: Vec<(PathBuf, Vec<u8>)>) -> Result<(), String> {
    let mut prepared = Vec::new();
    for (final_path, bytes) in files {
        if final_path.exists() {
            cleanup_area_retry_export_files(&prepared);
            return Err(format!(
                "AREA_RETRY_EXPORT_FAILED: destination already exists: {}",
                final_path.display()
            ));
        }
        let parent = final_path.parent().ok_or_else(|| {
            "AREA_RETRY_EXPORT_FAILED: destination has no parent directory".to_string()
        })?;
        let file_name = final_path
            .file_name()
            .and_then(|value| value.to_str())
            .ok_or_else(|| "AREA_RETRY_EXPORT_FAILED: invalid destination filename".to_string())?;
        let temp_path = parent.join(format!(".{file_name}.tmp-{}", Uuid::new_v4()));
        let write_result = (|| -> Result<(), String> {
            let mut file = OpenOptions::new()
                .create_new(true)
                .write(true)
                .open(&temp_path)
                .map_err(|error| error.to_string())?;
            file.write_all(&bytes).map_err(|error| error.to_string())?;
            file.sync_all().map_err(|error| error.to_string())?;
            Ok(())
        })();
        if let Err(error) = write_result {
            let _ = fs::remove_file(&temp_path);
            cleanup_area_retry_export_files(&prepared);
            return Err(format!("AREA_RETRY_EXPORT_FAILED: {error}"));
        }
        prepared.push((temp_path, final_path, false));
    }

    for index in 0..prepared.len() {
        if let Err(error) = fs::rename(&prepared[index].0, &prepared[index].1) {
            cleanup_area_retry_export_files(&prepared);
            return Err(format!("AREA_RETRY_EXPORT_FAILED: {error}"));
        }
        prepared[index].2 = true;
    }
    Ok(())
}

fn cleanup_area_retry_export_files(prepared: &[(PathBuf, PathBuf, bool)]) {
    for (temp_path, final_path, renamed) in prepared {
        let _ = fs::remove_file(temp_path);
        if *renamed {
            let _ = fs::remove_file(final_path);
        }
    }
}
