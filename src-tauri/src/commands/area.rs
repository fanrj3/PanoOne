use crate::observability::io as fs;
use std::path::PathBuf;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::commands::area_preview::{area_preview_layers, AreaPreviewLayers};
use crate::service::{normalize_server_url, AreaMetadataOptions};

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AreaPoint {
    pub(crate) lat: f64,
    pub(crate) lng: f64,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AreaDateFilter {
    from: String,
    to: String,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AreaMetadataFilters {
    date: AreaDateFilter,
    copyright: String,
    sample_size: usize,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AreaMetadataRequest {
    #[serde(default)]
    diagnostics_context: Value,
    #[serde(flatten)]
    collection: crate::service::GsvCollectionRequest,
    strategy: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty", deserialize_with = "crate::service::deserialize_area_bounds")]
    bounds_coordinates: Vec<AreaPoint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    region_geometry: Option<geojson::Geometry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    bbox: Option<[f64; 4]>,
    crawling_distance_meters: f64,
    #[serde(default)]
    options: AreaMetadataOptions,
    filters: AreaMetadataFilters,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    seed_points: Option<Vec<AreaPoint>>,
    #[serde(default)]
    output_dir: Option<String>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AreaMetadataDownloadResult {
    output_path: String,
    files: AreaMetadataOutputFiles,
    success_count: usize,
    error_count: usize,
    unique_pano_ids: usize,
    checked_locations: usize,
    download_time: i64,
    duration_millis: i64,
    coverage_qa: Value,
    preview_locations: Vec<AreaPoint>,
    preview_layers: AreaPreviewLayers,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub(crate) struct AreaMetadataOutputFiles {
    json: String,
    panoids_txt: String,
    metadata_csv: String,
    success_json: String,
    errors_json: String,
    summary_json: String,
}

#[allow(dead_code)]
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn download_area_metadata(
    request: AreaMetadataRequest,
    server_url: String,
    output_dir: String,
) -> Result<AreaMetadataDownloadResult, String> {
    validate_area_metadata_request(&request)?;
    let endpoint = format!("{}/v1/area/metadata", normalize_server_url(&server_url));
    let client = area_metadata_http_client(&server_url)?;
    let json = post_area_metadata_json(&client, endpoint, &request).await?;
    write_area_metadata_result(&json, output_dir)
}

#[allow(dead_code)]
#[cfg_attr(feature = "desktop", tauri::command)]
pub(crate) async fn plan_gsv_collection(
    request: AreaMetadataRequest,
    server_url: String,
    pairing_code: Option<String>,
) -> Result<Value, String> {
    validate_area_metadata_request(&request)?;
    if request.collection.collection_mode.is_none() {
        return Err("预览需要明确的采集模式。".to_string());
    }
    let endpoint = format!("{}/v1/area/collection/plan", normalize_server_url(&server_url));
    let client = crate::service::area_http_client(&server_url, pairing_code.as_deref(), None)?;
    post_area_metadata_json(&client, endpoint, &request).await
}

#[allow(dead_code)]
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn start_area_metadata_job(
    request: AreaMetadataRequest,
    server_url: String,
) -> Result<Value, String> {
    validate_area_metadata_request(&request)?;
    let endpoint = format!("{}/v1/area/jobs", normalize_server_url(&server_url));
    let client = area_metadata_http_client(&server_url)?;
    post_area_metadata_json(&client, endpoint, &request).await
}

#[allow(dead_code)]
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn get_area_metadata_job(job_id: String, server_url: String) -> Result<Value, String> {
    let job_id = validate_area_job_id(job_id)?;
    let endpoint = format!(
        "{}/v1/area/jobs/{job_id}",
        normalize_server_url(&server_url)
    );
    let client = area_metadata_http_client(&server_url)?;
    get_area_metadata_json(&client, endpoint).await
}

#[allow(dead_code)]
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn list_area_metadata_jobs(server_url: String) -> Result<Value, String> {
    let endpoint = format!("{}/v1/area/jobs", normalize_server_url(&server_url));
    let client = area_metadata_http_client(&server_url)?;
    get_area_metadata_json(&client, endpoint).await
}

#[allow(dead_code)]
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn update_area_metadata_job(
    job_id: String,
    request: AreaMetadataRequest,
    server_url: String,
) -> Result<Value, String> {
    validate_area_metadata_request(&request)?;
    let job_id = validate_area_job_id(job_id)?;
    let endpoint = format!(
        "{}/v1/area/jobs/{job_id}",
        normalize_server_url(&server_url)
    );
    let client = area_metadata_http_client(&server_url)?;
    ensure_area_metadata_region_support(&client, &endpoint, &request).await?;
    let response = client
        .patch(endpoint)
        .json(&request)
        .send()
        .await
        .map_err(|error| format!("Area metadata job could not be updated: {error}"))?;
    response_area_metadata_json(response).await
}

#[allow(dead_code)]
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn move_area_metadata_job(
    job_id: String,
    to_index: usize,
    server_url: String,
) -> Result<Value, String> {
    let job_id = validate_area_job_id(job_id)?;
    let endpoint = format!(
        "{}/v1/area/jobs/{job_id}/move",
        normalize_server_url(&server_url)
    );
    let client = area_metadata_http_client(&server_url)?;
    let response = client
        .post(endpoint)
        .json(&serde_json::json!({ "toIndex": to_index }))
        .send()
        .await
        .map_err(|error| format!("Area metadata job could not be moved: {error}"))?;
    response_area_metadata_json(response).await
}

#[allow(dead_code)]
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn resume_area_metadata_job(job_id: String, server_url: String) -> Result<Value, String> {
    let job_id = validate_area_job_id(job_id)?;
    let endpoint = format!(
        "{}/v1/area/jobs/{job_id}/resume",
        normalize_server_url(&server_url)
    );
    let client = area_metadata_http_client(&server_url)?;
    let response = client
        .post(endpoint)
        .send()
        .await
        .map_err(|error| format!("Area metadata job could not be resumed: {error}"))?;
    response_area_metadata_json(response).await
}

#[allow(dead_code)]
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn cancel_area_metadata_job(job_id: String, server_url: String) -> Result<Value, String> {
    let job_id = validate_area_job_id(job_id)?;
    let endpoint = format!(
        "{}/v1/area/jobs/{job_id}/cancel",
        normalize_server_url(&server_url)
    );
    let client = area_metadata_http_client(&server_url)?;
    let response = client
        .post(endpoint)
        .send()
        .await
        .map_err(|error| format!("Area metadata job could not be cancelled: {error}"))?;
    response_area_metadata_json(response).await
}

#[allow(dead_code)]
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn load_area_metadata_result(
    job_id: String,
    server_url: String,
) -> Result<AreaMetadataDownloadResult, String> {
    let job_id = validate_area_job_id(job_id)?;
    let endpoint = format!(
        "{}/v1/area/jobs/{job_id}/result?view=preview",
        normalize_server_url(&server_url)
    );
    let client = area_metadata_http_client(&server_url)?;
    let json = get_area_metadata_json(&client, endpoint).await?;
    Ok(area_metadata_result(
        &json,
        json.get("outputPath")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        serde_json::from_value(json.get("files").cloned().unwrap_or(Value::Null))
            .unwrap_or_default(),
    ))
}

#[allow(dead_code)]
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn save_area_metadata_result(
    job_id: String,
    server_url: String,
    output_dir: String,
) -> Result<AreaMetadataDownloadResult, String> {
    let job_id = validate_area_job_id(job_id)?;
    let endpoint = format!(
        "{}/v1/area/jobs/{job_id}/result",
        normalize_server_url(&server_url)
    );
    let client = area_metadata_http_client(&server_url)?;
    let json = get_area_metadata_json(&client, endpoint).await?;
    write_area_metadata_result(&json, output_dir)
}

pub(crate) fn validate_area_metadata_request(request: &AreaMetadataRequest) -> Result<(), String> {
    if let Some(geometry) = &request.region_geometry {
        crate::service::validate_region_geometry(geometry)?;
    }
    if (!request.bounds_coordinates.is_empty() && request.bounds_coordinates.len() < 3)
        || (request.region_geometry.is_none() && request.bounds_coordinates.is_empty() && request.bbox.is_none()) {
        return Err("Area requires at least three coordinates.".to_string());
    }
    for point in &request.bounds_coordinates {
        crate::service::validate_region_coordinate(point.lng, point.lat)?;
    }
    if request.region_geometry.is_none() && request.bounds_coordinates.is_empty() {
        if let Some(bounds) = request.bbox { crate::service::validate_region_bbox(bounds)?; }
    }
    if !request.crawling_distance_meters.is_finite() || request.crawling_distance_meters < 10.0 {
        return Err("Search density distance must be at least 10 meters.".to_string());
    }
    Ok(())
}

pub(crate) fn area_metadata_http_client(server_url: &str) -> Result<reqwest::Client, String> {
    crate::service::area_http_client(server_url, None, None)
}

pub(crate) fn validate_area_job_id(job_id: String) -> Result<String, String> {
    let job_id = job_id.trim().to_string();
    if job_id.is_empty()
        || !job_id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
    {
        return Err("Area job id is invalid.".to_string());
    }
    Ok(job_id)
}

pub(crate) async fn post_area_metadata_json(
    client: &reqwest::Client,
    endpoint: String,
    request: &AreaMetadataRequest,
) -> Result<Value, String> {
    let context = if request.diagnostics_context.is_object() { request.diagnostics_context.clone() } else { serde_json::json!({}) };
    crate::observability::context::validate_context(&context).map_err(|error| error.to_string())?;
    crate::observability::context::scope(context, async {
        ensure_area_metadata_region_support(client, &endpoint, request).await?;
        area_json_request(client.post(endpoint).json(request), "POST").await
    }).await
}

pub(crate) async fn ensure_area_metadata_region_support(
    client: &reqwest::Client,
    endpoint: &str,
    request: &AreaMetadataRequest,
) -> Result<(), String> {
    if request.region_geometry.is_some() || request.collection.collection_mode.is_some() {
        let (server_url, _) = endpoint.rsplit_once("/v1/")
            .ok_or_else(|| "区域服务地址缺少 /v1/ 路径。".to_string())?;
        crate::service::ensure_area_collection_service_support(client, server_url, request.region_geometry.as_ref(), Some(&request.collection)).await?;
    }
    Ok(())
}

pub(crate) async fn get_area_metadata_json(
    client: &reqwest::Client,
    endpoint: String,
) -> Result<Value, String> {
    area_json_request(client.get(endpoint), "GET").await
}

async fn area_json_request(request: reqwest::RequestBuilder, method: &str) -> Result<Value, String> {
    let result = crate::observability::network::request_json(request, "area-metadata", method, 1, true).await
        .and_then(|(status, body)| {
            if status.is_success() { Ok(body) } else { Err(anyhow::anyhow!("区域服务返回 HTTP {status}：{body}")) }
        });
    crate::observability::observe("area-metadata", serde_json::json!({}), result).map_err(|error| format!("{error:#}"))
}

pub(crate) async fn response_area_metadata_json(response: reqwest::Response) -> Result<Value, String> {
    let status = response.status();
    let body = response
        .text()
        .await
        .map_err(|error| format!("Area metadata response could not be read: {error}"))?;
    if !status.is_success() {
        return Err(format!("Area metadata server returned {status}: {body}"));
    }
    serde_json::from_str(&body).map_err(|error| error.to_string())
}

pub(crate) fn write_area_metadata_result(
    json: &Value,
    output_dir: String,
) -> Result<AreaMetadataDownloadResult, String> {
    let output_dir = PathBuf::from(output_dir.trim());
    if output_dir.as_os_str().is_empty() {
        return Err("Output directory is required.".to_string());
    }
    fs::create_dir_all(&output_dir).map_err(|error| error.to_string())?;

    let filename = format!("area-metadata-{}.json", Utc::now().format("%Y%m%d-%H%M%S"));
    let output_path = output_dir.join(filename);
    fs::write(
        &output_path,
        serde_json::to_vec_pretty(json).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    let files = write_area_metadata_derived_files(json, &output_path)?;

    Ok(area_metadata_result(
        json,
        output_path.to_string_lossy().to_string(),
        files,
    ))
}

pub(crate) fn area_metadata_result(
    json: &Value,
    output_path: String,
    files: AreaMetadataOutputFiles,
) -> AreaMetadataDownloadResult {
    let preview_layers = area_preview_layers(json);
    let resolved_output_path = if output_path.trim().is_empty() {
        json.get("outputPath")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string()
    } else {
        output_path
    };
    let resolved_files = if files.json.is_empty() {
        let raw = json.get("files").unwrap_or(&Value::Null);
        AreaMetadataOutputFiles {
            json: raw
                .get("json")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            panoids_txt: raw
                .get("panoidsTxt")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string(),
            ..AreaMetadataOutputFiles::default()
        }
    } else {
        files
    };
    AreaMetadataDownloadResult {
        output_path: resolved_output_path,
        files: resolved_files,
        success_count: json_count(json, "successCount", "successResults"),
        error_count: json_count(json, "errorCount", "errorResults"),
        unique_pano_ids: json_count(json, "uniquePanoIdCount", "uniquePanoIds"),
        checked_locations: json
            .get("checkedLocations")
            .and_then(|value| value.as_u64())
            .unwrap_or_default() as usize,
        download_time: json
            .get("downloadTime")
            .and_then(|value| value.as_i64())
            .unwrap_or_else(|| Utc::now().timestamp_millis()),
        duration_millis: json
            .get("durationMillis")
            .and_then(|value| value.as_i64())
            .unwrap_or_default(),
        coverage_qa: json.get("coverageQa").cloned().unwrap_or(Value::Null),
        preview_locations: preview_layers
            .success
            .iter()
            .map(|point| AreaPoint {
                lat: point.lat,
                lng: point.lng,
            })
            .collect(),
        preview_layers,
    }
}

fn write_area_metadata_derived_files(
    json: &Value,
    output_path: &PathBuf,
) -> Result<AreaMetadataOutputFiles, String> {
    let success_results = json_array(json, "successResults");
    let error_results = json_array(json, "errorResults");
    let unique_panoids = json_array(json, "uniquePanoIds");
    let panoids_txt = output_path.with_extension("panoids.txt");
    let metadata_csv = output_path.with_extension("metadata.csv");
    let success_json = output_path.with_extension("success.json");
    let errors_json = output_path.with_extension("errors.json");
    let summary_json = output_path.with_extension("summary.json");

    let panoid_text = unique_panoids
        .iter()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>()
        .join("\n");
    fs::write(
        &panoids_txt,
        if panoid_text.is_empty() {
            String::new()
        } else {
            format!("{panoid_text}\n")
        },
    )
    .map_err(|error| error.to_string())?;

    write_area_metadata_csv(&metadata_csv, &success_results)?;
    fs::write(
        &success_json,
        serde_json::to_vec_pretty(&Value::Array(success_results.clone()))
            .map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    fs::write(
        &errors_json,
        serde_json::to_vec_pretty(&Value::Array(error_results.clone()))
            .map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;

    let files = AreaMetadataOutputFiles {
        json: output_path.to_string_lossy().to_string(),
        panoids_txt: panoids_txt.to_string_lossy().to_string(),
        metadata_csv: metadata_csv.to_string_lossy().to_string(),
        success_json: success_json.to_string_lossy().to_string(),
        errors_json: errors_json.to_string_lossy().to_string(),
        summary_json: summary_json.to_string_lossy().to_string(),
    };
    let summary = serde_json::json!({
        "schemaVersion": 1,
        "type": "area-metadata-result",
        "jobId": json.get("jobId").and_then(Value::as_str).unwrap_or(""),
        "createdAtMillis": json.get("downloadTime").and_then(Value::as_i64).unwrap_or_else(|| Utc::now().timestamp_millis()) - json.get("durationMillis").and_then(Value::as_i64).unwrap_or_default(),
        "finishedAtMillis": json.get("downloadTime").and_then(Value::as_i64).unwrap_or_else(|| Utc::now().timestamp_millis()),
        "durationMillis": json.get("durationMillis").and_then(Value::as_i64).unwrap_or_default(),
        "input": json.get("input").cloned().unwrap_or(Value::Null),
        "coverage": json.get("coverage").cloned().unwrap_or(Value::Null),
        "coverageQa": json.get("coverageQa").cloned().unwrap_or(Value::Null),
        "counts": {
            "checkedLocations": json.get("checkedLocations").and_then(Value::as_u64).unwrap_or_default(),
            "successResults": success_results.len(),
            "errorResults": error_results.len(),
            "uniquePanoIds": unique_panoids.len()
        },
        "files": {
            "json": files.json.clone(),
            "panoidsTxt": files.panoids_txt.clone(),
            "metadataCsv": files.metadata_csv.clone(),
            "successJson": files.success_json.clone(),
            "errorsJson": files.errors_json.clone()
        }
    });
    fs::write(
        &summary_json,
        serde_json::to_vec_pretty(&summary).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;

    Ok(files)
}

fn json_array(json: &Value, key: &str) -> Vec<Value> {
    json.get(key)
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

pub(crate) fn json_count(json: &Value, count_key: &str, array_key: &str) -> usize {
    json.get(count_key)
        .and_then(Value::as_u64)
        .and_then(|value| usize::try_from(value).ok())
        .unwrap_or_else(|| {
            json.get(array_key)
                .and_then(Value::as_array)
                .map(Vec::len)
                .unwrap_or_default()
        })
}

fn write_area_metadata_csv(path: &PathBuf, success_results: &[Value]) -> Result<(), String> {
    let mut writer = csv::Writer::from_path(path).map_err(|error| error.to_string())?;
    writer
        .write_record([
            "panoid",
            "lat",
            "lng",
            "year",
            "month",
            "day",
            "copyright",
            "source",
            "status",
            "error",
        ])
        .map_err(|error| error.to_string())?;
    for item in success_results {
        let date = item.get("date").unwrap_or(&Value::Null);
        let location = item.get("location").unwrap_or(&Value::Null);
        let row = vec![
            item.get("panoId")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            number_field(location.get("lat")),
            number_field(location.get("lng")),
            integer_field(date.get("year")),
            integer_field(date.get("month")),
            integer_field(date.get("day")),
            item.get("copyright")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string(),
            "area-metadata".to_string(),
            "success".to_string(),
            String::new(),
        ];
        writer
            .write_record(row)
            .map_err(|error| error.to_string())?;
    }
    writer.flush().map_err(|error| error.to_string())
}

fn number_field(value: Option<&Value>) -> String {
    value
        .and_then(Value::as_f64)
        .map(|value| format!("{value:.8}"))
        .unwrap_or_default()
}

fn integer_field(value: Option<&Value>) -> String {
    value
        .and_then(Value::as_i64)
        .map(|value| value.to_string())
        .unwrap_or_default()
}


#[cfg(all(test, feature = "desktop"))]
mod tests {
    use super::*;
    use chrono::Utc;
    use std::fs;
    use std::path::PathBuf;

    use crate::commands::area_retry::{
        export_area_retry_candidates, AreaRetryExportRequest, AREA_RETRY_EXPORT_VERSION,
    };
    use crate::commands::export::{
        export_area_selection, AreaSelectionExportRequest, AreaSelectionExportRow,
    };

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
    fn area_metadata_result_can_remain_in_memory_until_export() {
        let json = serde_json::json!({
            "successResults": [{
                "panoId": "memory-pano",
                "location": { "lat": -37.81, "lng": 145.01 },
                "error": false
            }],
            "errorResults": [],
            "uniquePanoIds": ["memory-pano"],
            "checkedLocations": 1,
            "downloadTime": 1_700_000_001_000i64,
            "durationMillis": 250
        });

        let result = area_metadata_result(&json, String::new(), AreaMetadataOutputFiles::default());

        assert!(result.output_path.is_empty());
        assert!(result.files.json.is_empty());
        assert!(result.files.panoids_txt.is_empty());
        assert_eq!(result.success_count, 1);
        assert_eq!(result.unique_pano_ids, 1);
        assert_eq!(result.checked_locations, 1);
        assert_eq!(result.preview_layers.success[0].pano_id, "memory-pano");
    }

    #[test]
    fn area_metadata_result_writes_consistent_derived_files() {
        let output = temp_dir("derived-files");
        let json = serde_json::json!({
            "jobId": "area_test",
            "successResults": [
                {
                    "panoId": "pano-a",
                    "location": { "lat": -37.81, "lng": 145.01 },
                    "date": { "year": 2024, "month": 8, "day": 2 },
                    "copyright": "Google",
                    "error": false
                },
                {
                    "panoId": "pano-b",
                    "location": { "lat": -37.82, "lng": 145.02 },
                    "date": { "year": 2023, "month": 7, "day": 1 },
                    "copyright": "Google",
                    "error": false
                }
            ],
            "errorResults": [
                { "location": { "lat": -37.83, "lng": 145.03 }, "message": "timeout", "error": true }
            ],
            "checkedLocations": 3,
            "downloadTime": 1_700_000_001_000i64,
            "durationMillis": 1_000,
            "input": {
                "boundsCoordinates": [
                    { "lat": -37.80, "lng": 145.00 },
                    { "lat": -37.80, "lng": 145.04 },
                    { "lat": -37.84, "lng": 145.04 },
                    { "lat": -37.84, "lng": 145.00 }
                ],
                "crawlingDistanceMeters": 463,
                "options": {
                    "outdoorOnly": true,
                    "searchType": "RPC_PHOTO",
                    "searchMode": "geophoto",
                    "apiKey": "must-not-be-exported"
                }
            },
            "serverUrl": "https://secret.invalid",
            "coverage": { "strategy": "fast-geophoto", "probeSpacingMeters": 35, "concurrency": 512 },
            "coverageQa": {
                "schemaVersion": 1,
                "generatorVersion": "p6.3-probe-cell-summary-v1",
                "probeSummary": {
                    "plannedProbes": 3,
                    "checkedProbes": 3,
                    "completedProbes": 2,
                    "failedProbes": 1,
                    "unprocessedProbes": 0,
                    "complete": true
                },
                "cellGrid": { "rows": 1, "columns": 1, "totalCells": 1, "populatedCells": 1 },
                "cells": [{
                    "cellId": "r0-c0",
                    "row": 0,
                    "column": 0,
                    "plannedProbes": 3,
                    "checkedProbes": 3,
                    "failedProbes": 1,
                    "unprocessedProbes": 0
                }],
                "gapClassification": {
                    "schemaVersion": 1,
                    "classifierVersion": "p6.3-gap-classifier-v1",
                    "confidenceModel": "deterministic-evidence-v1",
                    "summary": {
                        "inAreaCells": 1,
                        "gapCells": 1,
                        "coveredCells": 0,
                        "retryRecommendedCells": 1
                    },
                    "cells": [{
                        "cellId": "r0-c0",
                        "row": 0,
                        "column": 0,
                        "bounds": { "south": -37.84, "west": 145.00, "north": -37.80, "east": 145.04 },
                        "center": { "lat": -37.82, "lng": 145.02 },
                        "category": "probes-failed",
                        "isGap": true,
                        "retryRecommended": true,
                        "confidenceLevel": "high",
                        "confidenceScore": 1.0,
                        "reasonCodes": ["partial-probe-failures"]
                    }]
                }
            },
            "uniquePanoIds": ["pano-a", "pano-b"],
            "filters": { "date": { "from": "", "to": "" }, "copyright": "", "sampleSize": 0 }
        });

        let result =
            write_area_metadata_result(&json, output.to_string_lossy().to_string()).unwrap();
        assert!(PathBuf::from(&result.files.json).exists());
        assert_eq!(result.preview_locations.len(), 2);
        assert_eq!(result.preview_layers.total_success, 2);
        assert_eq!(result.preview_layers.total_errors, 1);
        assert_eq!(result.preview_layers.success[0].pano_id, "pano-a");
        assert_eq!(result.preview_layers.success[0].year, Some(2024));
        assert_eq!(result.preview_layers.success[0].source, "area-metadata");
        assert_eq!(result.preview_layers.success[0].copyright, "Google");
        assert_eq!(result.preview_layers.errors[0].message, "timeout");
        assert_eq!(result.coverage_qa["schemaVersion"], 1);
        assert_eq!(
            result.coverage_qa["gapClassification"]["classifierVersion"],
            "p6.3-gap-classifier-v1"
        );
        assert_eq!(
            fs::read_to_string(&result.files.panoids_txt).unwrap(),
            "pano-a\npano-b\n"
        );

        let mut reader = csv::Reader::from_path(&result.files.metadata_csv).unwrap();
        let rows = reader.records().collect::<Result<Vec<_>, _>>().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].get(0), Some("pano-a"));
        assert_eq!(rows[0].get(7), Some("area-metadata"));

        let success: Value =
            serde_json::from_slice(&fs::read(&result.files.success_json).unwrap()).unwrap();
        let errors: Value =
            serde_json::from_slice(&fs::read(&result.files.errors_json).unwrap()).unwrap();
        let summary: Value =
            serde_json::from_slice(&fs::read(&result.files.summary_json).unwrap()).unwrap();
        let saved_json: Value =
            serde_json::from_slice(&fs::read(&result.files.json).unwrap()).unwrap();
        assert_eq!(success.as_array().unwrap().len(), 2);
        assert_eq!(errors.as_array().unwrap().len(), 1);
        assert_eq!(saved_json["coverageQa"]["schemaVersion"], 1);
        assert_eq!(
            saved_json["coverageQa"]["gapClassification"]["classifierVersion"],
            "p6.3-gap-classifier-v1"
        );
        assert_eq!(summary["counts"]["uniquePanoIds"], 2);
        assert_eq!(summary["coverageQa"]["probeSummary"]["failedProbes"], 1);
        assert_eq!(summary["coverageQa"]["cells"][0]["cellId"], "r0-c0");
        assert_eq!(
            summary["coverageQa"]["gapClassification"]["cells"][0]["category"],
            "probes-failed"
        );
        assert_eq!(summary["files"]["panoidsTxt"], result.files.panoids_txt);

        let selected_csv = output.join("chosen-area-selection.csv");
        let export = export_area_selection(AreaSelectionExportRequest {
            output_path: result.output_path.clone(),
            destination_path: Some(selected_csv.to_string_lossy().to_string()),
            rows: vec![AreaSelectionExportRow {
                pano_id: "pano-a".to_string(),
                lat: -37.81,
                lng: 145.01,
                year: Some(2024),
                month: Some(8),
                day: Some(2),
                source: "area-metadata".to_string(),
                status: "success".to_string(),
                message: String::new(),
            }],
        })
        .unwrap();
        assert_eq!(PathBuf::from(&export.csv), selected_csv);
        assert_eq!(
            PathBuf::from(&export.txt),
            output.join("chosen-area-selection.txt")
        );
        assert_eq!(export.count, 1);
        assert_eq!(fs::read_to_string(&export.txt).unwrap(), "pano-a\n");
        let exported_csv = fs::read_to_string(&export.csv).unwrap();
        assert!(exported_csv.contains("panoid,lat,lng,year,month,day,source,status,message"));
        assert!(exported_csv.contains("pano-a"));

        let retry_output = output.join("chosen-retry-output");
        fs::create_dir_all(&retry_output).unwrap();
        let retry_export = export_area_retry_candidates(AreaRetryExportRequest {
            output_path: result.output_path.clone(),
            destination_dir: Some(retry_output.to_string_lossy().to_string()),
        })
        .unwrap();
        assert_eq!(retry_export.count, 1);
        let retry_json_path = PathBuf::from(&retry_export.json);
        assert_eq!(retry_json_path.parent(), Some(retry_output.as_path()));
        assert_eq!(retry_export.by_category["probes-failed"], 1);
        assert_eq!(retry_export.by_confidence["high"], 1);
        let retry_json_text = fs::read_to_string(&retry_export.json).unwrap();
        assert!(!retry_json_text.contains("must-not-be-exported"));
        assert!(!retry_json_text.contains("secret.invalid"));
        assert!(!retry_json_text.contains(&output.to_string_lossy().to_string()));
        let retry_json: Value = serde_json::from_str(&retry_json_text).unwrap();
        assert_eq!(retry_json["schemaVersion"], 1);
        assert_eq!(retry_json["exportVersion"], AREA_RETRY_EXPORT_VERSION);
        assert_eq!(retry_json["summary"]["count"], 1);
        assert_eq!(retry_json["summary"]["plannedProbes"], 3);
        assert_eq!(retry_json["summary"]["failedProbes"], 1);
        assert_eq!(retry_json["candidates"][0]["cellId"], "r0-c0");
        assert_eq!(
            retry_json["candidates"][0]["reasonCodes"][0],
            "partial-probe-failures"
        );
        assert_eq!(
            retry_json["source"]["resultFile"],
            PathBuf::from(&result.output_path)
                .file_name()
                .unwrap()
                .to_string_lossy()
                .to_string()
        );
        let retry_geojson: Value =
            serde_json::from_slice(&fs::read(&retry_export.geojson).unwrap()).unwrap();
        assert_eq!(retry_geojson["type"], "FeatureCollection");
        assert_eq!(retry_geojson["features"].as_array().unwrap().len(), 1);
        assert_eq!(
            retry_geojson["features"][0]["geometry"]["coordinates"][0]
                .as_array()
                .unwrap()
                .len(),
            5
        );
        assert_eq!(
            retry_geojson["features"][0]["geometry"]["coordinates"][0][0],
            retry_geojson["features"][0]["geometry"]["coordinates"][0][4]
        );
        let retry_csv = fs::read_to_string(&retry_export.csv).unwrap();
        assert!(retry_csv.contains("cellId,row,column,category,confidenceLevel"));
        assert!(retry_csv.contains("r0-c0,0,0,probes-failed,high"));
        let _ = fs::remove_dir_all(output);
    }

    fn desktop_area_request(options: serde_json::Value) -> AreaMetadataRequest {
        serde_json::from_value(serde_json::json!({
            "strategy": "fast-geophoto",
            "boundsCoordinates": [
                { "lat": -37.8136, "lng": 145.0406 },
                { "lat": -37.8136, "lng": 145.0 },
                { "lat": -37.84, "lng": 145.0 }
            ],
            "crawlingDistanceMeters": 463,
            "options": options,
            "filters": { "date": { "from": "", "to": "" }, "copyright": "", "sampleSize": 0 }
        }))
        .unwrap()
    }

    #[test]
    fn desktop_area_request_forwards_explicit_policy_options() {
        // The desktop bug this guards: serde used to drop searchMode and
        // legacyCompatibility because AreaMetadataOptions had no such fields.
        let request = desktop_area_request(serde_json::json!({
            "outdoorOnly": true,
            "searchType": "SVV_TILE_RPC_PHOTO",
            "searchMode": "rpc",
            "legacyCompatibility": false
        }));
        let forwarded = serde_json::to_value(&request).unwrap();
        assert_eq!(forwarded["options"]["searchMode"], "rpc");
        assert_eq!(forwarded["options"]["legacyCompatibility"], false);
        assert!(forwarded.get("seedPoints").is_none());
    }

    #[test]
    fn desktop_area_request_without_policy_fields_forwards_legacy_defaults() {
        let request = desktop_area_request(serde_json::json!({
            "outdoorOnly": true,
            "searchType": "SVV_TILE_RPC_PHOTO"
        }));
        let forwarded = serde_json::to_value(&request).unwrap();
        assert_eq!(forwarded["options"]["searchMode"], "geophoto");
        assert_eq!(forwarded["options"]["legacyCompatibility"], true);
    }
}
