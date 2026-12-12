pub use std::fs::*;
use std::{io, path::Path, time::Instant};
use serde_json::json;

fn finish<T>(action: &str, path: &Path, started: Instant, result: &io::Result<T>, bytes: Option<u64>) {
    let logger = super::global().expect("运行日志不可用");
    let mut normalized = result.as_ref().err().map(|error| super::event::normalize_std_error(error, "FILE_OPERATION_FAILED", action));
    if let (Some(item), Some(error)) = (normalized.as_mut(), result.as_ref().err()) {
        item["details"]["systemCode"] = json!(error.raw_os_error());
        item["details"]["errorKind"] = json!(format!("{:?}", error.kind()));
    }
    logger.record(if result.is_ok() {"info"} else {"warn"}, if result.is_ok() {"file.operation.finished"} else {"file.operation.failed"},
        "文件操作结束", json!({"action": action, "pathHint": super::redaction::text(&path.to_string_lossy()),
            "durationMs": started.elapsed().as_millis(), "outcome": if result.is_ok() {"completed"} else {"failed"},
            "bytesRead": if action.starts_with("read") {bytes} else {None}, "bytesWritten": if action == "write" || action == "copy" {bytes} else {None}}),
        json!({}), normalized).expect("无法保存文件操作结果");
}

pub fn read(path: impl AsRef<Path>) -> io::Result<Vec<u8>> {
    let path = path.as_ref(); let started = Instant::now();
    let result = std::fs::read(path);
    finish("read", path, started, &result, result.as_ref().ok().map(|value| value.len() as u64)); result
}
pub fn read_to_string(path: impl AsRef<Path>) -> io::Result<String> {
    let path = path.as_ref(); let started = Instant::now();
    let result = std::fs::read_to_string(path);
    finish("read_to_string", path, started, &result, result.as_ref().ok().map(|value| value.len() as u64)); result
}
pub fn write(path: impl AsRef<Path>, contents: impl AsRef<[u8]>) -> io::Result<()> {
    let path = path.as_ref(); let contents = contents.as_ref(); let started = Instant::now();
    let result = std::fs::write(path, contents);
    finish("write", path, started, &result, result.as_ref().ok().map(|_| contents.len() as u64)); result
}
pub fn copy(from: impl AsRef<Path>, to: impl AsRef<Path>) -> io::Result<u64> {
    let path = to.as_ref(); let started = Instant::now(); let result = std::fs::copy(from, path);
    finish("copy", path, started, &result, result.as_ref().ok().copied()); result
}
pub fn rename(from: impl AsRef<Path>, to: impl AsRef<Path>) -> io::Result<()> {
    let path = to.as_ref(); let started = Instant::now(); let result = std::fs::rename(from, path);
    finish("rename", path, started, &result, None); result
}
pub fn create_dir_all(path: impl AsRef<Path>) -> io::Result<()> {
    let path = path.as_ref(); let started = Instant::now(); let result = std::fs::create_dir_all(path);
    finish("create_directory", path, started, &result, None); result
}
