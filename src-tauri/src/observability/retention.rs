use std::{collections::{BTreeMap, HashSet}, fs::{self, File}, io::BufReader, path::Path, time::{Duration, SystemTime}};
use anyhow::{bail, Result};
use serde_json::{json, Value};
use super::writer::DirectoryLock;

pub const LOG_BUDGET_BYTES: u64 = 64 * 1024 * 1024;
pub const REPORT_BUDGET_BYTES: u64 = 32 * 1024 * 1024;

fn ordinary_directory(path: &Path) -> Result<bool> {
    let metadata = fs::symlink_metadata(path)?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        // Includes junctions and other reparse points, not just symbolic links.
        if metadata.file_attributes() & 0x400 != 0 { return Ok(false); }
    }
    Ok(metadata.is_dir() && !metadata.file_type().is_symlink())
}

/// Check the logical direct-child boundary without resolving MSIX backing paths.
/// Windows can merge an ordinary child from a package's virtualized directory;
/// canonicalizing it and its parent separately does not preserve parent equality.
/// Only the validated logical path may be passed to remove_dir_all, which does
/// not follow descendant symlinks/junctions.
pub fn owned_uuid_directory(parent: &Path, path: &Path) -> Result<bool> {
    if !parent.is_absolute() || path.parent() != Some(parent) { return Ok(false); }
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else { return Ok(false); };
    if name.len() != 36 || uuid::Uuid::parse_str(name).is_err() { return Ok(false); }
    if !ordinary_directory(parent)? { bail!("日志清理目录不能为链接"); }
    ordinary_directory(path)
}

pub(super) fn is_expired(modified: SystemTime, now: SystemTime, retention_days: u32) -> bool {
    // 文件时间晚于当前时间时，保存期限尚未结束。
    now.duration_since(modified)
        .is_ok_and(|age| age > Duration::from_secs(u64::from(retention_days) * 86400))
}

pub fn removed_range(path: &Path) -> Result<Value> {
    let bytes = fs::metadata(path)?.len();
    let mut ids = HashSet::new();
    let mut ranges = BTreeMap::<String, (u64, u64)>::new();
    let mut unknown = false;
    let mut first_time: Option<String> = None;
    let mut last_time: Option<String> = None;
    for event in serde_json::Deserializer::from_reader(BufReader::new(File::open(path)?)).into_iter::<Value>() {
        let event = match event { Ok(event) => event, Err(_) => { unknown = true; break; } };
        let (Some(id), Some(producer), Some(sequence)) = (event["eventId"].as_str(), event["producerId"].as_str(), event["sequence"].as_u64()) else { unknown = true; continue; };
        ids.insert(id.to_owned());
        ranges.entry(producer.to_owned()).and_modify(|range| { range.0 = range.0.min(sequence); range.1 = range.1.max(sequence); }).or_insert((sequence, sequence));
        if let Some(time) = event["timestamp"].as_str() {
            if first_time.as_deref().is_none_or(|first| time < first) { first_time = Some(time.to_owned()); }
            if last_time.as_deref().is_none_or(|last| time > last) { last_time = Some(time.to_owned()); }
        }
    }
    Ok(json!({"bytes": bytes, "eventCount": ids.len(), "unknownEventCount": unknown, "from": first_time, "to": last_time,
        "producerRanges": ranges.into_iter().map(|(producer, (first, last))| json!({"producerId": producer, "fromSequence": first, "toSequence": last})).collect::<Vec<_>>()}))
}

pub fn record_rotation(directory: &Path, path: &Path) -> Result<()> {
    let target = directory.join("rotation.json");
    let mut state: Value = if target.exists() { serde_json::from_reader(File::open(&target)?)? } else { json!({"ranges": [], "omittedRangeCount": 0}) };
    let mut range = removed_range(path)?;
    range["reason"] = json!("retention");
    range["timestamp"] = json!(chrono::Utc::now().to_rfc3339());
    state["ranges"].as_array_mut().unwrap().push(range);
    if state["ranges"].as_array().unwrap().len() > 512 {
        state["ranges"].as_array_mut().unwrap().remove(0);
        state["omittedRangeCount"] = json!(state["omittedRangeCount"].as_u64().unwrap() + 1);
    }
    super::writer::atomic_json(&target, &state)
}

pub fn usage(root: &Path) -> Result<u64> {
    let mut bytes = 0;
    for entry in walkdir::WalkDir::new(root).follow_links(false).into_iter().filter_entry(|entry| !entry.file_name().to_string_lossy().ends_with(".guard")) {
        let entry = match entry {
            Ok(entry) => entry,
            Err(error) if error.io_error().is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound) => continue,
            Err(error) => return Err(error.into()),
        };
        if entry.file_type().is_file() {
            match entry.metadata() {
                Ok(metadata) => bytes += metadata.len(),
                Err(error) if error.io_error().is_some_and(|error| error.kind() == std::io::ErrorKind::NotFound) => {},
                Err(error) => return Err(error.into()),
            }
        }
    }
    Ok(bytes)
}

pub fn run_protected(root: &Path, path: &Path, run_id: &Value) -> Result<bool> {
    for entry in fs::read_dir(root.join("incidents"))? {
        let path = entry?.path();
        if path.extension().is_none_or(|extension| extension != "json") { continue; }
        let incident: Value = serde_json::from_reader(BufReader::new(File::open(path)?))?;
        if incident["runId"] == *run_id && (incident["revision"] == 0 || matches!(incident["state"].as_str(), Some("pending" | "collecting"))) { return Ok(true); }
    }
    for entry in fs::read_dir(path.join("processes"))? {
        let directory = entry?.path();
        let record = directory.join("process.json");
        if !record.is_file() { return Ok(true); }
        let process: Value = serde_json::from_reader(BufReader::new(File::open(record)?))?;
        if process["state"] == "running" || process["state"] == "abnormal" && process["recoveryComplete"] != true { return Ok(true); }
        if process["identity"]["leaseProtocol"] == "os-v1" && directory.join("process.lock").is_file() {
            let lease = fs::OpenOptions::new().read(true).write(true).open(directory.join("process.lock"))?;
            if !super::writer::try_lock_file(&lease)? { return Ok(true); }
        }
    }
    Ok(false)
}

pub fn storage_status(root: &Path) -> Result<Value> {
    let _guard = DirectoryLock::acquire(root.join("retention.guard"))?;
    let settings = super::settings::LoggingSettings::load(root)?;
    let mut categories = serde_json::Map::new();
    let mut total = 0;
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().to_string();
        if name.ends_with(".guard") { continue; }
        let bytes = usage(&entry.path())?;
        total += bytes;
        let category = if ["runs", "reports", "staging", "remote", "incidents", "error-refs"].contains(&name.as_str()) { name.as_str() } else { "other" };
        let previous = categories.get(category).and_then(Value::as_u64).unwrap_or(0);
        categories.insert(category.into(), json!(previous + bytes));
    }
    let report_bytes = categories.get("reports").and_then(Value::as_u64).unwrap_or(0);
    let log_bytes = total - report_bytes;
    let mut runs = Vec::new();
    for entry in fs::read_dir(root.join("runs"))? {
        let path = entry?.path();
        if !path.join("run.json").is_file() { continue; }
        let run: Value = serde_json::from_reader(BufReader::new(File::open(path.join("run.json"))?))?;
        if run["state"] != "closed" { continue; }
        runs.push(json!({"runId": run["identity"]["runId"], "startedAt": run["identity"]["startedAt"],
            "bytes": usage(&path)?, "protected": run_protected(root, &path, &run["identity"]["runId"])?}));
    }
    runs.sort_by(|a, b| a["startedAt"].as_str().cmp(&b["startedAt"].as_str()));
    let total_runs = runs.len();
    runs.truncate(100);
    Ok(json!({"usageBytes": total, "logBytes": log_bytes, "reportBytes": report_bytes,
        "logBudgetBytes": settings.log_budget_bytes, "reportBudgetBytes": settings.report_budget_bytes,
        "overBudget": log_bytes > settings.log_budget_bytes || report_bytes > settings.report_budget_bytes,
        "categories": categories, "history": runs, "totalHistory": total_runs}))
}

pub fn cleanup(root: &Path) -> Result<()> {
    let _guard = DirectoryLock::acquire(root.join("retention.guard"))?;
    cleanup_locked(root)
}

pub fn try_cleanup(root: &Path) -> Result<bool> {
    let Some(_maintenance) = DirectoryLock::try_acquire(root.join("maintenance.guard"))? else { return Ok(false); };
    let state = root.join("maintenance.json");
    if state.is_file() {
        let previous: Value = serde_json::from_reader(File::open(&state)?)?;
        let completed = previous["completedAtMillis"].as_i64().ok_or_else(|| anyhow::anyhow!("日志维护时间无效"))?;
        if chrono::Utc::now().timestamp_millis() - completed < 5000 { return Ok(false); }
    }
    let Some(_retention) = DirectoryLock::try_acquire(root.join("retention.guard"))? else { return Ok(false); };
    let Some(_capacity) = DirectoryLock::try_acquire(root.join("capacity.guard"))? else { return Ok(false); };
    cleanup_storage_locked(root)?;
    super::writer::atomic_json(&state, &json!({"completedAtMillis": chrono::Utc::now().timestamp_millis()}))?;
    Ok(true)
}

fn cleanup_locked(root: &Path) -> Result<()> {
    let _capacity = DirectoryLock::acquire(root.join("capacity.guard"))?;
    cleanup_storage_locked(root)
}

fn cleanup_storage_locked(root: &Path) -> Result<()> {
    if !ordinary_directory(root)? { bail!("日志清理目录不能为链接"); }
    let settings = super::settings::LoggingSettings::load(root)?;
    cleanup_staging(root)?;
    let mut reports = Vec::new();
    let mut report_bytes = 0;
    for entry in fs::read_dir(root.join("reports"))? {
        let entry = entry?;
        if !entry.file_type()?.is_file() || entry.path().extension().is_none_or(|extension| extension != "json") { continue; }
        let metadata = entry.metadata()?;
        report_bytes += metadata.len();
        reports.push((metadata.modified()?, entry.path(), metadata.len()));
    }
    reports.sort_by_key(|(modified, _, _)| *modified);
    let mut remaining = reports.len();
    for (modified, path, bytes) in reports {
        if is_expired(modified, SystemTime::now(), settings.report_retention_days) || remaining > settings.report_limit || report_bytes > settings.report_budget_bytes {
            let removed_name = path.file_name().unwrap().to_string_lossy().to_string();
            fs::remove_file(path)?;
            for entry in fs::read_dir(root.join("reports"))? {
                let index = entry?.path();
                if index.extension().is_some_and(|extension| extension == "index") {
                    let record: Value = serde_json::from_reader(File::open(&index)?)?;
                    if record["filename"] == removed_name { fs::remove_file(index)?; }
                }
            }
            remaining -= 1;
            report_bytes -= bytes;
        }
    }
    let mut log_bytes = usage(root)?.saturating_sub(usage(&root.join("reports"))?);
    let run_directory = root.join("runs");
    let mut runs = Vec::new();
    for entry in fs::read_dir(&run_directory)? {
        let path = entry?.path();
        if owned_uuid_directory(&run_directory, &path)? { runs.push(path); }
    }
    runs.sort_by_key(|path| fs::metadata(path.join("run.json")).and_then(|metadata| metadata.modified()).unwrap_or(SystemTime::UNIX_EPOCH));
    for path in runs {
        let record = path.join("run.json");
        if !record.is_file() { continue; }
        let run: Value = serde_json::from_reader(File::open(&record)?)?;
        let expired = is_expired(fs::metadata(&record)?.modified()?, SystemTime::now(), settings.log_retention_days);
        let run_id = &run["identity"]["runId"];
        if run_id.as_str() != path.file_name().and_then(|name| name.to_str()) { continue; }
        if run["state"] == "closed" && !run_protected(root, &path, run_id)? && (expired || log_bytes > settings.log_budget_bytes) {
            let bytes = usage(&path)?;
            // 仅清理由登记运行拥有且已经关闭的日志目录。
            if !owned_uuid_directory(&run_directory, &path)? { continue; }
            fs::remove_dir_all(&path)?;
            log_bytes = log_bytes.saturating_sub(bytes);
            super::writer::atomic_json(&root.join("retention.json"), &serde_json::json!({"reason": "retention", "runId": run["identity"]["runId"], "bytes": bytes,
                "eventCount": null, "sequenceRange": null, "unknownReason": "历史文件已经超过保存期限", "timestamp": chrono::Utc::now().to_rfc3339()}))?;
        }
    }
    {
        let _incidents = DirectoryLock::acquire(root.join("incidents.guard"))?;
        for entry in fs::read_dir(root.join("incidents"))? {
            let path = entry?.path();
            if path.extension().is_none_or(|extension| extension != "json") { continue; }
            let incident: Value = serde_json::from_reader(File::open(&path)?)?;
            let recent = incident["lastSeenAtMillis"].as_i64().is_none_or(|time| chrono::Utc::now().timestamp_millis() - time < i64::from(settings.report_retention_days) * 86400_000);
            if recent || incident["revision"] == 0 || matches!(incident["state"].as_str(), Some("pending" | "collecting")) { continue; }
            let run = incident["runId"].as_str().ok_or_else(|| anyhow::anyhow!("错误报告缺少运行标识"))?;
            let report = incident["reportId"].as_str().ok_or_else(|| anyhow::anyhow!("错误报告缺少报告标识"))?;
            uuid::Uuid::parse_str(run)?; uuid::Uuid::parse_str(report)?;
            if !root.join("runs").join(run).exists() && !root.join("reports").join(format!("{report}.index")).exists() { fs::remove_file(path)?; }
        }
        for entry in fs::read_dir(root.join("error-refs"))? {
            let path = entry?.path();
            if path.extension().is_none_or(|extension| extension != "json") { continue; }
            let reference: Value = serde_json::from_reader(File::open(&path)?)?;
            let run = reference["runId"].as_str().ok_or_else(|| anyhow::anyhow!("错误关联缺少运行标识"))?;
            let incident = reference["incidentId"].as_str().ok_or_else(|| anyhow::anyhow!("错误关联缺少错误标识"))?;
            uuid::Uuid::parse_str(run)?; uuid::Uuid::parse_str(incident)?;
            if !root.join("runs").join(run).exists() && !root.join("incidents").join(format!("{incident}.json")).exists() { fs::remove_file(path)?; }
        }
    }
    let remote = root.join("remote");
    if remote.is_dir() {
        for entry in fs::read_dir(&remote)? {
            let entry = entry?;
            if !entry.file_type()?.is_dir() || uuid::Uuid::parse_str(&entry.file_name().to_string_lossy()).is_err() { continue; }
            for child in fs::read_dir(entry.path())? {
                let child = child?;
                if !child.file_type()?.is_dir() || uuid::Uuid::parse_str(&child.file_name().to_string_lossy()).is_err() { continue; }
                let source = child.path();
                if !source.join("source.json").is_file() { continue; }
                let state: Value = serde_json::from_reader(File::open(source.join("source.json"))?)?;
                if let Some(run) = state["controllerRunId"].as_str() {
                    uuid::Uuid::parse_str(run)?;
                    if !root.join("runs").join(run).exists() {
                        fs::remove_dir_all(source)?;
                    }
                }
            }
            if fs::read_dir(entry.path())?.next().is_none() { fs::remove_dir(entry.path())?; }
        }
    }
    Ok(())
}

fn cleanup_staging(root: &Path) -> Result<()> {
    let Some(_first) = DirectoryLock::try_acquire(root.join("export-0.guard"))? else { return Ok(()); };
    let Some(_second) = DirectoryLock::try_acquire(root.join("export-1.guard"))? else { return Ok(()); };
    let directory = root.join("staging");
    if !ordinary_directory(&directory)? { bail!("报告生成文件清理目录不能为链接"); }
    for entry in fs::read_dir(&directory)? {
        let entry = entry?;
        let path = entry.path();
        if !owned_uuid_directory(&directory, &path)? { continue; }
        fs::remove_dir_all(path)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> std::path::PathBuf {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap()
            .join(".integration/runtime-logging/rust").join(format!("cleanup-scope-{}", uuid::Uuid::new_v4()));
        for name in ["runs", "incidents", "reports", "staging", "error-refs"] {
            fs::create_dir_all(root.join(name)).unwrap();
        }
        root
    }

    #[test]
    fn staging_cleans_owned_uuid_directories_and_preserves_unowned_entries() {
        let root = fixture();
        let directory = root.join("staging");
        let owned = directory.join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(owned.join("nested")).unwrap();
        fs::write(owned.join("nested/export.json"), "temporary report").unwrap();
        fs::create_dir(directory.join("user-files")).unwrap();
        let uuid_file = directory.join(uuid::Uuid::new_v4().to_string());
        fs::write(&uuid_file, "not an owned directory").unwrap();
        cleanup_staging(&root).unwrap();
        assert!(!owned.exists());
        assert!(directory.join("user-files").is_dir());
        assert!(uuid_file.is_file());
    }

    #[test]
    fn cleanup_scope_requires_an_absolute_uuid_direct_child() {
        let root = fixture();
        let parent = root.join("staging");
        let owned = parent.join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&owned).unwrap();
        // The accepted value remains the logical entry path; backing locations
        // are deliberately not substituted into the deletion boundary.
        assert!(owned_uuid_directory(&parent, &owned).unwrap());
        assert!(!owned_uuid_directory(&root, &owned).unwrap());
        assert!(!owned_uuid_directory(&parent, &root.join(uuid::Uuid::new_v4().to_string())).unwrap());
        assert!(!owned_uuid_directory(Path::new("staging"), Path::new("staging/00000000-0000-0000-0000-000000000000")).unwrap());
    }

    #[test]
    fn closed_run_cleanup_preserves_running_and_mismatched_history() {
        let root = fixture();
        let run_directory = root.join("runs");
        let make_run = |state: &str, matched: bool| {
            let id = uuid::Uuid::new_v4().to_string();
            let path = run_directory.join(&id);
            fs::create_dir_all(path.join("processes")).unwrap();
            let identity = if matched { id.clone() } else { uuid::Uuid::new_v4().to_string() };
            fs::write(path.join("run.json"), serde_json::to_vec(&json!({"identity":{"runId":identity},"state":state})).unwrap()).unwrap();
            File::options().write(true).open(path.join("run.json")).unwrap()
                .set_modified(SystemTime::UNIX_EPOCH).unwrap();
            path
        };
        let closed = make_run("closed", true);
        let running = make_run("running", true);
        let mismatch = make_run("closed", false);
        let unowned = run_directory.join("user-files");
        fs::create_dir(&unowned).unwrap();
        cleanup(&root).unwrap();
        assert!(!closed.exists());
        assert!(running.exists());
        assert!(mismatch.exists());
        assert!(unowned.exists());
    }

    #[cfg(windows)]
    fn junction(link: &Path, target: &Path) {
        use std::os::windows::process::CommandExt;
        let status = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command",
                "$ErrorActionPreference='Stop'; New-Item -ItemType Junction -Path $env:PANOON_FIXTURE_LINK -Value $env:PANOON_FIXTURE_TARGET | Out-Null"])
            .env("PANOON_FIXTURE_LINK", link).env("PANOON_FIXTURE_TARGET", target)
            .creation_flags(0x08000000).status().unwrap();
        assert!(status.success());
    }

    #[cfg(unix)]
    fn junction(link: &Path, target: &Path) {
        std::os::unix::fs::symlink(target, link).unwrap();
    }

    #[test]
    fn staging_preserves_linked_uuid_candidates_and_their_external_files() {
        let root = fixture();
        let outside = root.join("outside-cleanup-scope");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("keep.txt"), "preserve outside").unwrap();
        let link = root.join("staging").join(uuid::Uuid::new_v4().to_string());
        junction(&link, &outside);
        assert!(!owned_uuid_directory(&root.join("staging"), &link).unwrap());
        cleanup_staging(&root).unwrap();
        assert!(fs::symlink_metadata(&link).is_ok());
        assert_eq!(fs::read_to_string(outside.join("keep.txt")).unwrap(), "preserve outside");
    }

    #[test]
    fn staging_deletion_does_not_follow_descendant_links() {
        let root = fixture();
        let outside = root.join("outside-cleanup-scope");
        fs::create_dir(&outside).unwrap();
        fs::write(outside.join("keep.txt"), "preserve outside").unwrap();
        let owned = root.join("staging").join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&owned).unwrap();
        junction(&owned.join("external"), &outside);
        cleanup_staging(&root).unwrap();
        assert!(!owned.exists());
        assert_eq!(fs::read_to_string(outside.join("keep.txt")).unwrap(), "preserve outside");
    }

    #[test]
    fn cleanup_rejects_a_linked_parent_without_touching_its_target() {
        let root = fixture();
        let outside = root.join("outside-cleanup-scope");
        let child = outside.join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&child).unwrap();
        fs::write(child.join("keep.txt"), "preserve outside").unwrap();
        let linked_parent = root.join("linked-staging");
        junction(&linked_parent, &outside);
        assert!(owned_uuid_directory(&linked_parent, &linked_parent.join(child.file_name().unwrap())).is_err());
        assert!(child.join("keep.txt").is_file());
    }

    #[test]
    fn retention_accepts_future_file_times_and_preserves_expiration_boundary() {
        let now = SystemTime::UNIX_EPOCH + Duration::from_secs(100 * 86400);
        let lifetime = Duration::from_secs(7 * 86400);
        assert!(!is_expired(now + Duration::from_secs(86400), now, 7));
        assert!(!is_expired(now + Duration::from_millis(1), now, 7));
        assert!(!is_expired(now, now, 7));
        assert!(!is_expired(now - lifetime, now, 7));
        assert!(is_expired(now - lifetime - Duration::from_millis(1), now, 7));
    }
}
