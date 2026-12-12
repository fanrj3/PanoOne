use std::collections::HashMap;

use serde::Serialize;
use serde_json::Value;

use crate::commands::area::{json_count, AreaPoint};

const AREA_PREVIEW_LIMIT: usize = 5_000;

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AreaPreviewLayers {
    pub(crate) success: Vec<AreaPreviewPoint>,
    pub(crate) errors: Vec<AreaPreviewPoint>,
    pub(crate) clusters: Vec<AreaPreviewCluster>,
    pub(crate) total_success: usize,
    pub(crate) total_errors: usize,
    pub(crate) sampled: bool,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AreaPreviewPoint {
    pub(crate) lat: f64,
    pub(crate) lng: f64,
    pub(crate) pano_id: String,
    pub(crate) status: String,
    pub(crate) message: String,
    pub(crate) year: Option<i64>,
    pub(crate) month: Option<i64>,
    pub(crate) day: Option<i64>,
    pub(crate) source: String,
    pub(crate) copyright: String,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AreaPreviewCluster {
    pub(crate) lat: f64,
    pub(crate) lng: f64,
    pub(crate) count: usize,
    pub(crate) status: String,
}

pub(crate) fn area_preview_layers(json: &Value) -> AreaPreviewLayers {
    let success_all = area_preview_points_from_array(json, "successResults", "success");
    let error_all = area_preview_points_from_array(json, "errorResults", "error");
    let total_success = json_count(json, "successCount", "successResults");
    let total_errors = json_count(json, "errorCount", "errorResults");
    let sampled = total_success > AREA_PREVIEW_LIMIT || total_errors > AREA_PREVIEW_LIMIT / 2;
    let success = spatial_area_preview_point_sample(success_all, AREA_PREVIEW_LIMIT);
    let errors = spatial_area_preview_point_sample(error_all, AREA_PREVIEW_LIMIT / 2);
    let clusters = area_preview_clusters(&success, &errors, 72);
    AreaPreviewLayers {
        success,
        errors,
        clusters,
        total_success,
        total_errors,
        sampled,
    }
}

fn area_preview_points_from_array(json: &Value, key: &str, status: &str) -> Vec<AreaPreviewPoint> {
    json.get(key)
        .and_then(|value| value.as_array())
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let location = item
                        .get("location")
                        .or_else(|| item.get("point"))
                        .or_else(|| item.get("checkedLocation"))?;
                    let lat = location.get("lat")?.as_f64()?;
                    let lng = location.get("lng")?.as_f64()?;
                    if !lat.is_finite() || !lng.is_finite() {
                        return None;
                    }
                    Some(AreaPreviewPoint {
                        lat,
                        lng,
                        pano_id: item
                            .get("panoId")
                            .or_else(|| item.get("panoid"))
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                        status: status.to_string(),
                        message: item
                            .get("message")
                            .or_else(|| item.get("error"))
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                        year: item
                            .get("date")
                            .and_then(|date| date.get("year"))
                            .and_then(Value::as_i64),
                        month: item
                            .get("date")
                            .and_then(|date| date.get("month"))
                            .and_then(Value::as_i64),
                        day: item
                            .get("date")
                            .and_then(|date| date.get("day"))
                            .and_then(Value::as_i64),
                        source: item
                            .get("source")
                            .and_then(Value::as_str)
                            .unwrap_or("area-metadata")
                            .to_string(),
                        copyright: item
                            .get("copyright")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string(),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

fn spatial_area_preview_point_sample(
    points: Vec<AreaPreviewPoint>,
    limit: usize,
) -> Vec<AreaPreviewPoint> {
    let sampled = spatial_area_preview_sample(
        points
            .iter()
            .map(|point| AreaPoint {
                lat: point.lat,
                lng: point.lng,
            })
            .collect(),
        limit,
    );
    let mut by_location: HashMap<String, Vec<AreaPreviewPoint>> = HashMap::new();
    for point in points {
        by_location
            .entry(format!("{:.7},{:.7}", point.lat, point.lng))
            .or_default()
            .push(point);
    }
    sampled
        .into_iter()
        .filter_map(|point| {
            by_location
                .get_mut(&format!("{:.7},{:.7}", point.lat, point.lng))
                .and_then(Vec::pop)
        })
        .collect()
}

fn area_preview_clusters(
    success: &[AreaPreviewPoint],
    errors: &[AreaPreviewPoint],
    grid_size: usize,
) -> Vec<AreaPreviewCluster> {
    let all = success.iter().chain(errors.iter()).collect::<Vec<_>>();
    if all.is_empty() || grid_size == 0 {
        return Vec::new();
    }
    let min_lat = all
        .iter()
        .map(|point| point.lat)
        .fold(f64::INFINITY, f64::min);
    let max_lat = all
        .iter()
        .map(|point| point.lat)
        .fold(f64::NEG_INFINITY, f64::max);
    let min_lng = all
        .iter()
        .map(|point| point.lng)
        .fold(f64::INFINITY, f64::min);
    let max_lng = all
        .iter()
        .map(|point| point.lng)
        .fold(f64::NEG_INFINITY, f64::max);
    let lat_span = (max_lat - min_lat).abs().max(1e-9);
    let lng_span = (max_lng - min_lng).abs().max(1e-9);
    let mut buckets: HashMap<(usize, usize, String), (f64, f64, usize)> = HashMap::new();
    for point in all {
        let x = (((point.lng - min_lng) / lng_span) * grid_size as f64)
            .floor()
            .clamp(0.0, (grid_size - 1) as f64) as usize;
        let y = (((point.lat - min_lat) / lat_span) * grid_size as f64)
            .floor()
            .clamp(0.0, (grid_size - 1) as f64) as usize;
        let entry = buckets
            .entry((x, y, point.status.clone()))
            .or_insert((0.0, 0.0, 0));
        entry.0 += point.lat;
        entry.1 += point.lng;
        entry.2 += 1;
    }
    let mut clusters = buckets
        .into_iter()
        .filter_map(|((_x, _y, status), (lat_sum, lng_sum, count))| {
            if count < 4 {
                return None;
            }
            Some(AreaPreviewCluster {
                lat: lat_sum / count as f64,
                lng: lng_sum / count as f64,
                count,
                status,
            })
        })
        .collect::<Vec<_>>();
    clusters.sort_by(|a, b| b.count.cmp(&a.count));
    clusters.truncate(1_200);
    clusters
}

fn spatial_area_preview_sample(mut locations: Vec<AreaPoint>, limit: usize) -> Vec<AreaPoint> {
    if locations.len() <= limit || limit == 0 {
        return locations;
    }
    let min_lat = locations
        .iter()
        .map(|point| point.lat)
        .fold(f64::INFINITY, f64::min);
    let max_lat = locations
        .iter()
        .map(|point| point.lat)
        .fold(f64::NEG_INFINITY, f64::max);
    let min_lng = locations
        .iter()
        .map(|point| point.lng)
        .fold(f64::INFINITY, f64::min);
    let max_lng = locations
        .iter()
        .map(|point| point.lng)
        .fold(f64::NEG_INFINITY, f64::max);
    let lat_span = (max_lat - min_lat).abs().max(1e-9);
    let lng_span = (max_lng - min_lng).abs().max(1e-9);
    locations.sort_by_key(|point| {
        let x = (((point.lng - min_lng) / lng_span) * 65_535.0).clamp(0.0, 65_535.0) as u32;
        let y = (((point.lat - min_lat) / lat_span) * 65_535.0).clamp(0.0, 65_535.0) as u32;
        spatial_area_hash(x, y)
    });
    let step = locations.len() as f64 / limit as f64;
    (0..limit)
        .filter_map(|index| {
            locations
                .get((index as f64 * step).floor() as usize)
                .cloned()
        })
        .collect()
}

fn spatial_area_hash(x: u32, y: u32) -> u32 {
    let mut value = x.wrapping_mul(73_856_093) ^ y.wrapping_mul(19_349_663);
    value ^= value >> 16;
    value = value.wrapping_mul(2_246_822_507);
    value ^= value >> 13;
    value = value.wrapping_mul(3_266_489_909);
    value ^ (value >> 16)
}

#[cfg(all(test, feature = "desktop"))]
mod tests {
    use super::*;

    #[test]
    fn area_preview_layers_sample_success_errors_and_clusters() {
        let mut success_results = Vec::new();
        for index in 0..6_000 {
            let is_upper_band = index >= 5_000;
            success_results.push(serde_json::json!({
                "panoId": format!("pano-{index}"),
                "location": {
                    "lat": if is_upper_band { -37.815 + (index - 5_000) as f64 * 0.000001 } else { -37.839 + index as f64 * 0.000001 },
                    "lng": 145.0 + (index % 200) as f64 * 0.00001
                }
            }));
        }
        let json = serde_json::json!({
            "successResults": success_results,
            "errorResults": [
                { "location": { "lat": -37.810, "lng": 145.010 }, "message": "timeout" },
                { "location": { "lat": -37.811, "lng": 145.011 }, "message": "not-found" }
            ]
        });
        let preview = area_preview_layers(&json);

        assert_eq!(preview.total_success, 6_000);
        assert_eq!(preview.total_errors, 2);
        assert_eq!(preview.success.len(), AREA_PREVIEW_LIMIT);
        assert_eq!(preview.errors.len(), 2);
        assert!(preview.sampled);
        assert!(!preview.clusters.is_empty());
        assert!(
            preview.success.iter().any(|point| point.lat > -37.82),
            "spatial preview should include the upper latitude band instead of taking only the first 5000 success results"
        );
        assert!(preview.errors.iter().all(|point| point.status == "error"));
    }
}
