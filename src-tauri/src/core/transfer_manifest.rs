//! Render transfer outcomes as rows in the download manifest.

use super::transfer_expression::text;
use super::transfer_output::OutputIdentity;
use super::transfer_plan::TransferPlan;
use super::transfer_stage::{bindings, escaped, http_bindings, StageFailure};
use super::ManifestRow;
use anyhow::{Context, Result};
use serde::ser::{Serialize, SerializeStruct, Serializer};
use serde_json::{json, Map, Value};

pub struct ManifestRecord<'a> {
    pub identity: OutputIdentity<'a>,
    pub key: &'a str,
}

pub struct ManifestOutput<'a> {
    pub filename: &'a str,
    pub dimensions: Option<(u32, u32)>,
    pub exists: bool,
    pub depth_pending: bool,
}

#[derive(Debug)]
pub struct TransferManifestRow {
    pub legacy: ManifestRow,
    pub source: String,
    pub record_key: String,
    pub asset_kind: String,
    pub kernel_category: String,
}

impl Serialize for TransferManifestRow {
    fn serialize<S: Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        let legacy = &self.legacy;
        let mut row = serializer.serialize_struct("TransferManifestRow", 31)?;
        macro_rules! fields {
            ($($key:ident),+ $(,)?) => { $(row.serialize_field(stringify!($key), &legacy.$key)?;)+ };
        }
        fields!(
            provider,
            source_id,
            captured_at,
            image_type,
            sequence_id,
            metadata_path
        );
        row.serialize_field("schemaVersion", &legacy.schema_version)?;
        fields!(
            panoid,
            status,
            stage,
            failure_stage,
            failure_category,
            lat,
            lon,
            year,
            month,
            heading,
            width,
            height,
            zoom,
            filename
        );
        row.serialize_field("depthMapStatus", &legacy.depth_map_status)?;
        row.serialize_field("depthMapPath", &legacy.depth_map_path)?;
        row.serialize_field("depthMapWidth", &legacy.depth_map_width)?;
        row.serialize_field("depthMapHeight", &legacy.depth_map_height)?;
        row.serialize_field("depthMapError", &legacy.depth_map_error)?;
        fields!(error);
        row.serialize_field("source", &self.source)?;
        row.serialize_field("record_key", &self.record_key)?;
        row.serialize_field("asset_kind", &self.asset_kind)?;
        row.serialize_field("kernel_category", &self.kernel_category)?;
        row.end()
    }
}

impl TransferPlan {
    fn manifest_row(
        &self,
        record: &ManifestRecord<'_>,
        mut legacy: ManifestRow,
        context: &Value,
        section: &str,
        category: &str,
    ) -> Result<TransferManifestRow> {
        legacy.provider = record.identity.provider().to_owned();
        if let Some(overrides) = self.document()["manifest"][section].as_object() {
            let mut fields = serde_json::to_value(&legacy)?;
            for key in overrides.keys() {
                let value =
                    self.evaluate(&format!("/manifest/{section}/{}", escaped(key)), context)?;
                let field = fields
                    .get_mut(key)
                    .with_context(|| format!("unknown transfer manifest column {key}"))?;
                *field = if key == "schemaVersion" {
                    value
                } else {
                    Value::String(text(&value))
                };
            }
            legacy = serde_json::from_value(fields)?;
        }
        Ok(TransferManifestRow {
            legacy,
            source: record.identity.source.to_owned(),
            record_key: record.key.to_owned(),
            asset_kind: self.document()["asset"]["kind"]
                .as_str()
                .unwrap()
                .to_owned(),
            kernel_category: category.to_owned(),
        })
    }

    pub fn manifest_success(
        &self,
        record: &ManifestRecord<'_>,
        context: &Value,
        variables: &Map<String, Value>,
        output: ManifestOutput<'_>,
    ) -> Result<TransferManifestRow> {
        let status = if output.exists { "exists" } else { "success" };
        let mut legacy = ManifestRow::status_only(record.identity.record_id, status, 0, "");
        let number = |name: &str| variables.get(name).and_then(Value::as_f64).unwrap_or(0.0);
        let integer = |name: &str| number(name) as i64;
        legacy.lat = format!("{:.8}", number("lat"));
        legacy.lon = format!("{:.8}", number("lon"));
        legacy.year = integer("year").to_string();
        legacy.month = format!("{:02}", integer("month"));
        legacy.heading = integer("heading").to_string();
        legacy.zoom = integer("zoom").to_string();
        legacy.image_type = "panorama".into();
        legacy.filename = output.filename.to_owned();
        if let Some((width, height)) = output.dimensions {
            legacy.width = width.to_string();
            legacy.height = height.to_string();
        }
        legacy.depth_map_status = if output.depth_pending {
            "pending"
        } else {
            "disabled"
        }
        .into();
        let mut bound = bindings(context, variables, None);
        if let Some((width, height)) = output.dimensions {
            bound["file"] = json!({"width": width, "height": height});
        }
        self.manifest_row(record, legacy, &bound, "success", "")
    }

    pub fn manifest_failure(
        &self,
        record: &ManifestRecord<'_>,
        context: &Value,
        failure: &StageFailure,
    ) -> Result<TransferManifestRow> {
        let message = failure.message.as_deref().unwrap_or("");
        let legacy = ManifestRow::status_only(record.identity.record_id, &failure.code, 0, message);
        let mut bound = bindings(context, &failure.variables, None);
        bound["http"] = http_bindings(failure.http_status);
        bound["error"] = json!(message);
        self.manifest_row(record, legacy, &bound, "failure", &failure.category)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::transfer_execution::{StageExecutor, StageResponse};

    #[tokio::test]
    async fn failure_rows_retain_stage_state_and_append_the_new_columns() {
        let plan = TransferPlan::parse(br#"{
          "planVersion":1,"asset":{"kind":"image"},"stages":[{
            "id":"meta","request":{"method":"GET","url":"https://assets.example.test/meta"},
            "response":{"format":"json"},"derive":{"zoom":"5"}}],
          "fetch":{"strategy":"single","url":"https://assets.example.test/photo",
            "retries":{"attempts":1,"backoffMs":0,"failures":[
              {"when":"status 404","fail":"failed","message":"tile missing"}]}},
          "manifest":{"success":{"image_type":"'perspective'"},"failure":{"zoom":"coalesce(var.zoom, settings.zoom)"}}
        }"#).unwrap();
        let record = ManifestRecord {
            identity: OutputIdentity {
                source: "test.photos",
                legacy_provider: Some("old"),
                record_id: "image-id",
            },
            key: "test.photos/image-id",
        };
        let context = json!({"settings":{"zoom":9}});
        let (_sender, cancel) = tokio::sync::watch::channel(false);
        let failure = StageExecutor::new(Default::default())
            .acquire(
                &plan,
                &context,
                &["assets.example.test".into()],
                cancel,
                |request| {
                    let (status, bytes) = if request.url.path() == "/meta" {
                        (200, b"{}".to_vec())
                    } else {
                        (404, vec![])
                    };
                    std::future::ready(Ok(StageResponse {
                        status,
                        bytes,
                        content_type: None,
                        retry_after: None,
                    }))
                },
            )
            .await
            .unwrap()
            .unwrap_err();
        let failure = plan.manifest_failure(&record, &context, &failure).unwrap();
        assert_eq!(failure.legacy.zoom, "5");
        assert_eq!(failure.legacy.failure_category, "tile_error");
        assert!(failure.legacy.image_type.is_empty());
        assert!(failure.legacy.filename.is_empty());
        assert_eq!(failure.kernel_category, "not_found");

        let success = plan
            .manifest_success(
                &record,
                &context,
                &Map::new(),
                ManifestOutput {
                    filename: "photo.jpg",
                    dimensions: Some((10, 20)),
                    exists: true,
                    depth_pending: false,
                },
            )
            .unwrap();
        assert_eq!(success.legacy.image_type, "perspective");
        assert_eq!(success.legacy.depth_map_status, "disabled");
        assert_eq!(success.legacy.status, "exists");
        let mut writer = csv::Writer::from_writer(Vec::new());
        writer.serialize(&success).unwrap();
        writer.serialize(&failure).unwrap();
        let output = writer.into_inner().unwrap();
        let mut reader = csv::Reader::from_reader(output.as_slice());
        let headers = reader.headers().unwrap().iter().collect::<Vec<_>>();
        let mut legacy = csv::Writer::from_writer(Vec::new());
        legacy.serialize(&success.legacy).unwrap();
        let legacy = legacy.into_inner().unwrap();
        let mut legacy = csv::Reader::from_reader(legacy.as_slice());
        let old = legacy.headers().unwrap().iter().collect::<Vec<_>>();
        assert_eq!(&headers[..old.len()], old);
        assert_eq!(
            &headers[old.len()..],
            ["source", "record_key", "asset_kind", "kernel_category"]
        );
        assert_eq!(reader.records().filter_map(Result::ok).count(), 2);
    }
}
