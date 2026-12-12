use std::{collections::BTreeMap, fs::{self, File}, path::Path, time::SystemTime};
use anyhow::Result;
use serde_json::{json, Value};
use super::{settings::LoggingSettings, writer::{atomic_json, DirectoryLock, try_lock_file}};

pub fn reserve_events(root: &Path, directory: &Path, required: u64) -> Result<u64> {
    // Historical maintenance may hold the global ledger while scanning slow
    // storage. Treat contention like exhausted capacity, not a broken writer.
    let Some(_capacity) = DirectoryLock::try_acquire(root.join("capacity.guard"))? else {
        atomic_json(&root.join("capacity-omission.json"), &json!({"reason": "retention", "cause": "capacityContention",
            "timestamp": chrono::Utc::now().to_rfc3339(), "unknownEventCount": true,
            "message": "日志容量维护中，部分普通事件已经省略；错误仍保留紧急记录"}))?;
        return Ok(0);
    };
    let _writer_snapshot = DirectoryLock::acquire(directory.join("snapshot.guard"))?;
    let settings = LoggingSettings::load(root)?;
    let target = directory.file_name().unwrap().to_string_lossy().to_string();
    let ledger_path = root.join("capacity.json");
    let ledger: Value = if ledger_path.is_file() { serde_json::from_reader(File::open(&ledger_path)?)? } else { json!({"allocations": {}}) };
    let mut allocations = BTreeMap::<String, u64>::new();
    let mut candidates = Vec::new();
    for run in fs::read_dir(root.join("runs"))? {
        let parent = run?.path().join("processes");
        if !parent.is_dir() { continue; }
        for entry in fs::read_dir(parent)? {
            let path = entry?.path();
            let id = path.file_name().unwrap().to_string_lossy().to_string();
            let _snapshot = if path == directory { None } else {
                match DirectoryLock::try_acquire(path.join("snapshot.guard"))? {
                    Some(guard) => Some(guard),
                    None => {
                        let Some(bytes) = ledger["allocations"][&id].as_u64() else {
                            atomic_json(&root.join("capacity-omission.json"), &json!({"reason": "retention",
                                "timestamp": chrono::Utc::now().to_rfc3339(), "unknownEventCount": true,
                                "message": "日志容量正在确认，部分普通事件已经省略"}))?;
                            return Ok(0);
                        };
                        allocations.insert(id, bytes);
                        continue;
                    }
                }
            };
            let lease_path = path.join("process.lock");
            let running = if lease_path.is_file() {
                !try_lock_file(&fs::OpenOptions::new().read(true).write(true).open(lease_path)?)?
            } else { true };
            let mut bytes = 0;
            for entry in fs::read_dir(&path)? {
                let entry = entry?;
                let name = entry.file_name().to_string_lossy().to_string();
                if name != "events.jsonl" && !(1..=7).any(|index| name == format!("events.jsonl.{index}")) { continue; }
                let metadata = match fs::metadata(entry.path()) { Ok(value) => value, Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue, Err(error) => return Err(error.into()) };
                bytes += metadata.len();
                if name != "events.jsonl" || !running { candidates.push((metadata.modified()?, entry.path(), path.clone(), id.clone(), metadata.len())); }
            }
            allocations.insert(id.clone(), if running && id != target { bytes.max(ledger["allocations"][&id].as_u64().unwrap_or(0)) } else { bytes });
        }
    }
    let mut total: u64 = allocations.values().sum();
    candidates.sort_by_key(|item| item.0);
    let mut removed = 0;
    for (modified, file, parent, id, bytes) in candidates {
        let expired = super::retention::is_expired(modified, SystemTime::now(), settings.log_retention_days);
        if total + required <= settings.log_budget_bytes && !expired { continue; }
        let _guard = if parent == directory { None } else {
            let Some(guard) = DirectoryLock::try_acquire(parent.join("snapshot.guard"))? else { continue; }; Some(guard)
        };
        let metadata = match file.metadata() { Ok(value) => value, Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue, Err(error) => return Err(error.into()) };
        if metadata.len() != bytes || metadata.modified()? != modified { continue; }
        fs::remove_file(file)?; total -= bytes; *allocations.get_mut(&id).unwrap() -= bytes; removed += bytes;
    }
    let grant = if total + required <= settings.log_budget_bytes { (1024 * 1024).min(settings.log_budget_bytes - total) } else { 0 };
    *allocations.entry(target).or_default() += grant;
    atomic_json(&ledger_path, &json!({"allocations": allocations}))?;
    if removed > 0 || grant == 0 { atomic_json(&root.join("capacity-omission.json"), &json!({"reason": "retention",
        "timestamp": chrono::Utc::now().to_rfc3339(), "removedBytes": removed, "suppressedEventCount": if grant == 0 {1} else {0},
        "unknownEventCount": true, "message": "日志容量限制触发清理或记录省略"}))?; }
    Ok(grant)
}

pub fn prepare_report(root: &Path, target: &Path, bytes: u64) -> Result<()> {
    let settings = LoggingSettings::load(root)?;
    let mut files = Vec::new();
    for entry in fs::read_dir(root.join("reports"))? {
        let entry = entry?;
        if entry.path() == target || entry.path().extension().is_none_or(|extension| extension != "json") { continue; }
        let metadata = entry.metadata()?;
        files.push((metadata.modified()?, entry.path(), metadata.len()));
    }
    let mut total = bytes + files.iter().map(|item| item.2).sum::<u64>();
    let mut count = files.len() + 1;
    files.sort_by_key(|item| item.0);
    for (modified, path, bytes) in files {
        if total <= settings.report_budget_bytes && count <= settings.report_limit && !super::retention::is_expired(modified, SystemTime::now(), settings.report_retention_days) { continue; }
        fs::remove_file(path)?; total -= bytes; count -= 1;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capacity_contention_defers_allocation_and_maintenance_then_recovers() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../.integration/runtime-logging/rust")
            .join(format!("capacity-contention-{}", uuid::Uuid::new_v4()));
        for name in ["runs", "incidents", "reports", "staging", "error-refs"] {
            fs::create_dir_all(root.join(name)).unwrap();
        }
        let directory = root.join("runs").join(uuid::Uuid::new_v4().to_string()).join("processes")
            .join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&directory).unwrap();
        let lock = DirectoryLock::acquire(root.join("capacity.guard")).unwrap();
        let started = std::time::Instant::now();
        assert_eq!(reserve_events(&root, &directory, 512).unwrap(), 0);
        assert!(!super::super::retention::try_cleanup(&root).unwrap());
        assert!(started.elapsed() < std::time::Duration::from_secs(2));
        let omission: Value = serde_json::from_reader(File::open(root.join("capacity-omission.json")).unwrap()).unwrap();
        assert_eq!(omission["cause"], "capacityContention");
        assert!(!root.join("maintenance.json").exists());
        drop(lock);
        assert!(reserve_events(&root, &directory, 512).unwrap() >= 512);
        assert!(super::super::retention::try_cleanup(&root).unwrap());
    }
}
