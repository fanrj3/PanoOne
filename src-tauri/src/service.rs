//! Terminal-facing HTTP client for the PanoOn local service.
//!
//! This module is intentionally free of `tauri` types so that the CLI binaries
//! (`panoon-tui`, `panoon-worker`) can talk to the backend without pulling any
//! GUI dependency. It mirrors the requests the desktop commands issue.

use std::path::PathBuf;
use std::time::Duration;

use chrono::Utc;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Default backend service URL, matching the desktop default.
pub const DEFAULT_SERVER_URL: &str = "http://127.0.0.1:8787";

pub const AREA_OUTPUT_FILENAME_PREFIX: &str = "area-metadata";

/// Header carrying the controller pairing code for cross-device job calls (R3).
pub const PAIRING_CODE_HEADER: &str = "x-panoon-pairing-code";

pub fn normalize_server_url(value: &str) -> String {
    let trimmed = value.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        DEFAULT_SERVER_URL.to_string()
    } else {
        trimmed.to_string()
    }
}

/// True when a host name or IP literal points at this machine.
pub fn host_is_loopback(host: &str) -> bool {
    let host = host.trim().trim_matches(['[', ']']);
    host.eq_ignore_ascii_case("localhost")
        || host
            .parse::<std::net::IpAddr>()
            .is_ok_and(|address| address.is_loopback())
}

/// True when the controller URL targets this machine (loopback compatibility).
pub fn server_url_is_loopback(server_url: &str) -> bool {
    reqwest::Url::parse(server_url)
        .ok()
        .and_then(|url| url.host_str().map(host_is_loopback))
        .unwrap_or(false)
}

fn pairing_code_header(pairing_code: Option<&str>) -> Option<&str> {
    pairing_code.map(str::trim).filter(|value| !value.is_empty())
}

fn http_client() -> Result<Client, String> {
    http_client_with_timeout(Duration::from_secs(10))
}

fn http_client_with_timeout(timeout: Duration) -> Result<Client, String> {
    Client::builder()
        .no_proxy()
        .timeout(timeout)
        .build()
        .map_err(|error| format!("Failed to build service HTTP client: {error}"))
}

pub fn controller_pairing_code(server_url: &str, supplied: Option<&str>) -> Result<Option<String>, String> {
    let origin = reqwest::Url::parse(server_url).map_err(|error| error.to_string())?.origin();
    let mut code = supplied.and_then(|value| pairing_code_header(Some(value))).map(str::to_owned);
    if code.is_none() {
        let configured_url = std::env::var("PANOON_SERVICE_URL").ok();
        let same_origin = configured_url.as_deref().map(|value| reqwest::Url::parse(value)
            .map(|url| url.origin() == origin).map_err(|error| error.to_string())).transpose()?.unwrap_or(true);
        if same_origin {
            code = std::env::var("PANOON_SERVICE_PAIRING_CODE").ok().filter(|value| !value.trim().is_empty());
        }
    }
    if code.is_none() && !server_url_is_loopback(server_url) {
        let config = crate::cli_config::load().map_err(|error| error.to_string())?;
        if reqwest::Url::parse(&config.server_url).map_err(|error| error.to_string())?.origin() == origin {
            code = Some(config.pairing_code).filter(|value| !value.trim().is_empty());
        }
    }
    if let Some(value) = code.as_mut() {
        *value = value.trim().to_owned();
        if !(4..=64).contains(&value.len()) || !value.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')) {
            return Err("控制服务配对码必须为 4 至 64 个英文字母、数字、连字符或下划线。".to_string());
        }
        crate::observability::redaction::register_secret(value);
    }
    Ok(code)
}

pub fn area_http_client(server_url: &str, supplied: Option<&str>, timeout: Option<Duration>) -> Result<Client, String> {
    let mut headers = reqwest::header::HeaderMap::new();
    if let Some(code) = controller_pairing_code(server_url, supplied)? {
        let mut value = reqwest::header::HeaderValue::from_str(&code).map_err(|error| error.to_string())?;
        value.set_sensitive(true);
        headers.insert(PAIRING_CODE_HEADER, value);
    }
    let mut builder = Client::builder().no_proxy().default_headers(headers).redirect(reqwest::redirect::Policy::none());
    if let Some(timeout) = timeout { builder = builder.timeout(timeout); }
    builder.build().map_err(|error| error.to_string())
}

fn endpoint(server: &str, path: &str) -> String {
    format!(
        "{}/{}",
        server.trim_end_matches('/'),
        path.trim_start_matches('/')
    )
}

async fn get_json(client: &Client, url: String) -> Result<Value, String> {
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|error| format!("Service is unavailable: {error}"))?;
    response_json(response).await
}

async fn post_json(client: &Client, url: String, body: &Value) -> Result<Value, String> {
    let response = client
        .post(url)
        .json(body)
        .send()
        .await
        .map_err(|error| format!("Service is unavailable: {error}"))?;
    response_json(response).await
}

async fn response_json(response: reqwest::Response) -> Result<Value, String> {
    let status = response.status();
    let text = response
        .text()
        .await
        .map_err(|error| format!("Service response could not be read: {error}"))?;
    if !status.is_success() {
        return Err(format!("Service returned {status}: {text}"));
    }
    serde_json::from_str(&text).map_err(|error| format!("Service response is invalid: {error}"))
}

/// Combined health + version status of the backend service.
pub async fn check_service_status(server_url: &str) -> Result<Value, String> {
    let server_url = normalize_server_url(server_url);
    let client = http_client()?;
    let started = std::time::Instant::now();
    let health = client.get(endpoint(&server_url, "/health")).send().await;
    let health_ok = health
        .as_ref()
        .ok()
        .is_some_and(|response| response.status().is_success());
    let latency_ms = started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;
    let version_value = if health_ok {
        client.get(endpoint(&server_url, "/version")).send().await
    } else {
        return Ok(unreachable_status(&server_url, latency_ms, health_ok));
    };
    let version = match version_value {
        Ok(response) if response.status().is_success() => {
            response.json::<Value>().await.unwrap_or(Value::Null)
        }
        _ => Value::Null,
    };
    Ok(serde_json::json!({
        "ok": health_ok && version.is_object(),
        "healthOk": health_ok,
        "versionOk": version.is_object(),
        "latencyMs": latency_ms,
        "serverUrl": server_url,
        "version": version,
        "message": if health_ok { "Service is reachable." } else { "Service is unreachable." },
    }))
}

fn unreachable_status(server_url: &str, latency_ms: u64, health_ok: bool) -> Value {
    serde_json::json!({
        "ok": false,
        "healthOk": health_ok,
        "versionOk": false,
        "latencyMs": latency_ms,
        "serverUrl": server_url,
        "version": Value::Null,
        "message": "Service is unreachable.",
    })
}

// ---------------------------------------------------------------------------
// Area metadata collection
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AreaPoint {
    pub lat: f64,
    pub lng: f64,
}

/// Defaults for the Google area collection policy (P7 Feature 139).
///
/// The legacy StreetViewDownload-compatible grid is the product default: it pairs
/// `fast-geophoto` with `geophoto` search and the 150 ms dispatch throttle behind
/// `legacyCompatibility`. Every layer resolves an absent policy field to these
/// values, so the default no longer depends on which layer launched the crawl.
pub const AREA_DEFAULT_SEARCH_TYPE: &str = "SVV_TILE_RPC_PHOTO";
pub const AREA_DEFAULT_SEARCH_MODE: &str = "geophoto";
pub const AREA_DEFAULT_LEGACY_COMPATIBILITY: bool = true;

fn default_area_outdoor_only() -> bool {
    true
}

fn default_area_search_type() -> String {
    AREA_DEFAULT_SEARCH_TYPE.to_string()
}

fn default_area_search_mode() -> String {
    AREA_DEFAULT_SEARCH_MODE.to_string()
}

fn default_area_legacy_compatibility() -> bool {
    AREA_DEFAULT_LEGACY_COMPATIBILITY
}

/// Area collection policy options. `search_mode` and `legacy_compatibility` are
/// carried through serde instead of being dropped as unknown desktop fields; an
/// old request that omits them deserializes to the legacy defaults.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AreaMetadataOptions {
    #[serde(default = "default_area_outdoor_only")]
    pub outdoor_only: bool,
    #[serde(default = "default_area_search_type")]
    pub search_type: String,
    #[serde(default = "default_area_search_mode")]
    pub search_mode: String,
    #[serde(default = "default_area_legacy_compatibility")]
    pub legacy_compatibility: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AreaDateFilter {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AreaMetadataFilters {
    pub date: AreaDateFilter,
    pub copyright: String,
    pub sample_size: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AreaMetadataRequest {
    #[serde(flatten)]
    pub collection: GsvCollectionRequest,
    pub strategy: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty", deserialize_with = "deserialize_area_bounds")]
    pub bounds_coordinates: Vec<AreaPoint>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub region_geometry: Option<geojson::Geometry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bbox: Option<[f64; 4]>,
    pub crawling_distance_meters: f64,
    #[serde(default)]
    pub options: AreaMetadataOptions,
    pub filters: AreaMetadataFilters,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seed_points: Option<Vec<AreaPoint>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct GsvCollectionRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collection_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collection_planner_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_boundary_policy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sampling_interval_meters: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub radius_multiplier: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub search_radius_meters: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_history: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_adjacent: Option<bool>,
}

impl Default for AreaMetadataOptions {
    fn default() -> Self {
        Self {
            outdoor_only: true,
            search_type: AREA_DEFAULT_SEARCH_TYPE.to_string(),
            search_mode: AREA_DEFAULT_SEARCH_MODE.to_string(),
            legacy_compatibility: AREA_DEFAULT_LEGACY_COMPATIBILITY,
        }
    }
}

pub fn deserialize_area_bounds<'de, D, T>(deserializer: D) -> Result<Vec<T>, D::Error>
where D: serde::Deserializer<'de>, T: Deserialize<'de> {
    let points = Vec::<T>::deserialize(deserializer)?;
    if points.len() < 3 {
        return Err(serde::de::Error::custom("区域范围至少需要三个坐标。"));
    }
    Ok(points)
}

pub fn validate_area_metadata_request(request: &AreaMetadataRequest) -> Result<(), String> {
    if let Some(mode) = request.collection.collection_mode.as_deref() {
        if mode != "tile" && mode != "sample" {
            return Err("collectionMode 必须是 tile 或 sample。".to_string());
        }
        let version = request.collection.collection_planner_version.as_deref().unwrap_or("gsv-collection-units-v2");
        let policy = match version {
            "gsv-collection-units-v1" => "region",
            "gsv-collection-units-v2" => "query-unit",
            _ => return Err("不支持当前采集规划版本。".to_string()),
        };
        if request.collection.result_boundary_policy.as_deref().is_some_and(|value| value != policy) {
            return Err("结果边界规则与采集规划版本不一致。".to_string());
        }
        let spacing = request.collection.sampling_interval_meters.unwrap_or(request.crawling_distance_meters);
        if !spacing.is_finite() || !(10.0..=5000.0).contains(&spacing) {
            return Err("采样间隔必须在 10 至 5000 米之间。".to_string());
        }
        let multiplier = request.collection.radius_multiplier.unwrap_or(1.0);
        if ![0.5, 1.0, 2.0].contains(&multiplier) {
            return Err("半径倍数必须是 0.5、1 或 2。".to_string());
        }
        if let Some(radius) = request.collection.search_radius_meters {
            if mode != "sample" || radius != spacing * multiplier {
                return Err("搜索半径与采样间隔及倍数不一致。".to_string());
            }
        }
        if mode == "tile" && (request.collection.include_history == Some(true) || request.collection.include_adjacent == Some(true)) {
            return Err("瓦片采集仅支持当前覆盖记录。".to_string());
        }
    }
    if let Some(geometry) = &request.region_geometry {
        validate_region_geometry(geometry)?;
    }
    if (!request.bounds_coordinates.is_empty() && request.bounds_coordinates.len() < 3)
        || (request.region_geometry.is_none() && request.bounds_coordinates.is_empty() && request.bbox.is_none()) {
        return Err("Area requires at least three coordinates.".to_string());
    }
    for point in &request.bounds_coordinates {
        validate_region_coordinate(point.lng, point.lat)?;
    }
    if request.region_geometry.is_none() && request.bounds_coordinates.is_empty() {
        if let Some(bounds) = request.bbox { validate_region_bbox(bounds)?; }
    }
    if !request.crawling_distance_meters.is_finite() || request.crawling_distance_meters < 10.0 {
        return Err("Search density distance must be at least 10 meters.".to_string());
    }
    Ok(())
}

pub fn validate_region_coordinate(longitude: f64, latitude: f64) -> Result<(), String> {
    if !longitude.is_finite() || !latitude.is_finite()
        || !(-180.0..=180.0).contains(&longitude) || !(-85.0..=85.0).contains(&latitude)
    {
        return Err("范围坐标必须使用有效的 WGS84 经度与纬度，纬度需要位于 -85 至 85。".to_string());
    }
    Ok(())
}

pub fn validate_region_bbox([west, south, east, north]: [f64; 4]) -> Result<(), String> {
    validate_region_coordinate(west, south)?;
    validate_region_coordinate(east, north)?;
    if west >= east || south >= north || east - west > 180.0 {
        return Err("bbox 需要有效的 west、south、east、north。".to_string());
    }
    Ok(())
}

pub fn validate_region_service_capabilities(version: &Value, geometry: &geojson::Geometry) -> Result<(), String> {
    let metadata = &version["areaMetadata"];
    if metadata["regionGeometrySchemaVersion"].as_u64().unwrap_or(0) < 2 {
        return Err("当前控制服务不支持完整区域几何，请升级至支持 regionGeometrySchemaVersion 2 的版本。".to_string());
    }
    let geometry_type = match &geometry.value {
        geojson::Value::Polygon(_) => "Polygon",
        geojson::Value::MultiPolygon(_) => "MultiPolygon",
        _ => return Err("范围需要使用 Polygon 或 MultiPolygon。".to_string()),
    };
    if !metadata["regionGeometryTypes"].as_array().is_some_and(|types| types.iter().any(|value| value.as_str() == Some(geometry_type))) {
        return Err("当前控制服务不支持所选区域几何类型，请升级控制服务。".to_string());
    }
    Ok(())
}

pub async fn ensure_region_service_support(client: &Client, server_url: &str, geometry: Option<&geojson::Geometry>) -> Result<(), String> {
    ensure_area_collection_service_support(client, server_url, geometry, None).await
}

pub async fn ensure_area_collection_service_support(client: &Client, server_url: &str, geometry: Option<&geojson::Geometry>, collection: Option<&GsvCollectionRequest>) -> Result<(), String> {
    let collection_mode = collection.is_some_and(|value| value.collection_mode.is_some());
    if geometry.is_some() || collection_mode {
        let version = get_json(client, endpoint(server_url, "/version")).await?;
        if collection_mode && !version["features"].as_array().is_some_and(|features| features.iter().any(|value| value.as_str() == Some("gsv-collection-modes-v1"))) {
            return Err("当前控制服务不支持 GSV 采集模式，请升级控制服务。".to_string());
        }
        let query_unit_boundary = collection_mode && collection.unwrap().collection_planner_version.as_deref() != Some("gsv-collection-units-v1");
        if query_unit_boundary && !version["features"].as_array().is_some_and(|features| features.iter().any(|value| value.as_str() == Some("gsv-query-unit-boundary-v1"))) {
            return Err("当前控制服务不支持宽容边界采集，请升级控制服务。".to_string());
        }
        if let Some(geometry) = geometry { validate_region_service_capabilities(&version, geometry)?; }
    }
    Ok(())
}

pub fn validate_region_geometry(geometry: &geojson::Geometry) -> Result<(), String> {
    let polygons = match &geometry.value {
        geojson::Value::Polygon(polygon) => vec![polygon],
        geojson::Value::MultiPolygon(polygons) if !polygons.is_empty() => polygons.iter().collect(),
        _ => return Err("范围需要使用非空的 GeoJSON Polygon 或 MultiPolygon。".to_string()),
    };
    for polygon in polygons {
        if polygon.is_empty() {
            return Err("多边形需要包含外环。".to_string());
        }
        let mut west = f64::INFINITY;
        let mut east = f64::NEG_INFINITY;
        for ring in polygon {
            if ring.len() < 4 || ring.first() != ring.last() {
                return Err("多边形环需要至少四个坐标并且首尾闭合。".to_string());
            }
            for point in ring {
                if point.len() != 2 {
                    return Err("范围坐标需要使用 [longitude, latitude]。".to_string());
                }
                validate_region_coordinate(point[0], point[1])?;
                west = west.min(point[0]);
                east = east.max(point[0]);
            }
        }
        if east - west > 180.0 {
            return Err("单个多边形经度跨度不能超过 180 度。".to_string());
        }
    }
    Ok(())
}

pub async fn area_job_start(
    server_url: &str,
    request: &AreaMetadataRequest,
) -> Result<Value, String> {
    validate_area_metadata_request(request)
        .map_err(|error| format!("Invalid area request: {error}"))?;
    let client = area_http_client(server_url, None, Some(Duration::from_secs(10)))?;
    ensure_area_collection_service_support(&client, server_url, request.region_geometry.as_ref(), Some(&request.collection)).await?;
    post_json(
        &client,
        endpoint(server_url, "/v1/area/jobs"),
        &serde_json::to_value(request).map_err(|error| error.to_string())?,
    )
    .await
}

pub async fn area_job_snapshot(server_url: &str, job_id: &str) -> Result<Value, String> {
    let client = area_http_client(server_url, None, Some(Duration::from_secs(10)))?;
    get_json(
        &client,
        endpoint(server_url, &format!("/v1/area/jobs/{job_id}")),
    )
    .await
}

pub async fn area_job_cancel(server_url: &str, job_id: &str) -> Result<Value, String> {
    let client = area_http_client(server_url, None, Some(Duration::from_secs(10)))?;
    let response = client
        .post(endpoint(
            server_url,
            &format!("/v1/area/jobs/{job_id}/cancel"),
        ))
        .send()
        .await
        .map_err(|error| format!("Area service is unavailable: {error}"))?;
    response_json(response).await
}

pub async fn area_job_result(server_url: &str, job_id: &str) -> Result<Value, String> {
    let client = area_http_client(server_url, None, Some(Duration::from_secs(10)))?;
    get_json(
        &client,
        endpoint(server_url, &format!("/v1/area/jobs/{job_id}/result")),
    )
    .await
}

pub async fn tiles_plan(server_url: &str, body: Value) -> Result<Value, String> {
    let client = area_http_client(server_url, None, Some(Duration::from_secs(10)))?;
    if let Some(value) = body.get("regionGeometry") {
        let geometry: geojson::Geometry = serde_json::from_value(value.clone()).map_err(|error| error.to_string())?;
        validate_region_geometry(&geometry)?;
        ensure_region_service_support(&client, server_url, Some(&geometry)).await?;
    }
    post_json(&client, endpoint(server_url, "/v1/area/tiles/plan"), &body).await
}

/// Files produced by a saved area metadata result.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AreaWriteResult {
    pub output_path: String,
    pub files: Vec<(String, String)>,
    pub success_count: usize,
    pub error_count: usize,
    pub unique_pano_ids: usize,
    pub checked_locations: usize,
}

const AREA_OUTPUT_KINDS: [(&str, &str); 6] = [
    ("json", "area metadata JSON"),
    ("panoidsTxt", "panoids list"),
    ("metadataCsv", "metadata CSV"),
    ("successJson", "success results"),
    ("errorsJson", "error results"),
    ("summaryJson", "run summary"),
];

/// Persist an area job result JSON into the canonical derived file set.
pub fn write_area_result(json: &Value, output_dir: &str) -> Result<AreaWriteResult, String> {
    let output_dir = PathBuf::from(output_dir.trim());
    if output_dir.as_os_str().is_empty() {
        return Err("Output directory is required.".to_string());
    }
    std::fs::create_dir_all(&output_dir).map_err(|error| error.to_string())?;

    let filename = format!(
        "{}-{}.json",
        AREA_OUTPUT_FILENAME_PREFIX,
        Utc::now().format("%Y%m%d-%H%M%S")
    );
    let output_path = output_dir.join(filename);
    let pretty = serde_json::to_vec_pretty(json).map_err(|error| error.to_string())?;
    std::fs::write(&output_path, pretty).map_err(|error| error.to_string())?;

    let success_results = json_array(json, "successResults");
    let error_results = json_array(json, "errorResults");
    let unique_panoids = json_array(json, "uniquePanoIds");

    let aux = |extension: &str| output_path.with_extension(extension);
    let panoids_txt = aux("panoids.txt");
    let metadata_csv = aux("metadata.csv");
    let success_json = aux("success.json");
    let errors_json = aux("errors.json");
    let summary_json = aux("summary.json");

    let panoid_text = unique_panoids
        .iter()
        .filter_map(Value::as_str)
        .map(|value| value.to_string())
        .collect::<Vec<_>>()
        .join("\n");
    let panoid_payload = if panoid_text.is_empty() {
        String::new()
    } else {
        format!("{panoid_text}\n")
    };
    std::fs::write(&panoids_txt, panoid_payload).map_err(|error| error.to_string())?;
    write_area_metadata_csv(&metadata_csv, &success_results)?;
    std::fs::write(
        &success_json,
        serde_json::to_vec_pretty(&Value::Array(success_results.clone()))
            .map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    std::fs::write(
        &errors_json,
        serde_json::to_vec_pretty(&Value::Array(error_results.clone()))
            .map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;

    let files: Vec<(String, String)> = vec![
        ("json".to_string(), path_string(&output_path)),
        ("panoidsTxt".to_string(), path_string(&panoids_txt)),
        ("metadataCsv".to_string(), path_string(&metadata_csv)),
        ("successJson".to_string(), path_string(&success_json)),
        ("errorsJson".to_string(), path_string(&errors_json)),
        ("summaryJson".to_string(), path_string(&summary_json)),
    ];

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
        }
    });
    std::fs::write(
        &summary_json,
        serde_json::to_vec_pretty(&summary).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;

    Ok(AreaWriteResult {
        output_path: path_string(&output_path),
        success_count: success_results.len(),
        error_count: error_results.len(),
        unique_pano_ids: unique_panoids.len(),
        checked_locations: json
            .get("checkedLocations")
            .and_then(Value::as_u64)
            .unwrap_or_default() as usize,
        files,
    })
}

pub fn area_output_kinds() -> &'static [(&'static str, &'static str)] {
    &AREA_OUTPUT_KINDS
}

fn path_string(path: &PathBuf) -> String {
    path.to_string_lossy().to_string()
}

fn json_array(json: &Value, key: &str) -> Vec<Value> {
    json.get(key)
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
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

// ---------------------------------------------------------------------------
// Distributed workers
// ---------------------------------------------------------------------------

pub async fn list_distributed_workers(server_url: &str) -> Result<Value, String> {
    let client = http_client()?;
    get_json(&client, endpoint(server_url, "/v1/distributed/workers")).await
}

pub async fn set_distributed_worker_paused(
    server_url: &str,
    node_id: &str,
    paused: bool,
    pairing_code: Option<&str>,
) -> Result<Value, String> {
    let node_id = node_id.trim();
    let suffix = node_id.strip_prefix("node_").unwrap_or_default();
    if !(3..=80).contains(&suffix.len())
        || !suffix
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        return Err("Distributed worker node id is invalid.".to_string());
    }
    let action = if paused { "pause" } else { "resume" };
    let client = http_client()?;
    let mut request = client.post(endpoint(
        server_url,
        &format!("/v1/distributed/workers/{node_id}/{action}"),
    ));
    if let Some(code) = pairing_code_header(pairing_code) {
        request = request.header(PAIRING_CODE_HEADER, code);
    }
    let response = request
        .send()
        .await
        .map_err(|error| format!("Distributed worker service is unavailable: {error}"))?;
    response_json(response).await
}

pub async fn create_distributed_job(
    server_url: &str,
    body: Value,
    pairing_code: Option<&str>,
) -> Result<Value, String> {
    let body = if body.get("inputFileId").is_none() && (body.get("panoids").is_some() || body.get("tasks").is_some()) {
        let input_file_id = upload_distributed_input(server_url, &body, pairing_code).await?;
        serde_json::json!({ "inputFileId": input_file_id, "options": body["options"], "jobId": body["jobId"] })
    } else { body };
    let client = http_client()?;
    let mut request = client
        .post(endpoint(server_url, "/v1/distributed/jobs"))
        .json(&body);
    if let Some(code) = pairing_code_header(pairing_code) {
        request = request.header(PAIRING_CODE_HEADER, code);
    }
    let response = request
        .send()
        .await
        .map_err(|error| format!("Distributed worker service is unavailable: {error}"))?;
    response_json(response).await
}

pub async fn upload_distributed_input(server_url: &str, body: &Value, pairing_code: Option<&str>) -> Result<String, String> {
    let bytes = serde_json::to_vec(body).map_err(|error| error.to_string())?;
    let mut request = http_client()?.post(endpoint(server_url, "/v1/distributed/inputs"))
        .header("Content-Type", "application/json").body(bytes);
    if let Some(code) = pairing_code_header(pairing_code) { request = request.header(PAIRING_CODE_HEADER, code); }
    let response = request.send().await.map_err(|error| format!("输入文件传输失败：{error}"))?;
    let result = response_json(response).await?;
    result["inputFileId"].as_str().map(str::to_owned).ok_or_else(|| "主控没有返回输入文件编号".to_string())
}

/// Newest distributed jobs, newest first. The controller owns job state, so the
/// CLI and TUI read it from here instead of keeping local copies.
pub async fn distributed_jobs(server_url: &str, limit: usize) -> Result<Value, String> {
    let client = http_client()?;
    let limit = limit.clamp(1, 50);
    get_json(
        &client,
        endpoint(server_url, &format!("/v1/distributed/jobs?limit={limit}")),
    )
    .await
}

pub async fn distributed_job_snapshot(server_url: &str, job_id: &str, timeout: Duration) -> Result<Value, String> {
    let client = http_client_with_timeout(timeout)?;
    get_json(
        &client,
        endpoint(server_url, &format!("/v1/distributed/jobs/{job_id}")),
    )
    .await
}

pub async fn set_distributed_job_paused(
    server_url: &str, job_id: &str, paused: bool, pairing_code: Option<&str>,
) -> Result<Value, String> {
    if !(4..=96).contains(&job_id.len()) || !job_id.bytes().all(|v| v.is_ascii_alphanumeric() || matches!(v, b'_' | b'-')) {
        return Err("下载任务编号无效".to_owned());
    }
    let action = if paused { "pause" } else { "resume" };
    let mut request = http_client_with_timeout(Duration::from_secs(6))?
        .post(endpoint(server_url, &format!("/v1/distributed/jobs/{job_id}/{action}")));
    if let Some(code) = pairing_code_header(pairing_code) { request = request.header(PAIRING_CODE_HEADER, code); }
    let response = request.send().await.map_err(|error| format!("下载任务控制服务不可用：{error}"))?;
    response_json(response).await
}

pub async fn cancel_distributed_job(
    server_url: &str,
    job_id: &str,
    pairing_code: Option<&str>,
) -> Result<Value, String> {
    let client = http_client()?;
    let mut request = client.post(endpoint(
        server_url,
        &format!("/v1/distributed/jobs/{job_id}/cancel"),
    ));
    if let Some(code) = pairing_code_header(pairing_code) {
        request = request.header(PAIRING_CODE_HEADER, code);
    }
    let response = request
        .send()
        .await
        .map_err(|error| format!("Distributed worker service is unavailable: {error}"))?;
    response_json(response).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn gsv_collection_parameters_round_trip() {
        for history in [false, true] {
            for adjacent in [false, true] {
                let mut body = area_request_json(json!({}));
                body["collectionMode"] = json!("sample");
                body["samplingIntervalMeters"] = json!(100.0);
                body["radiusMultiplier"] = json!(2.0);
                body["searchRadiusMeters"] = json!(200.0);
                body["includeHistory"] = json!(history);
                body["includeAdjacent"] = json!(adjacent);
                let request: AreaMetadataRequest = serde_json::from_value(body).unwrap();
                validate_area_metadata_request(&request).unwrap();
                let forwarded = serde_json::to_value(request).unwrap();
                assert_eq!(forwarded["collectionMode"], "sample");
                assert_eq!(forwarded["searchRadiusMeters"], 200.0);
                assert_eq!(forwarded["includeHistory"], history);
                assert_eq!(forwarded["includeAdjacent"], adjacent);
                assert!(forwarded.get("seedPoints").is_none());
            }
        }
    }

    fn area_request_json(options: Value) -> Value {
        json!({
            "strategy": "fast-geophoto",
            "boundsCoordinates": [
                { "lat": -37.8136, "lng": 145.0406 },
                { "lat": -37.8136, "lng": 145.0 },
                { "lat": -37.84, "lng": 145.0 }
            ],
            "crawlingDistanceMeters": 463,
            "options": options,
            "filters": { "date": { "from": "", "to": "" }, "copyright": "", "sampleSize": 0 }
        })
    }

    #[test]
    fn area_metadata_options_default_uses_legacy_grid() {
        let options = AreaMetadataOptions::default();
        assert_eq!(options.outdoor_only, true);
        assert_eq!(options.search_type, "SVV_TILE_RPC_PHOTO");
        assert_eq!(options.search_mode, "geophoto");
        assert_eq!(options.legacy_compatibility, true);
    }

    #[test]
    fn area_metadata_options_round_trip_preserves_policy_fields() {
        let options = AreaMetadataOptions {
            outdoor_only: false,
            search_type: "SVV_TILE_RPC_PHOTO".to_string(),
            search_mode: "rpc".to_string(),
            legacy_compatibility: false,
        };
        let serialized = serde_json::to_value(&options).unwrap();
        assert_eq!(serialized["searchMode"], "rpc");
        assert_eq!(serialized["legacyCompatibility"], false);
        let restored: AreaMetadataOptions = serde_json::from_value(serialized).unwrap();
        assert_eq!(restored, options);
    }

    #[test]
    fn area_metadata_options_empty_object_uses_legacy_defaults() {
        let options: AreaMetadataOptions = serde_json::from_value(json!({})).unwrap();
        assert_eq!(options, AreaMetadataOptions::default());
        assert_eq!(options.search_mode, "geophoto");
        assert_eq!(options.legacy_compatibility, true);
    }

    #[test]
    fn area_metadata_request_round_trip_keeps_explicit_policy_fields() {
        let request: AreaMetadataRequest = serde_json::from_value(area_request_json(json!({
            "outdoorOnly": true,
            "searchType": "SVV_TILE_RPC_PHOTO",
            "searchMode": "rpc",
            "legacyCompatibility": false
        })))
        .unwrap();
        assert_eq!(request.options.search_mode, "rpc");
        assert_eq!(request.options.legacy_compatibility, false);

        let forwarded = serde_json::to_value(&request).unwrap();
        assert_eq!(forwarded["options"]["searchMode"], "rpc");
        assert_eq!(forwarded["options"]["legacyCompatibility"], false);
    }

    #[test]
    fn area_metadata_request_without_options_resolves_to_legacy_defaults() {
        let mut body = area_request_json(json!({}));
        body.as_object_mut().unwrap().remove("options");
        let request: AreaMetadataRequest = serde_json::from_value(body).unwrap();
        assert_eq!(request.options, AreaMetadataOptions::default());
        assert_eq!(request.options.search_mode, "geophoto");
        assert_eq!(request.options.legacy_compatibility, true);
    }

    #[test]
    fn area_request_preserves_multiple_polygons_and_holes() {
        let geometry = json!({"type": "MultiPolygon", "coordinates": [
            [[[10,20],[11,20],[11,21],[10,21],[10,20]], [[10.2,20.2],[10.4,20.2],[10.4,20.4],[10.2,20.2]]],
            [[[120,30],[121,30],[121,31],[120,30]]]
        ]});
        let mut body = area_request_json(json!({}));
        body.as_object_mut().unwrap().remove("boundsCoordinates");
        body["regionGeometry"] = geometry.clone();
        let request: AreaMetadataRequest = serde_json::from_value(body).unwrap();
        validate_area_metadata_request(&request).unwrap();
        let forwarded = serde_json::to_value(request).unwrap();
        assert_eq!(serde_json::from_value::<geojson::Geometry>(forwarded["regionGeometry"].clone()).unwrap(),
                   serde_json::from_value::<geojson::Geometry>(geometry).unwrap());
        assert!(forwarded.get("boundsCoordinates").is_none());
    }

    #[test]
    fn area_geometry_rejects_invalid_coordinate_sequences() {
        for value in [json!({"type":"Polygon", "coordinates":[[[0,0],[1,0],[1,1],[0,1]]]}),
                      json!({"type":"Polygon", "coordinates":[[[0,86],[1,86],[1,87],[0,86]]]}),
                      json!({"type":"MultiPolygon", "coordinates":[]})] {
            let geometry: geojson::Geometry = serde_json::from_value(value).unwrap();
            assert!(validate_region_geometry(&geometry).is_err());
        }
    }

    #[test]
    fn area_geometry_service_requires_declared_capability() {
        let geometry: geojson::Geometry = serde_json::from_value(json!({"type":"Polygon",
            "coordinates":[[[0,0],[1,0],[1,1],[0,0]]]})).unwrap();
        assert!(validate_region_service_capabilities(&json!({}), &geometry).is_err());
        assert!(validate_region_service_capabilities(&json!({"areaMetadata":{"regionGeometrySchemaVersion":1}}), &geometry).is_err());
        validate_region_service_capabilities(&json!({"areaMetadata":{"regionGeometrySchemaVersion":2,
            "regionGeometryTypes":["Polygon","MultiPolygon"]}}), &geometry).unwrap();
    }
}
