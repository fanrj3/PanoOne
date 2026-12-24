//! The local controller's process boundary for executing a resolved plan.

use anyhow::{ensure, Context, Result};
use panoon_lib::core::transfer_execution::StageExecutor;
use panoon_lib::core::transfer_http::{PublicationOptions, PublicationStep, TransferHttp};
use panoon_lib::core::transfer_manifest::ManifestRecord;
use panoon_lib::core::transfer_output::OutputIdentity;
use panoon_lib::core::transfer_plan::TransferPlan;
use panoon_lib::core::transfer_plugin::{PluginAssets, PluginError};
use panoon_lib::network::{resolve_proxy, NetworkConfig};
use panoon_lib::node_p4_pairing::NodeP4Client;
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::io::{BufRead, Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncSeekExt};
use tokio::sync::watch;

const MAX_INPUT_BYTES: u64 = 8 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TransferInput {
    plan: String,
    source: String,
    legacy_provider: Option<String>,
    record_key: String,
    record: Map<String, Value>,
    settings: Map<String, Value>,
    #[serde(default)]
    secrets: Map<String, Value>,
    allowed_hosts: Vec<String>,
    output_dir: PathBuf,
    #[serde(default)]
    network: NetworkConfig,
    request_timeout_secs: u64,
    max_response_bytes: usize,
    resume_variant: Option<String>,
    #[serde(default)]
    overwrite: bool,
    stage_variables: Option<Map<String, Value>>,
    plugin_assets: Option<PluginAssets>,
    plugin_error: Option<PluginError>,
}

fn read_input<T: DeserializeOwned>(reader: impl Read) -> Result<T> {
    let mut bytes = Vec::new();
    reader.take(MAX_INPUT_BYTES + 1).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() as u64 <= MAX_INPUT_BYTES,
        "transfer input exceeds its size limit"
    );
    Ok(serde_json::from_slice(&bytes).context("invalid worker transfer input")?)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct IndexedImageInput {
    source_dir: PathBuf,
    output_dir: PathBuf,
    provider: String,
    spec_hash: Option<String>,
    settings: Option<Map<String, Value>>,
    ids: Vec<String>,
}

pub fn import_indexed_images() -> Result<()> {
    let input: IndexedImageInput = read_input(std::io::stdin().lock())?;
    ensure!(input.source_dir.is_absolute() && input.output_dir.is_absolute(), "index paths must be absolute");
    ensure!(input.ids.len() <= 500, "index lookup exceeds its size limit");
    let spec = match (input.spec_hash, input.settings) {
        (Some(spec), None) => spec,
        (None, Some(settings)) => panoon_lib::core::project_image_spec(&input.provider, &settings)?,
        _ => anyhow::bail!("an index import needs a spec hash or project image settings"),
    };
    let images = panoon_lib::core::copy_indexed_images(
        &input.source_dir, &input.output_dir, &input.provider, &spec, &input.ids,
    )?;
    let mut stdout = std::io::stdout().lock();
    serde_json::to_writer(&mut stdout, &images)?;
    writeln!(stdout)?;
    Ok(())
}

async fn run(input: TransferInput, cancel: watch::Receiver<bool>) -> Result<Value> {
    ensure!(
        input.output_dir.is_absolute(),
        "transfer output directory must be absolute"
    );
    let plan = TransferPlan::parse(input.plan.as_bytes())?;
    let id = input
        .record
        .get("id")
        .and_then(Value::as_str)
        .context("missing record id")?;
    let record = ManifestRecord {
        identity: OutputIdentity {
            source: &input.source,
            legacy_provider: input.legacy_provider.as_deref(),
            record_id: id,
        },
        key: &input.record_key,
    };
    let context =
        json!({"record": &input.record, "settings": &input.settings, "secret": &input.secrets});
    let proxy = resolve_proxy(&input.network)?;
    let transport = TransferHttp::new(
        input.allowed_hosts,
        input.max_response_bytes,
        input.request_timeout_secs,
        1,
        proxy.as_deref(),
        None,
    )?;
    let executor = StageExecutor::new(Default::default());
    let output = transport
        .execute_and_publish(
            &executor,
            &plan,
            &record,
            &context,
            &input.output_dir,
            cancel,
            PublicationOptions {
                resume_variant: input.resume_variant.as_deref(),
                overwrite: input.overwrite,
                stage_variables: input.stage_variables,
                plugin_assets: input.plugin_assets,
                plugin_error: input.plugin_error,
            },
        )
        .await?;
    let output = match output {
        PublicationStep::Published(output) => output,
        PublicationStep::Acquire {
            stage_variables,
            variables,
            output_filename,
        } => {
            return Ok(json!({
                "outcome": "acquire",
                "stageVariables": stage_variables,
                "vars": variables,
                "outputFilename": output_filename,
            }))
        }
    };
    let outcome = match output.manifest.legacy.status.as_str() {
        "success" | "exists" => "success",
        _ if output.manifest.kernel_category == "expired" => "expired",
        _ => "failed",
    };
    Ok(json!({
        "outcome": outcome,
        "vars": output.variables,
        "manifestRow": output.manifest,
        "artifacts": output.artifacts,
        "controllerPostprocessors": output.controller_postprocessors,
        "failureHttpStatus": output.failure_http_status,
        "noCredentialManifest": output.no_credential_manifest,
        "outputFilename": output.output_name,
        "stageVariables": output.stage_variables,
    }))
}

pub async fn execute(stream: bool) -> Result<()> {
    let (sender, cancel) = watch::channel(false);
    let signal = tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            let _ = sender.send(true);
        }
    });
    let result = if stream {
        execute_stream(cancel).await
    } else {
        execute_once(cancel).await
    };
    signal.abort();
    result
}

async fn execute_once(cancel: watch::Receiver<bool>) -> Result<()> {
    let input = read_input(std::io::stdin().lock())?;
    let result = run(input, cancel).await?;
    let mut stdout = std::io::stdout().lock();
    write_reply(&mut stdout, &result)
}

async fn execute_stream(cancel: watch::Receiver<bool>) -> Result<()> {
    let mut stdin = std::io::stdin().lock();
    let mut stdout = std::io::stdout().lock();
    write_reply(&mut stdout, &json!({"ready": true}))?;
    let mut line = Vec::new();
    while !*cancel.borrow() {
        line.clear();
        let size = (&mut stdin).take(MAX_INPUT_BYTES + 2).read_until(b'\n', &mut line)?;
        if size == 0 {
            break;
        }
        ensure!(size as u64 <= MAX_INPUT_BYTES + 1, "transfer input exceeds its size limit");
        let input = serde_json::from_slice(&line).context("invalid worker transfer input")?;
        write_reply(&mut stdout, &run(input, cancel.clone()).await?)?;
    }
    Ok(())
}

fn write_reply(mut output: impl Write, result: &Value) -> Result<()> {
    serde_json::to_writer(&mut output, result)?;
    output.write_all(b"\n")?;
    output.flush()?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GroupLease {
    lease_id: String,
    templates: Map<String, Value>,
    settings: Map<String, Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GroupExecution {
    source: String,
    legacy_provider: Option<String>,
    allowed_hosts: Vec<String>,
    request_timeout_secs: Option<u64>,
    max_response_bytes: Option<usize>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GroupTask {
    task_id: String,
    key: String,
    asset_kind: String,
    record: Map<String, Value>,
    resume_variant: Option<String>,
}

#[derive(Deserialize)]
struct GroupInput {
    tasks: Vec<GroupTask>,
    execution: GroupExecution,
}

async fn upload_group_outputs(
    client: &NodeP4Client,
    node_id: &str,
    task_id: &str,
    lease_id: &str,
    root: &Path,
    result: &Value,
) -> Result<Vec<Value>> {
    let mut artifacts = Vec::new();
    for artifact in result["artifacts"]
        .as_array()
        .context("missing transfer artifacts")?
    {
        let name = artifact["relativePath"]
            .as_str()
            .context("missing artifact path")?;
        let mut file = tokio::fs::File::open(root.join(name)).await?;
        let sha256 = match artifact["sha256"].as_str() {
            Some(digest) => digest.to_owned(),
            None => {
                let mut hasher = Sha256::new();
                let mut bytes = vec![0; 64 * 1024];
                loop {
                    let size = file.read(&mut bytes).await?;
                    if size == 0 {
                        break;
                    }
                    hasher.update(&bytes[..size]);
                }
                file.rewind().await?;
                format!("{:x}", hasher.finalize())
            }
        };
        let expected = json!({ "name": name, "sha256": sha256, "size": artifact["byteCount"] });
        let receipt = client
            .upload_artifact(node_id, task_id, lease_id, name, &sha256, file)
            .await?;
        ensure!(
            receipt == expected,
            "p4 artifact receipt did not match the uploaded file"
        );
        artifacts.push(receipt);
    }
    Ok(artifacts)
}

pub async fn run_p4_group(
    client: &NodeP4Client,
    node_id: &str,
    capacity: u32,
    network: NetworkConfig,
) -> Result<Value> {
    let mut reply = client.lease_group(node_id, capacity).await?;
    if reply.is_null() {
        return Ok(reply);
    }
    let lease: GroupLease = serde_json::from_value(reply["lease"].take())?;
    let input: GroupInput = serde_json::from_value(reply["input"].take())?;
    for template in lease.templates.values() {
        ensure!(
            template["fetch"]["strategy"] != "plugin"
                && template["credentials"].as_array().is_none_or(Vec::is_empty),
            "the p4 transfer requires the controller executor"
        );
    }
    let scratch = std::env::temp_dir()
        .canonicalize()?
        .join(format!("panoone-p4-{}", uuid::Uuid::new_v4()));
    tokio::fs::create_dir(&scratch).await?;
    let lease_id = lease.lease_id.as_str();
    let (_cancel, cancellation) = watch::channel(false);
    let heartbeat = async {
        loop {
            let reply = client
                .post(
                    &["v2", "nodes", "executors", node_id, "heartbeat"],
                    &json!({ "activeLeases": [lease_id], "stats": {} }),
                )
                .await?;
            if reply["directives"]
                .as_array()
                .is_some_and(|directives| directives.iter().any(|directive| directive == "stop"))
            {
                return Ok(json!({ "stopped": true }));
            }
            tokio::time::sleep(Duration::from_secs(15)).await;
        }
    };
    let transfer = async {
        let mut completed = 0;
        for task in input.tasks {
            let task_id = task.task_id.as_str();
            let template = lease
                .templates
                .get(&task.asset_kind)
                .context("missing p4 asset template")?;
            client
                .post(
                    &[
                        "v2",
                        "nodes",
                        "executors",
                        node_id,
                        "tasks",
                        task_id,
                        "start",
                    ],
                    &json!({ "leaseId": lease_id }),
                )
                .await?;
            let output_dir = scratch.join(uuid::Uuid::new_v4().to_string());
            let mut result = run(
                TransferInput {
                    plan: serde_json::to_string(template)?,
                    source: input.execution.source.clone(),
                    legacy_provider: input.execution.legacy_provider.clone(),
                    record_key: task.key,
                    record: task.record,
                    settings: lease.settings.clone(),
                    secrets: Map::new(),
                    allowed_hosts: input.execution.allowed_hosts.clone(),
                    output_dir: output_dir.clone(),
                    network: network.clone(),
                    request_timeout_secs: input.execution.request_timeout_secs.unwrap_or(30),
                    max_response_bytes: input
                        .execution
                        .max_response_bytes
                        .unwrap_or(64 * 1024 * 1024),
                    resume_variant: task.resume_variant,
                    overwrite: false,
                    stage_variables: None,
                    plugin_assets: None,
                    plugin_error: None,
                },
                cancellation.clone(),
            )
            .await?;
            let artifacts =
                upload_group_outputs(client, node_id, task_id, lease_id, &output_dir, &result)
                    .await?;
            let mut body = json!({
                "leaseId": lease_id, "outcome": result["outcome"].take(), "vars": result["vars"].take(),
                "manifestRow": result["manifestRow"].take(), "artifacts": artifacts,
            });
            if result["outputFilename"].is_string() {
                body["outputFilename"] = result["outputFilename"].take();
            }
            if result["noCredentialManifest"].is_object() {
                body["noCredentialManifest"] = result["noCredentialManifest"].take();
            }
            if body["outcome"] != "success" {
                let category = body["manifestRow"]["kernel_category"]
                    .as_str()
                    .filter(|category| !category.is_empty())
                    .unwrap_or("internal");
                body["failure"] = json!({ "code": "transfer_failed", "category": category });
            }
            client
                .post(
                    &[
                        "v2",
                        "nodes",
                        "executors",
                        node_id,
                        "tasks",
                        task_id,
                        "result",
                    ],
                    &body,
                )
                .await?;
            completed += 1;
        }
        Ok(json!({ "leaseId": lease_id, "completed": completed }))
    };
    let outcome = tokio::select! {
        result = transfer => result,
        result = heartbeat => result,
        _ = tokio::signal::ctrl_c() => Err(anyhow::anyhow!("p4 group execution interrupted")),
    };
    tokio::fs::remove_dir_all(scratch).await?;
    outcome
}
