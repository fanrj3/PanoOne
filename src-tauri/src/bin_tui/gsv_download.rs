//! `panoon-tui download --provider google` runs as a Kernel acquisition task on
//! the local service (M5, design §10.1). The GSV plugin parses the IDs, the
//! service downloads them, and the TUI follows the task until it ends.

use anyhow::{anyhow, ensure, Context, Result};
use indicatif::{ProgressBar, ProgressStyle};
use panoon_lib::cli_config::HistoryEntry;
use panoon_lib::core::FailedRetryEntry;
use panoon_lib::kernel_api::{parse_source_ids, KernelClient, ParsedSourceIds};
use serde_json::{json, Value};
use std::{
    fs,
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

use super::{find_failed_list, parse_resize, record_history_best_effort, DownloadArgs};

/// A standalone task takes at most this many IDs (`MAX_STANDALONE_IDS` in
/// `service-runtime/distributed/project-acquisition.js`).
const MAX_IDS: usize = 20_000;
/// States in which the task no longer changes without a request.
const SETTLED: [&str; 5] = ["paused", "cancelled", "completed", "completed_with_errors", "failed"];

/// The standalone acquisition request for these arguments and IDs.
pub fn acquisition_request(args: &DownloadArgs, output: &Path, ids: Vec<String>) -> Result<Value> {
    let (resize_width, resize_height) = parse_resize(&args.resize)?;
    let save_depth_maps = args.depth_maps;
    let save_depth_metadata = args.depth_map_metadata.unwrap_or(args.depth_maps);
    let depth = save_depth_maps || save_depth_metadata;
    let mut settings = json!({
        "sourceSizeMode": args.source_size_mode,
        "zoom": args.zoom,
        // The legacy downloader's defaults: every panorama tag is written.
        "panoramaMetadata": {"xmp360": true, "panoId": true, "copyright": true, "software": true},
        "resizeWidth": resize_width.unwrap_or(0),
        "resizeHeight": resize_height.unwrap_or(0),
        "jpegQuality": args.jpeg_quality,
        "namingTemplate": args.naming_template,
        "workers": args.workers,
        "metadataRetries": args.metadata_retries,
        "tileRetries": args.tile_retries,
    });
    if depth {
        settings["saveDepthMaps"] = json!(save_depth_maps);
        settings["saveDepthMapMetadata"] = json!(save_depth_metadata);
    }
    if args.auto_workers {
        settings["autoWorkers"] = json!(true);
    }
    let mut assets = vec![json!({"kind": "image"})];
    if depth {
        assets.push(json!({"kind": "depth/gsv"}));
    }
    let network = match args.proxy_port {
        Some(port) => json!({"mode": "manual", "url": format!("http://127.0.0.1:{port}")}),
        None => json!({"mode": "auto"}),
    };
    Ok(json!({
        "namespace": "gsv",
        "ids": ids,
        "assets": assets,
        "acquireSettings": settings,
        "output": {"directory": output, "overwrite": args.overwrite},
        "execution": {"mode": "local", "network": network, "requestTimeoutSecs": args.timeout_secs},
    }))
}

/// IDs from the input files and inline text, read by the GSV plugin, in order
/// and without repeats. Lines the plugin cannot read are reported and skipped.
async fn parsed_ids(client: &KernelClient, args: &DownloadArgs) -> Result<Vec<String>> {
    let parsed = parse_inputs(client, &args.input, &args.inline).await?;
    for invalid in &parsed.invalid {
        eprintln!(
            "skipped {} line {}: {} ({})",
            invalid.label.as_deref().unwrap_or("--inline"),
            invalid.line,
            invalid.source,
            invalid.reason
        );
    }
    Ok(parsed.ids)
}

/// The GSV plugin's reading of ID files and inline text.
pub async fn parse_inputs(client: &KernelClient, input: &[String], inline: &str) -> Result<ParsedSourceIds> {
    let mut texts = Vec::new();
    for path in input {
        let bytes = fs::read(path).with_context(|| format!("could not read the ID file {path}"))?;
        texts.push((Some(path.clone()), String::from_utf8(bytes).with_context(|| format!("the ID file {path} is not UTF-8 text"))?));
    }
    if !inline.trim().is_empty() {
        texts.push((None, inline.to_string()));
    }
    parse_source_ids(client, "gsv", &texts).await.map_err(|error| anyhow!(error))
}

fn unique(ids: Vec<String>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    ids.into_iter().filter(|id| seen.insert(id.clone())).collect()
}

/// IDs from the failed list of an earlier run in the output folder.
fn failed_ids(args: &DownloadArgs) -> Result<Vec<String>> {
    let categories: Vec<String> = args
        .categories
        .as_deref()
        .map(|value| value.split(',').map(|part| part.trim().to_string()).filter(|part| !part.is_empty()).collect())
        .unwrap_or_default();
    let path = find_failed_list(&args.output)?;
    let text = fs::read_to_string(&path)?;
    let ids = if path.extension().and_then(|extension| extension.to_str()) == Some("json") {
        let entries: Vec<FailedRetryEntry> = serde_json::from_str(text.trim_start_matches('\u{feff}'))?;
        ensure!(entries.iter().all(|entry| entry.provider == "google"), "重试记录的数据来源与 --provider 不一致");
        entries
            .into_iter()
            .filter(|entry| categories.is_empty() || categories.contains(&entry.category))
            .map(|entry| entry.panoid)
            .collect()
    } else {
        ensure!(categories.is_empty(), "--categories needs failed_retries.json in the output folder");
        text.lines().map(str::trim).filter(|line| !line.is_empty()).map(str::to_owned).collect()
    };
    let ids = unique(ids);
    if ids.is_empty() {
        let filter = if categories.is_empty() { String::new() } else { format!(" for categories [{}]", categories.join(", ")) };
        anyhow::bail!("no failed panoids matched the retry filters{filter}; rerun to confirm");
    }
    Ok(ids)
}

fn task_path(task: &Value) -> Result<String> {
    let id = task["id"].as_str().context("the service returned a task without an ID")?;
    ensure!(
        !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')),
        "the service returned an invalid task ID"
    );
    Ok(format!("/v2/tasks/{id}"))
}

/// Submits the task, or with `--resume` continues the task the same request
/// started before.
async fn start(client: &KernelClient, args: &DownloadArgs, request: &Value) -> Result<Value> {
    if args.resume {
        let found = client.post("/v2/acquisitions/find", request).await.map_err(|error| anyhow!(error))?;
        let previous = &found["task"];
        if previous.is_object() {
            let action = match previous["state"].as_str() {
                Some("paused") => Some("resume"),
                Some("failed" | "cancelled" | "completed_with_errors") => Some("retry"),
                _ => None,
            };
            return match action {
                Some(action) => client
                    .post(&format!("{}/{action}", task_path(previous)?), &json!({}))
                    .await
                    .map_err(|error| anyhow!(error)),
                None => Ok(previous.clone()),
            };
        }
        println!("no earlier task matches these settings; starting a new one");
    }
    client.post("/v2/acquisitions", request).await.map_err(|error| anyhow!(error))
}

fn count(progress: &Value, key: &str) -> u64 {
    progress[key].as_u64().unwrap_or(0)
}

/// `done state=…` as the legacy downloader printed it: failures without
/// metadata or Street View coverage are counted apart from `failed`.
pub fn summary_line(task: &Value) -> String {
    let progress = &task["progress"];
    let state = match task["state"].as_str().unwrap_or("unknown") {
        "completed_with_errors" => "completed",
        state => state,
    };
    let (no_metadata, no_streetview) = (count(progress, "noMetadata"), count(progress, "noStreetview"));
    // The result counts one row per ID, with failures apart from missing
    // metadata; progress also counts depth assets.
    let counts = &task["result"]["counts"];
    let (success, failed, exists, no_metadata, no_streetview) = if counts.is_object() {
        (count(counts, "success"), count(counts, "failed"), count(counts, "existing"),
            count(counts, "noMetadata"), count(counts, "noStreetview"))
    } else {
        (count(progress, "success"), count(progress, "failed").saturating_sub(no_metadata + no_streetview),
            count(progress, "exists"), no_metadata, no_streetview)
    };
    format!("done state={state} success={success} failed={failed} exists={exists} no_metadata={no_metadata} no_streetview={no_streetview}")
}

pub async fn run(server: &str, args: &DownloadArgs) -> Result<()> {
    ensure!(args.bbox.is_empty(), "bbox 参数需要选择 Mapillary 来源");
    let client = KernelClient::for_cli(server).map_err(|error| anyhow!(error))?;
    let output = std::path::absolute(&args.output)?;
    fs::create_dir_all(&output).with_context(|| format!("could not create {}", output.display()))?;
    let ids = if args.retry_failed { failed_ids(args)? } else { parsed_ids(&client, args).await? };
    ensure!(!ids.is_empty(), "no panoids to download");
    ensure!(ids.len() <= MAX_IDS, "a GSV download takes at most 20,000 IDs; split the list into several downloads");
    println!("source panoids: {}", ids.len());
    let request = acquisition_request(args, &output, ids)?;
    let mut task = start(&client, args, &request).await?;
    let path = task_path(&task)?;
    println!("acquisition task: {}", task["id"].as_str().unwrap_or_default());

    let cancel = Arc::new(AtomicBool::new(false));
    let interrupt = Arc::clone(&cancel);
    tokio::spawn(async move {
        if tokio::signal::ctrl_c().await.is_ok() {
            interrupt.store(true, Ordering::SeqCst);
        }
    });
    if args.cancel_after_ms > 0 {
        let timer = Arc::clone(&cancel);
        let delay = Duration::from_millis(args.cancel_after_ms);
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            timer.store(true, Ordering::SeqCst);
        });
    }
    let progress = ProgressBar::new(0);
    progress.set_style(
        ProgressStyle::with_template("{spinner:.green} [{elapsed_precise}] {wide_bar:.green/white} {pos}/{len} {msg}")?
            .progress_chars("=>-"),
    );
    let mut cancel_sent = false;
    loop {
        let state = task["state"].as_str().unwrap_or_default().to_string();
        let counts = &task["progress"];
        progress.set_length(count(counts, "total"));
        progress.set_position(count(counts, "completed"));
        progress.set_message(format!(
            "{state} success={} failed={} exists={}",
            count(counts, "success"),
            count(counts, "failed"),
            count(counts, "exists")
        ));
        if SETTLED.contains(&state.as_str()) {
            break;
        }
        if cancel.load(Ordering::SeqCst) && !cancel_sent && state != "cancelling" {
            task = client.post(&format!("{path}/cancel"), &json!({})).await.map_err(|error| anyhow!(error))?;
            cancel_sent = true;
            continue;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
        task = client.get(&path).await.map_err(|error| anyhow!(error))?;
    }
    progress.finish();

    println!("{}", summary_line(&task));
    let result = &task["result"];
    for (key, label) in [("manifestPath", "manifest"), ("failedListPath", "failed list"), ("failedRetryPath", "failed retries")] {
        if let Some(value) = result[key].as_str() {
            println!("{label}: {value}");
        }
    }
    let counts = &task["progress"];
    record_history_best_effort(HistoryEntry {
        kind: "download".to_string(),
        id: task["id"].as_str().unwrap_or_default().to_string(),
        command: "download".to_string(),
        state: task["state"].as_str().unwrap_or_default().to_string(),
        started_at_millis: task["startedAtMillis"].as_i64().unwrap_or_default(),
        finished_at_millis: task["finishedAtMillis"].as_i64(),
        output_dir: Some(args.output.clone()),
        summary: Some(format!(
            "success={} failed={} exists={}",
            count(counts, "success"),
            count(counts, "failed"),
            count(counts, "exists")
        )),
    });
    if let Some(message) = task["error"]["message"].as_str() {
        eprintln!("{message}");
    }
    let state = task["state"].as_str().unwrap_or_default();
    if state == "paused" {
        println!("the task is paused; rerun with --resume to continue");
    }
    if state == "failed" || count(counts, "failed") > 0 {
        anyhow::bail!("下载任务包含失败记录，请查看错误信息和重试清单");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn summary_counts_missing_metadata_apart_from_failures() {
        let task = json!({"state": "completed_with_errors", "progress": {
            "success": 5, "failed": 4, "exists": 1, "noMetadata": 2, "noStreetview": 1}});
        assert_eq!(summary_line(&task), "done state=completed success=5 failed=1 exists=1 no_metadata=2 no_streetview=1");
    }

    #[test]
    fn summary_prefers_per_id_result_counts() {
        let task = json!({"state": "completed", "progress": {"success": 8, "failed": 3},
            "result": {"counts": {"success": 4, "failed": 1, "existing": 2, "noMetadata": 1, "noStreetview": 0}}});
        assert_eq!(summary_line(&task), "done state=completed success=4 failed=1 exists=2 no_metadata=1 no_streetview=0");
    }
}
