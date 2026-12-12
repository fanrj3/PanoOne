use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::PathBuf;

use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::commands::export::{area_retry_export_paths, write_area_retry_export_bundle};

pub(crate) const AREA_RETRY_EXPORT_VERSION: &str = "p6.3-retry-candidates-v1";
const AREA_RETRY_CATEGORIES: [&str; 4] = [
    "no-probes-planned",
    "unprocessed",
    "probes-failed",
    "low-confidence-gap",
];

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AreaRetryExportRequest {
    pub(crate) output_path: String,
    #[serde(default)]
    pub(crate) destination_dir: Option<String>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AreaRetryExportResult {
    pub(crate) json: String,
    pub(crate) geojson: String,
    pub(crate) csv: String,
    pub(crate) count: usize,
    pub(crate) by_category: BTreeMap<String, usize>,
    pub(crate) by_confidence: BTreeMap<String, usize>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AreaRetryBounds {
    south: f64,
    west: f64,
    north: f64,
    east: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AreaRetryCenter {
    lat: f64,
    lng: f64,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct AreaRetryProbeFacts {
    planned_probes: u64,
    checked_probes: u64,
    failed_probes: u64,
    unprocessed_probes: u64,
}

#[derive(Debug, Clone)]
struct AreaRetryIndexedFacts {
    component_id: Option<String>,
    row: u64,
    column: u64,
    facts: AreaRetryProbeFacts,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AreaRetryCandidate {
    #[serde(skip_serializing_if = "Option::is_none")]
    component_id: Option<String>,
    cell_id: String,
    row: u64,
    column: u64,
    bounds: AreaRetryBounds,
    center: AreaRetryCenter,
    category: String,
    confidence_level: String,
    confidence_score: f64,
    reason_codes: Vec<String>,
    retry_recommended: bool,
    probe_facts: AreaRetryProbeFacts,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AreaRetryExportSource {
    result_file: String,
    coverage_qa_schema_version: u64,
    gap_classification_schema_version: u64,
    classifier_version: String,
    confidence_model: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AreaRetryExportCriteria {
    retry_recommended: bool,
    categories: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AreaRetryExportSummary {
    pub(crate) count: usize,
    pub(crate) by_category: BTreeMap<String, usize>,
    pub(crate) by_confidence: BTreeMap<String, usize>,
    pub(crate) planned_probes: u64,
    pub(crate) checked_probes: u64,
    pub(crate) failed_probes: u64,
    pub(crate) unprocessed_probes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AreaRetryExportDocument {
    schema_version: u64,
    export_version: String,
    r#type: String,
    generated_at_millis: i64,
    source: AreaRetryExportSource,
    criteria: AreaRetryExportCriteria,
    source_context: Value,
    pub(crate) summary: AreaRetryExportSummary,
    pub(crate) candidates: Vec<AreaRetryCandidate>,
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn export_area_retry_candidates(
    request: AreaRetryExportRequest,
) -> Result<AreaRetryExportResult, String> {
    let source_path = PathBuf::from(request.output_path.trim());
    if !source_path.is_file() {
        return Err(format!(
            "AREA_RETRY_SOURCE_INVALID: {}",
            source_path.display()
        ));
    }
    let default_output_dir = source_path
        .parent()
        .map(PathBuf::from)
        .ok_or_else(|| "AREA_RETRY_SOURCE_INVALID: result path has no parent".to_string())?;
    let output_dir = request
        .destination_dir
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or(default_output_dir);
    if !output_dir.is_dir() {
        return Err(format!(
            "AREA_RETRY_EXPORT_FAILED: output directory does not exist: {}",
            output_dir.display()
        ));
    }
    let source_file = source_path
        .file_name()
        .and_then(|value| value.to_str())
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| "AREA_RETRY_SOURCE_INVALID: result filename is invalid".to_string())?;
    let source_json: Value = serde_json::from_slice(
        &fs::read(&source_path).map_err(|error| format!("AREA_RETRY_SOURCE_INVALID: {error}"))?,
    )
    .map_err(|error| format!("AREA_RETRY_SOURCE_INVALID: {error}"))?;

    let now = Utc::now();
    let document =
        build_area_retry_export_document(&source_json, source_file, now.timestamp_millis())?;
    let json_bytes = serde_json::to_vec_pretty(&document)
        .map_err(|error| format!("AREA_RETRY_EXPORT_FAILED: {error}"))?;
    let geojson_bytes = serde_json::to_vec_pretty(&area_retry_geojson(&document)?)
        .map_err(|error| format!("AREA_RETRY_EXPORT_FAILED: {error}"))?;
    let csv_bytes = area_retry_csv(&document.candidates)?;
    let (json_path, geojson_path, csv_path) =
        area_retry_export_paths(&output_dir, &now.format("%Y%m%d-%H%M%S-%3f").to_string())?;
    write_area_retry_export_bundle(vec![
        (json_path.clone(), json_bytes),
        (geojson_path.clone(), geojson_bytes),
        (csv_path.clone(), csv_bytes),
    ])?;

    Ok(AreaRetryExportResult {
        json: json_path.to_string_lossy().to_string(),
        geojson: geojson_path.to_string_lossy().to_string(),
        csv: csv_path.to_string_lossy().to_string(),
        count: document.summary.count,
        by_category: document.summary.by_category,
        by_confidence: document.summary.by_confidence,
    })
}

pub(crate) fn build_area_retry_export_document(
    source_json: &Value,
    source_file: &str,
    generated_at_millis: i64,
) -> Result<AreaRetryExportDocument, String> {
    let coverage_qa = source_json
        .get("coverageQa")
        .and_then(Value::as_object)
        .ok_or_else(|| "AREA_RETRY_SCHEMA_INVALID: coverageQa is missing".to_string())?;
    let coverage_schema_version =
        required_u64(coverage_qa.get("schemaVersion"), "coverageQa.schemaVersion")?;
    if ![1, 2].contains(&coverage_schema_version) {
        return Err(format!(
            "AREA_RETRY_SCHEMA_UNSUPPORTED: coverageQa schema {coverage_schema_version}"
        ));
    }
    let gap = coverage_qa
        .get("gapClassification")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            "AREA_RETRY_SCHEMA_INVALID: coverageQa.gapClassification is missing".to_string()
        })?;
    let gap_schema_version = required_u64(
        gap.get("schemaVersion"),
        "coverageQa.gapClassification.schemaVersion",
    )?;
    if gap_schema_version != coverage_schema_version {
        return Err(format!(
            "AREA_RETRY_SCHEMA_UNSUPPORTED: gap classification schema {gap_schema_version}"
        ));
    }
    let classifier_version = required_string(
        gap.get("classifierVersion"),
        "coverageQa.gapClassification.classifierVersion",
    )?;
    let confidence_model = required_string(
        gap.get("confidenceModel"),
        "coverageQa.gapClassification.confidenceModel",
    )?;
    let mut component_ids = HashSet::new();
    if coverage_schema_version == 2 {
        let grids = coverage_qa.get("cellGrids").and_then(Value::as_array)
            .ok_or_else(|| "AREA_RETRY_SCHEMA_INVALID: coverageQa.cellGrids is missing".to_string())?;
        for grid in grids {
            let component_id = required_string(grid.get("componentId"), "cellGrids.componentId")?;
            if !component_ids.insert(component_id) {
                return Err("AREA_RETRY_SCHEMA_INVALID: duplicate component grid".to_string());
            }
        }
        if component_ids.is_empty() {
            return Err("AREA_RETRY_SCHEMA_INVALID: component grids are empty".to_string());
        }
    }
    let expected_count = required_u64(
        gap.get("summary")
            .and_then(Value::as_object)
            .and_then(|summary| summary.get("retryRecommendedCells")),
        "coverageQa.gapClassification.summary.retryRecommendedCells",
    )?;
    let facts = area_retry_fact_map(
        coverage_qa
            .get("cells")
            .and_then(Value::as_array)
            .ok_or_else(|| "AREA_RETRY_SCHEMA_INVALID: coverageQa.cells is missing".to_string())?,
        coverage_schema_version,
    )?;
    let classification_cells = gap.get("cells").and_then(Value::as_array).ok_or_else(|| {
        "AREA_RETRY_SCHEMA_INVALID: coverageQa.gapClassification.cells is missing".to_string()
    })?;
    let mut candidates = Vec::new();
    let mut seen = HashSet::new();
    for (index, value) in classification_cells.iter().enumerate() {
        let retry_recommended = value
            .get("retryRecommended")
            .and_then(Value::as_bool)
            .ok_or_else(|| {
                format!(
                    "AREA_RETRY_SCHEMA_INVALID: classification cell {index} has no retryRecommended boolean"
                )
            })?;
        if !retry_recommended {
            continue;
        }
        let candidate = parse_area_retry_candidate(value, index, &facts, coverage_schema_version)?;
        if let Some(component_id) = &candidate.component_id {
            if !component_ids.contains(component_id) {
                return Err(format!("AREA_RETRY_SCHEMA_INVALID: unknown component {component_id}"));
            }
        }
        if !seen.insert(candidate.cell_id.clone()) {
            return Err(format!(
                "AREA_RETRY_SCHEMA_INVALID: duplicate retry cell {}",
                candidate.cell_id
            ));
        }
        candidates.push(candidate);
    }
    candidates.sort_by(|left, right| {
        left.component_id.cmp(&right.component_id).then(left.row
            .cmp(&right.row)
            .then(left.column.cmp(&right.column))
            .then(left.cell_id.cmp(&right.cell_id)))
    });
    if expected_count != candidates.len() as u64 {
        return Err(format!(
            "AREA_RETRY_COUNT_MISMATCH: summary={expected_count}, actual={}",
            candidates.len()
        ));
    }
    if candidates.is_empty() {
        return Err("AREA_RETRY_NONE: no retry-recommended cells".to_string());
    }

    let mut by_category = AREA_RETRY_CATEGORIES
        .iter()
        .map(|category| ((*category).to_string(), 0usize))
        .collect::<BTreeMap<_, _>>();
    let mut by_confidence = ["high", "medium", "low"]
        .iter()
        .map(|level| ((*level).to_string(), 0usize))
        .collect::<BTreeMap<_, _>>();
    let mut summary = AreaRetryExportSummary {
        count: candidates.len(),
        by_category: BTreeMap::new(),
        by_confidence: BTreeMap::new(),
        planned_probes: 0,
        checked_probes: 0,
        failed_probes: 0,
        unprocessed_probes: 0,
    };
    for candidate in &candidates {
        *by_category.entry(candidate.category.clone()).or_default() += 1;
        *by_confidence
            .entry(candidate.confidence_level.clone())
            .or_default() += 1;
        checked_add_retry_metric(
            &mut summary.planned_probes,
            candidate.probe_facts.planned_probes,
            "plannedProbes",
        )?;
        checked_add_retry_metric(
            &mut summary.checked_probes,
            candidate.probe_facts.checked_probes,
            "checkedProbes",
        )?;
        checked_add_retry_metric(
            &mut summary.failed_probes,
            candidate.probe_facts.failed_probes,
            "failedProbes",
        )?;
        checked_add_retry_metric(
            &mut summary.unprocessed_probes,
            candidate.probe_facts.unprocessed_probes,
            "unprocessedProbes",
        )?;
    }
    summary.by_category = by_category;
    summary.by_confidence = by_confidence;

    Ok(AreaRetryExportDocument {
        schema_version: coverage_schema_version,
        export_version: if coverage_schema_version == 2 { "polygon-components-retry-v2" } else { AREA_RETRY_EXPORT_VERSION }.to_string(),
        r#type: "area-retry-candidates".to_string(),
        generated_at_millis,
        source: AreaRetryExportSource {
            result_file: source_file.to_string(),
            coverage_qa_schema_version: coverage_schema_version,
            gap_classification_schema_version: gap_schema_version,
            classifier_version,
            confidence_model,
        },
        criteria: AreaRetryExportCriteria {
            retry_recommended: true,
            categories: AREA_RETRY_CATEGORIES
                .iter()
                .map(|value| (*value).to_string())
                .collect(),
        },
        source_context: safe_area_retry_source_context(source_json)?,
        summary,
        candidates,
    })
}

fn area_retry_fact_map(values: &[Value], schema_version: u64) -> Result<HashMap<String, AreaRetryIndexedFacts>, String> {
    let mut facts = HashMap::new();
    for (index, value) in values.iter().enumerate() {
        let cell_id = required_string(value.get("cellId"), &format!("fact cell {index}.cellId"))?;
        let row = required_u64(value.get("row"), &format!("fact cell {cell_id}.row"))?;
        let column = required_u64(value.get("column"), &format!("fact cell {cell_id}.column"))?;
        let component_id = if schema_version == 2 {
            Some(required_string(value.get("componentId"), &format!("fact cell {cell_id}.componentId"))?)
        } else { None };
        let probe_facts = AreaRetryProbeFacts {
            planned_probes: required_u64(
                value.get("plannedProbes"),
                &format!("fact cell {cell_id}.plannedProbes"),
            )?,
            checked_probes: required_u64(
                value.get("checkedProbes"),
                &format!("fact cell {cell_id}.checkedProbes"),
            )?,
            failed_probes: required_u64(
                value.get("failedProbes"),
                &format!("fact cell {cell_id}.failedProbes"),
            )?,
            unprocessed_probes: required_u64(
                value.get("unprocessedProbes"),
                &format!("fact cell {cell_id}.unprocessedProbes"),
            )?,
        };
        validate_area_retry_facts(&probe_facts, &cell_id)?;
        if facts
            .insert(
                cell_id.clone(),
                AreaRetryIndexedFacts {
                    component_id,
                    row,
                    column,
                    facts: probe_facts,
                },
            )
            .is_some()
        {
            return Err(format!(
                "AREA_RETRY_SCHEMA_INVALID: duplicate fact cell {cell_id}"
            ));
        }
    }
    Ok(facts)
}

fn parse_area_retry_candidate(
    value: &Value,
    index: usize,
    facts: &HashMap<String, AreaRetryIndexedFacts>,
    schema_version: u64,
) -> Result<AreaRetryCandidate, String> {
    let cell_id = required_string(
        value.get("cellId"),
        &format!("classification cell {index}.cellId"),
    )?;
    let row = required_u64(
        value.get("row"),
        &format!("classification cell {cell_id}.row"),
    )?;
    let column = required_u64(
        value.get("column"),
        &format!("classification cell {cell_id}.column"),
    )?;
    let component_id = if schema_version == 2 {
        Some(required_string(value.get("componentId"), &format!("classification cell {cell_id}.componentId"))?)
    } else { None };
    let category = required_string(
        value.get("category"),
        &format!("classification cell {cell_id}.category"),
    )?;
    if !AREA_RETRY_CATEGORIES.contains(&category.as_str()) {
        return Err(format!(
            "AREA_RETRY_SCHEMA_UNSUPPORTED: retryable category {category}"
        ));
    }
    if value.get("isGap").and_then(Value::as_bool) != Some(true) {
        return Err(format!(
            "AREA_RETRY_SCHEMA_INVALID: retry cell {cell_id} is not marked as a gap"
        ));
    }
    let confidence_level = required_string(
        value.get("confidenceLevel"),
        &format!("classification cell {cell_id}.confidenceLevel"),
    )?;
    if !["high", "medium", "low"].contains(&confidence_level.as_str()) {
        return Err(format!(
            "AREA_RETRY_SCHEMA_INVALID: retry cell {cell_id} has invalid confidence level"
        ));
    }
    let confidence_score = required_f64(
        value.get("confidenceScore"),
        &format!("classification cell {cell_id}.confidenceScore"),
    )?;
    if !(0.0..=1.0).contains(&confidence_score) {
        return Err(format!(
            "AREA_RETRY_SCHEMA_INVALID: retry cell {cell_id} has invalid confidence score"
        ));
    }
    let reason_codes = value
        .get("reasonCodes")
        .and_then(Value::as_array)
        .ok_or_else(|| {
            format!("AREA_RETRY_SCHEMA_INVALID: retry cell {cell_id} has no reasonCodes")
        })?
        .iter()
        .enumerate()
        .map(|(reason_index, reason)| {
            required_string(
                Some(reason),
                &format!("classification cell {cell_id}.reasonCodes[{reason_index}]"),
            )
        })
        .collect::<Result<Vec<_>, _>>()?;
    let bounds_value = value
        .get("bounds")
        .ok_or_else(|| format!("AREA_RETRY_SCHEMA_INVALID: retry cell {cell_id} has no bounds"))?;
    let bounds = AreaRetryBounds {
        south: required_f64(
            bounds_value.get("south"),
            &format!("classification cell {cell_id}.bounds.south"),
        )?,
        west: required_f64(
            bounds_value.get("west"),
            &format!("classification cell {cell_id}.bounds.west"),
        )?,
        north: required_f64(
            bounds_value.get("north"),
            &format!("classification cell {cell_id}.bounds.north"),
        )?,
        east: required_f64(
            bounds_value.get("east"),
            &format!("classification cell {cell_id}.bounds.east"),
        )?,
    };
    validate_area_retry_bounds(&bounds, &cell_id)?;
    let center_value = value
        .get("center")
        .ok_or_else(|| format!("AREA_RETRY_SCHEMA_INVALID: retry cell {cell_id} has no center"))?;
    let center = AreaRetryCenter {
        lat: required_f64(
            center_value.get("lat"),
            &format!("classification cell {cell_id}.center.lat"),
        )?,
        lng: required_f64(
            center_value.get("lng"),
            &format!("classification cell {cell_id}.center.lng"),
        )?,
    };
    if center.lat < bounds.south
        || center.lat > bounds.north
        || center.lng < bounds.west
        || center.lng > bounds.east
    {
        return Err(format!(
            "AREA_RETRY_SCHEMA_INVALID: retry cell {cell_id} center is outside its bounds"
        ));
    }

    let probe_facts = match facts.get(&cell_id) {
        Some(indexed) => {
            if indexed.row != row || indexed.column != column || indexed.component_id != component_id {
                return Err(format!(
                    "AREA_RETRY_SCHEMA_INVALID: retry cell {cell_id} does not match its fact coordinates"
                ));
            }
            indexed.facts.clone()
        }
        None if category == "no-probes-planned" => AreaRetryProbeFacts::default(),
        None => {
            return Err(format!(
                "AREA_RETRY_SCHEMA_INVALID: retry cell {cell_id} has no probe facts"
            ))
        }
    };
    if category == "no-probes-planned" && probe_facts.planned_probes != 0 {
        return Err(format!(
            "AREA_RETRY_SCHEMA_INVALID: no-probes cell {cell_id} has planned probes"
        ));
    }

    Ok(AreaRetryCandidate {
        component_id,
        cell_id,
        row,
        column,
        bounds,
        center,
        category,
        confidence_level,
        confidence_score,
        reason_codes,
        retry_recommended: true,
        probe_facts,
    })
}

fn validate_area_retry_facts(facts: &AreaRetryProbeFacts, cell_id: &str) -> Result<(), String> {
    if facts.checked_probes > facts.planned_probes
        || facts.failed_probes > facts.checked_probes
        || facts.checked_probes.checked_add(facts.unprocessed_probes) != Some(facts.planned_probes)
    {
        return Err(format!(
            "AREA_RETRY_SCHEMA_INVALID: fact counters are inconsistent for {cell_id}"
        ));
    }
    Ok(())
}

fn validate_area_retry_bounds(bounds: &AreaRetryBounds, cell_id: &str) -> Result<(), String> {
    if bounds.south < -90.0
        || bounds.north > 90.0
        || bounds.west < -180.0
        || bounds.east > 180.0
        || bounds.south >= bounds.north
        || bounds.west >= bounds.east
    {
        return Err(format!(
            "AREA_RETRY_SCHEMA_INVALID: retry cell {cell_id} has invalid bounds"
        ));
    }
    Ok(())
}

fn checked_add_retry_metric(total: &mut u64, value: u64, label: &str) -> Result<(), String> {
    *total = total
        .checked_add(value)
        .ok_or_else(|| format!("AREA_RETRY_SCHEMA_INVALID: {label} total overflow"))?;
    Ok(())
}

fn required_string(value: Option<&Value>, label: &str) -> Result<String, String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .ok_or_else(|| format!("AREA_RETRY_SCHEMA_INVALID: {label} must be a string"))
}

fn required_u64(value: Option<&Value>, label: &str) -> Result<u64, String> {
    value
        .and_then(Value::as_u64)
        .ok_or_else(|| format!("AREA_RETRY_SCHEMA_INVALID: {label} must be a non-negative integer"))
}

fn required_f64(value: Option<&Value>, label: &str) -> Result<f64, String> {
    value
        .and_then(Value::as_f64)
        .filter(|value| value.is_finite())
        .ok_or_else(|| format!("AREA_RETRY_SCHEMA_INVALID: {label} must be finite"))
}

fn safe_area_retry_source_context(source_json: &Value) -> Result<Value, String> {
    let input = source_json.get("input").unwrap_or(&Value::Null);
    let coverage = source_json.get("coverage").unwrap_or(&Value::Null);
    let filters = source_json
        .get("filters")
        .or_else(|| input.get("filters"))
        .unwrap_or(&Value::Null);
    let options = input.get("options").unwrap_or(&Value::Null);
    let region_geometry = if let Some(value) = input.get("regionGeometry").filter(|value| !value.is_null()) {
        let geometry: geojson::Geometry = serde_json::from_value(value.clone())
            .map_err(|error| format!("AREA_RETRY_SCHEMA_INVALID: regionGeometry: {error}"))?;
        crate::service::validate_region_geometry(&geometry)?;
        serde_json::to_value(geometry).map_err(|error| error.to_string())?
    } else { Value::Null };
    let bounds_coordinates = input
        .get("boundsCoordinates")
        .and_then(Value::as_array)
        .map(|points| {
            Value::Array(
                points
                    .iter()
                    .filter_map(|point| {
                        let lat = point.get("lat").and_then(Value::as_f64)?;
                        let lng = point.get("lng").and_then(Value::as_f64)?;
                        if !lat.is_finite()
                            || !lng.is_finite()
                            || !(-90.0..=90.0).contains(&lat)
                            || !(-180.0..=180.0).contains(&lng)
                        {
                            return None;
                        }
                        Some(serde_json::json!({ "lat": lat, "lng": lng }))
                    })
                    .collect(),
            )
        })
        .unwrap_or(Value::Null);
    Ok(serde_json::json!({
        "strategy": safe_json_string(coverage.get("strategy").or_else(|| input.get("strategy"))),
        "probeSpacingMeters": safe_json_number(coverage.get("probeSpacingMeters")),
        "boundsCoordinates": bounds_coordinates,
        "regionGeometry": region_geometry,
        "plannerVersion": input.get("plannerVersion").cloned().unwrap_or(Value::Null),
        "geometryFingerprint": input.get("geometryFingerprint").cloned().unwrap_or(Value::Null),
        "crawlingDistanceMeters": safe_json_number(input.get("crawlingDistanceMeters")),
        "options": {
            "outdoorOnly": safe_json_bool(options.get("outdoorOnly")),
            "searchType": safe_json_string(options.get("searchType")),
            "searchMode": safe_json_string(options.get("searchMode"))
        },
        "filters": {
            "date": {
                "from": safe_json_string(filters.get("date").and_then(|date| date.get("from"))),
                "to": safe_json_string(filters.get("date").and_then(|date| date.get("to")))
            },
            "copyright": safe_json_string(filters.get("copyright")),
            "sampleSize": safe_json_number(filters.get("sampleSize"))
        }
    }))
}

fn safe_json_string(value: Option<&Value>) -> Value {
    value
        .and_then(Value::as_str)
        .map(|value| Value::String(value.to_string()))
        .unwrap_or(Value::Null)
}

fn safe_json_number(value: Option<&Value>) -> Value {
    value
        .filter(|value| value.is_number())
        .cloned()
        .unwrap_or(Value::Null)
}

fn safe_json_bool(value: Option<&Value>) -> Value {
    value
        .and_then(Value::as_bool)
        .map(Value::Bool)
        .unwrap_or(Value::Null)
}

pub(crate) fn area_retry_geojson(document: &AreaRetryExportDocument) -> Result<Value, String> {
    let features = document
        .candidates
        .iter()
        .map(|candidate| {
            Ok(serde_json::json!({
                "type": "Feature",
                "id": candidate.cell_id,
                "bbox": [candidate.bounds.west, candidate.bounds.south, candidate.bounds.east, candidate.bounds.north],
                "geometry": {
                    "type": "Polygon",
                    "coordinates": [[
                        [candidate.bounds.west, candidate.bounds.south],
                        [candidate.bounds.east, candidate.bounds.south],
                        [candidate.bounds.east, candidate.bounds.north],
                        [candidate.bounds.west, candidate.bounds.north],
                        [candidate.bounds.west, candidate.bounds.south]
                    ]]
                },
                "properties": {
                    "componentId": candidate.component_id,
                    "cellId": candidate.cell_id,
                    "row": candidate.row,
                    "column": candidate.column,
                    "category": candidate.category,
                    "confidenceLevel": candidate.confidence_level,
                    "confidenceScore": candidate.confidence_score,
                    "reasonCodes": candidate.reason_codes,
                    "retryRecommended": candidate.retry_recommended,
                    "centerLat": candidate.center.lat,
                    "centerLng": candidate.center.lng,
                    "probeFacts": candidate.probe_facts
                }
            }))
        })
        .collect::<Result<Vec<_>, String>>()?;
    Ok(serde_json::json!({
        "type": "FeatureCollection",
        "properties": {
            "schemaVersion": document.schema_version,
            "exportVersion": document.export_version,
            "generatedAtMillis": document.generated_at_millis,
            "source": document.source,
            "criteria": document.criteria,
            "sourceContext": document.source_context,
            "summary": document.summary
        },
        "features": features
    }))
}

pub(crate) fn area_retry_csv(candidates: &[AreaRetryCandidate]) -> Result<Vec<u8>, String> {
    let mut writer = csv::Writer::from_writer(Vec::new());
    let includes_components = candidates.iter().any(|candidate| candidate.component_id.is_some());
    let mut header = vec![
            "cellId",
            "row",
            "column",
            "category",
            "confidenceLevel",
            "confidenceScore",
            "retryRecommended",
            "south",
            "west",
            "north",
            "east",
            "centerLat",
            "centerLng",
            "plannedProbes",
            "checkedProbes",
            "failedProbes",
            "unprocessedProbes",
            "reasonCodes",
        ];
    if includes_components { header.insert(1, "componentId"); }
    writer
        .write_record(header)
        .map_err(|error| format!("AREA_RETRY_EXPORT_FAILED: {error}"))?;
    for candidate in candidates {
        let mut record = vec![
                candidate.cell_id.clone(),
                candidate.row.to_string(),
                candidate.column.to_string(),
                candidate.category.clone(),
                candidate.confidence_level.clone(),
                format!("{:.6}", candidate.confidence_score),
                candidate.retry_recommended.to_string(),
                format!("{:.8}", candidate.bounds.south),
                format!("{:.8}", candidate.bounds.west),
                format!("{:.8}", candidate.bounds.north),
                format!("{:.8}", candidate.bounds.east),
                format!("{:.8}", candidate.center.lat),
                format!("{:.8}", candidate.center.lng),
                candidate.probe_facts.planned_probes.to_string(),
                candidate.probe_facts.checked_probes.to_string(),
                candidate.probe_facts.failed_probes.to_string(),
                candidate.probe_facts.unprocessed_probes.to_string(),
                candidate.reason_codes.join("|"),
            ];
        if includes_components { record.insert(1, candidate.component_id.clone().unwrap_or_default()); }
        writer
            .write_record(record)
            .map_err(|error| format!("AREA_RETRY_EXPORT_FAILED: {error}"))?;
    }
    writer
        .into_inner()
        .map_err(|error| format!("AREA_RETRY_EXPORT_FAILED: {}", error.into_error()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn area_retry_export_preserves_component_geometry_and_identifiers() {
        let geometry = serde_json::json!({"type":"MultiPolygon", "coordinates":[
            [[[10,20],[11,20],[11,21],[10,20]]], [[[120,30],[121,30],[121,31],[120,30]]]
        ]});
        let cells = [("p0", 10.0, 20.0), ("p1", 120.0, 30.0)].iter().map(|(component, west, south)| serde_json::json!({
            "componentId":component, "cellId":format!("{component}-r0-c0"), "row":0, "column":0,
            "bounds":{"south":south,"west":west,"north":south + 1.0,"east":west + 1.0},
            "center":{"lat":south + 0.5,"lng":west + 0.5},
            "category":"no-probes-planned", "isGap":true, "retryRecommended":true,
            "confidenceLevel":"high", "confidenceScore":1.0, "reasonCodes":["planned-probes-zero"]
        })).collect::<Vec<_>>();
        let source = serde_json::json!({
            "input":{"regionGeometry":geometry, "plannerVersion":"polygon-components-v2"},
            "coverageQa":{"schemaVersion":2, "cells":[], "cellGrids":[{"componentId":"p0"},{"componentId":"p1"}],
                "gapClassification":{"schemaVersion":2, "classifierVersion":"polygon-components-v2",
                    "confidenceModel":"deterministic-evidence-v1", "summary":{"retryRecommendedCells":2}, "cells":cells}}
        });
        let document = build_area_retry_export_document(&source, "source.json", 1000).unwrap();
        assert_eq!(document.schema_version, 2);
        assert_eq!(document.candidates.len(), 2);
        assert_eq!(document.candidates[1].component_id.as_deref(), Some("p1"));
        assert_eq!(serde_json::from_value::<geojson::Geometry>(document.source_context["regionGeometry"].clone()).unwrap(),
                   serde_json::from_value::<geojson::Geometry>(source["input"]["regionGeometry"].clone()).unwrap());
        let geojson = area_retry_geojson(&document).unwrap();
        assert_eq!(geojson["features"][1]["properties"]["componentId"], "p1");
        let csv = String::from_utf8(area_retry_csv(&document.candidates).unwrap()).unwrap();
        assert!(csv.contains("componentId"));
        assert!(csv.contains("p1-r0-c0,p1"));
        let mut invalid = source;
        invalid["coverageQa"]["cellGrids"] = serde_json::json!([{"componentId":"p0"}]);
        assert!(build_area_retry_export_document(&invalid, "source.json", 1000).unwrap_err().contains("unknown component"));
    }

    #[test]
    fn area_retry_export_rejects_inconsistent_or_unsupported_worksets() {
        let base = serde_json::json!({
            "coverageQa": {
                "schemaVersion": 1,
                "cells": [],
                "gapClassification": {
                    "schemaVersion": 1,
                    "classifierVersion": "p6.3-gap-classifier-v1",
                    "confidenceModel": "deterministic-evidence-v1",
                    "summary": { "retryRecommendedCells": 1 },
                    "cells": [{
                        "cellId": "r0-c0",
                        "row": 0,
                        "column": 0,
                        "bounds": { "south": 0.0, "west": 0.0, "north": 1.0, "east": 1.0 },
                        "center": { "lat": 0.5, "lng": 0.5 },
                        "category": "no-probes-planned",
                        "isGap": true,
                        "retryRecommended": true,
                        "confidenceLevel": "high",
                        "confidenceScore": 1.0,
                        "reasonCodes": ["planned-probes-zero"]
                    }]
                }
            }
        });
        let valid = build_area_retry_export_document(&base, "source.json", 1000).unwrap();
        assert_eq!(valid.candidates.len(), 1);
        assert_eq!(valid.candidates[0].probe_facts.planned_probes, 0);

        let mut mismatch = base.clone();
        mismatch["coverageQa"]["gapClassification"]["summary"]["retryRecommendedCells"] =
            serde_json::json!(2);
        assert!(
            build_area_retry_export_document(&mismatch, "source.json", 1000)
                .unwrap_err()
                .starts_with("AREA_RETRY_COUNT_MISMATCH")
        );

        let mut unsupported = base.clone();
        unsupported["coverageQa"]["gapClassification"]["cells"][0]["category"] =
            serde_json::json!("future-retry-category");
        assert!(
            build_area_retry_export_document(&unsupported, "source.json", 1000)
                .unwrap_err()
                .starts_with("AREA_RETRY_SCHEMA_UNSUPPORTED")
        );

        let mut duplicate = base.clone();
        duplicate["coverageQa"]["gapClassification"]["summary"]["retryRecommendedCells"] =
            serde_json::json!(2);
        let repeated = duplicate["coverageQa"]["gapClassification"]["cells"][0].clone();
        duplicate["coverageQa"]["gapClassification"]["cells"]
            .as_array_mut()
            .unwrap()
            .push(repeated);
        assert!(
            build_area_retry_export_document(&duplicate, "source.json", 1000)
                .unwrap_err()
                .contains("duplicate retry cell")
        );
    }
}
