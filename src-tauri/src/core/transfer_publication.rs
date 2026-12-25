//! Publish processed transfer files beneath the task's output directory.

use super::download::{validate_saved_image_header, write_atomic_output};
use super::transfer_fetch::{FetchStrategy, PreparedFetch};
use super::transfer_manifest::{ManifestOutput, ManifestRecord, TransferManifestRow};
use super::transfer_plan::TransferPlan;
use super::transfer_postprocess::ProcessedTransfer;
use crate::observability::io as fs;
use anyhow::{ensure, Context, Result};
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::io::{ErrorKind, Write};
use std::path::{Component, Path, PathBuf};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishedArtifact {
    pub name: Option<String>,
    pub relative_path: String,
    pub content_type: Option<String>,
    pub byte_count: usize,
    pub sha256: Option<String>,
}

#[derive(Debug)]
pub struct PublishedTransfer {
    pub artifacts: Vec<PublishedArtifact>,
    pub manifest: TransferManifestRow,
    pub controller_postprocessors: Vec<String>,
    pub variables: Map<String, Value>,
    pub failure_http_status: Option<u16>,
    pub no_credential_manifest: Option<TransferManifestRow>,
    pub output_name: Option<String>,
    pub stage_variables: Option<Map<String, Value>>,
}

fn output_parent(root: &Path, path: &Path) -> Result<PathBuf> {
    let parent = path.parent().context("missing transfer output parent")?;
    let mut current = root.to_owned();
    for component in parent.components() {
        let Component::Normal(component) = component else {
            anyhow::bail!("transfer output path must be relative");
        };
        let next = current.join(component);
        match fs::create_dir(&next) {
            Ok(()) => {}
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
        current = next.canonicalize()?;
        ensure!(
            current.is_dir() && current.starts_with(root),
            "transfer output parent is outside the output directory"
        );
    }
    Ok(current)
}

fn artifact_path(primary: &str, part_name: Option<&str>) -> Result<String> {
    let Some(part_name) = part_name else {
        return Ok(primary.to_owned());
    };
    ensure!(
        !part_name.is_empty()
            && !matches!(part_name, "." | "..")
            && !part_name.contains(['/', '\\', ':'])
            && !part_name.chars().any(char::is_control),
        "invalid transfer part name"
    );
    let path = Path::new(primary);
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .context("missing transfer output stem")?;
    let filename = format!("{stem}.{part_name}");
    Ok(path
        .with_file_name(filename)
        .to_string_lossy()
        .replace('\\', "/"))
}

impl TransferPlan {
    pub(super) fn existing_output(
        &self,
        record: &ManifestRecord<'_>,
        context: &Value,
        output_dir: &Path,
        prepared: &PreparedFetch,
    ) -> Result<Option<PublishedTransfer>> {
        let policy = &self.document()["existing"];
        let mut variants = Vec::new();
        let target = if policy == "candidates" {
            let FetchStrategy::Single(single) = &prepared.strategy else {
                return Ok(None);
            };
            variants.extend(
                single
                    .candidates
                    .iter()
                    .map(|candidate| candidate.id.as_deref()),
            );
            single.target_size
        } else if policy.get("rendered").is_some()
            && matches!(
                prepared.strategy,
                FetchStrategy::Single(_) | FetchStrategy::Tiles(_) | FetchStrategy::Plugin
            )
        {
            variants.push(None);
            None
        } else {
            return Ok(None);
        };
        let Ok(root) = output_dir.canonicalize() else {
            return Ok(None);
        };
        let format = self.document()["postprocess"].as_array().and_then(|steps| {
            steps
                .iter()
                .rev()
                .find(|step| step["op"] == "encode")
                .and_then(|step| step["format"].as_str())
        });
        let mime = match format {
            Some("png") => "image/png",
            None if matches!(prepared.strategy, FetchStrategy::Tiles(_)) => "image/png",
            None if matches!(prepared.strategy, FetchStrategy::Plugin) => {
                self.plugin_content_type().unwrap_or("image/jpeg")
            }
            _ => "image/jpeg",
        };
        for variant in variants {
            let mut variables = prepared.variables.clone();
            if let Some(variant) = variant {
                variables.insert("variant".into(), Value::String(variant.to_owned()));
            }
            let name = self.output_name(context, &variables, record.identity, Some(mime))?;
            let Ok(path) = root.join(&name).canonicalize() else {
                continue;
            };
            if !path.starts_with(&root) || !path.is_file() {
                continue;
            }
            let Ok((width, height, bytes)) = validate_saved_image_header(&path, None, None) else {
                continue;
            };
            if target.is_some_and(|(expected_width, expected_height)| {
                width < expected_width || height < expected_height
            }) || !self.matches_existing_size(context, &variables, width, height)?
            {
                continue;
            }
            let manifest = self.manifest_success(
                record,
                context,
                &variables,
                ManifestOutput {
                    filename: &name,
                    dimensions: Some((width, height)),
                    exists: true,
                    depth_pending: false,
                },
            )?;
            return Ok(Some(PublishedTransfer {
                artifacts: vec![PublishedArtifact {
                    name: None,
                    relative_path: name.clone(),
                    content_type: Some(mime.into()),
                    byte_count: usize::try_from(bytes)?,
                    sha256: None,
                }],
                manifest,
                controller_postprocessors: Vec::new(),
                variables,
                failure_http_status: None,
                no_credential_manifest: None,
                output_name: Some(name),
                stage_variables: None,
            }));
        }
        Ok(None)
    }

    pub fn publish(
        &self,
        record: &ManifestRecord<'_>,
        context: &Value,
        output_dir: &Path,
        processed: ProcessedTransfer,
    ) -> Result<PublishedTransfer> {
        let primary = processed
            .files
            .iter()
            .position(|file| file.dimensions.is_some())
            .unwrap_or(0);
        let candidate = processed.files.get(primary);
        let name = self.output_name(
            context,
            &processed.variables,
            record.identity,
            candidate.and_then(|file| file.part.content_type.as_deref()),
        )?;
        let names = processed
            .files
            .iter()
            .map(|file| artifact_path(&name, file.part.name.as_deref()))
            .collect::<Result<Vec<_>>>()?;
        let mut seen = HashSet::new();
        for name in &names {
            ensure!(
                seen.insert(name.to_lowercase()),
                "transfer artifacts resolve to the same output name"
            );
            ensure!(
                Path::new(name)
                    .components()
                    .all(|component| matches!(component, Component::Normal(_))),
                "transfer artifact path must be relative"
            );
        }
        let manifest = self.manifest_success(
            record,
            context,
            &processed.variables,
            ManifestOutput {
                filename: names.get(primary).map(String::as_str).unwrap_or(""),
                dimensions: candidate.and_then(|file| file.dimensions),
                exists: false,
                depth_pending: !processed.controller_postprocessors.is_empty(),
            },
        )?;
        fs::create_dir_all(output_dir)?;
        let root = output_dir.canonicalize()?;
        let destinations = names
            .iter()
            .map(|name| {
                let relative = Path::new(name);
                let parent = output_parent(&root, relative)?;
                let filename = relative
                    .file_name()
                    .context("missing transfer artifact name")?;
                Ok(parent.join(filename))
            })
            .collect::<Result<Vec<_>>>()?;
        let mut artifacts = Vec::with_capacity(names.len());
        for ((relative_path, destination), file) in
            names.into_iter().zip(destinations).zip(processed.files)
        {
            write_atomic_output(&destination, |output| {
                output.write_all(&file.part.bytes)?;
                Ok(())
            })?;
            artifacts.push(PublishedArtifact {
                name: file.part.name,
                relative_path,
                content_type: file.part.content_type,
                byte_count: file.part.bytes.len(),
                sha256: file.sha256,
            });
        }
        Ok(PublishedTransfer {
            artifacts,
            manifest,
            controller_postprocessors: processed.controller_postprocessors,
            variables: processed.variables,
            failure_http_status: None,
            no_credential_manifest: None,
            output_name: Some(name),
            stage_variables: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::super::transfer_assets::{AcquiredPart, AcquiredPayload, AcquiredTransfer};
    use super::super::transfer_output::OutputIdentity;
    use super::*;
    use serde_json::{json, Map};

    #[test]
    fn publishes_named_parts_beside_the_output_and_returns_a_manifest() {
        let output = super::super::test_support::temp_dir("transfer-publication");
        let plan = TransferPlan::parse(br#"{
          "planVersion":1,"asset":{"kind":"depth"},"stages":[],
          "fetch":{"strategy":"multi","parts":[{"name":"depth.raw","url":"https://assets.example.test/depth"}]},
          "output":{"template":"'tiles/{source_id}.jpg'"},
          "postprocess":[{"op":"checksum"},{"op":"invoke","where":"controller","postprocessor":"test.depth:decode"}]
        }"#).unwrap();
        let context = json!({});
        let identity = OutputIdentity {
            source: "test.depth",
            legacy_provider: None,
            record_id: "capture",
        };
        let record = ManifestRecord {
            identity,
            key: "test.depth/capture",
        };
        let acquired = AcquiredTransfer {
            variables: Map::new(),
            payload: AcquiredPayload::Multi(vec![AcquiredPart {
                name: Some("depth.raw".into()),
                content_type: Some("application/octet-stream".into()),
                bytes: b"sidecar".to_vec(),
            }]),
        };
        let processed = plan.postprocess(acquired, &context).unwrap();
        let result = plan.publish(&record, &context, &output, processed).unwrap();
        assert_eq!(result.artifacts[0].relative_path, "tiles/capture.depth.raw");
        assert_eq!(
            result.manifest.legacy.filename,
            result.artifacts[0].relative_path
        );
        assert_eq!(result.manifest.legacy.depth_map_status, "pending");
        assert_eq!(result.controller_postprocessors, ["test.depth:decode"]);
        assert_eq!(
            fs::read(output.join(&result.artifacts[0].relative_path)).unwrap(),
            b"sidecar"
        );
    }
}
