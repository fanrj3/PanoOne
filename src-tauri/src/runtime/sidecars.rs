use std::env;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use tokio::io::AsyncReadExt;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(windows)]
use crate::runtime::CREATE_NO_WINDOW;

pub(crate) fn configure_background_process(command: &mut Command) {
    #[cfg(windows)]
    command.creation_flags(CREATE_NO_WINDOW);
    #[cfg(not(windows))]
    let _ = command;
}

pub(crate) fn controller_script_candidates() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(path) = env::var("PANOON_SERVICE_SCRIPT") {
        candidates.push(PathBuf::from(path));
    }
    if let Ok(current_dir) = env::current_dir() {
        for runtime_dir in ["service-runtime", "license-server"] {
            candidates.push(current_dir.join(runtime_dir).join("server.js"));
            candidates.push(current_dir.join("..").join(runtime_dir).join("server.js"));
        }
    }
    if let Ok(current_exe) = env::current_exe() {
        if let Some(parent) = current_exe.parent() {
            for runtime_dir in ["service-runtime", "license-server"] {
                candidates.push(parent.join(runtime_dir).join("server.js"));
                for resources_dir in ["Resources", "resources"] {
                    candidates.push(
                        parent
                            .join("..")
                            .join(resources_dir)
                            .join(runtime_dir)
                            .join("server.js"),
                    );
                }
            }
        }
    }
    candidates
}

pub(crate) fn worker_binary_candidates() -> Vec<PathBuf> {
    let binary_name = if cfg!(windows) {
        "panoon-worker.exe"
    } else {
        "panoon-worker"
    };
    let mut candidates = Vec::new();
    if let Ok(path) = env::var("PANOON_WORKER_BIN") {
        candidates.push(PathBuf::from(path));
    }
    if let Ok(path) = env::var("PANOON_WORKER_BINARY") {
        candidates.push(PathBuf::from(path));
    }
    if let Ok(current_exe) = env::current_exe() {
        if let Some(parent) = current_exe.parent() {
            candidates.push(parent.join(binary_name));
        }
    }
    if let Ok(current_dir) = env::current_dir() {
        candidates.push(
            current_dir
                .join("src-tauri")
                .join("target")
                .join("debug")
                .join(binary_name),
        );
        candidates.push(
            current_dir
                .join("src-tauri")
                .join("target")
                .join("release")
                .join(binary_name),
        );
        candidates.push(current_dir.join("target").join("debug").join(binary_name));
        candidates.push(current_dir.join("target").join("release").join(binary_name));
    }
    candidates
}

pub(crate) fn controller_runtime_candidates() -> Vec<PathBuf> {
    let binary_name = if cfg!(windows) {
        "panoon-service-runtime.exe"
    } else {
        "panoon-service-runtime"
    };
    let target_binary_name = if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
        "panoon-service-runtime-aarch64-apple-darwin"
    } else if cfg!(all(target_os = "macos", target_arch = "x86_64")) {
        "panoon-service-runtime-x86_64-apple-darwin"
    } else if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
        "panoon-service-runtime-x86_64-pc-windows-msvc.exe"
    } else if cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        "panoon-service-runtime-x86_64-unknown-linux-gnu"
    } else {
        binary_name
    };
    let mut candidates = Vec::new();
    if let Ok(path) = env::var("PANOON_NODE_BIN") {
        candidates.push(PathBuf::from(path));
    }
    if let Ok(current_dir) = env::current_dir() {
        candidates.push(current_dir.join("src-tauri").join("binaries").join(target_binary_name));
        candidates.push(current_dir.join("src-tauri").join("binaries").join(binary_name));
    }
    if let Ok(current_exe) = env::current_exe() {
        if let Some(parent) = current_exe.parent() {
            candidates.push(parent.join(binary_name));
        }
    }
    candidates
}

pub(crate) fn first_existing_file(candidates: Vec<PathBuf>, label: &str) -> Result<PathBuf, String> {
    candidates
        .into_iter()
        .find(|path| path.is_file())
        .ok_or_else(|| {
            format!(
                "{label} was not found. Build or install the bundled PanoOn node runtime first."
            )
        })
}

const WORKER_RUNTIME_OUTDATED: &str = "Worker 程序版本过旧，请更新或重新构建软件后重试。";
const WORKER_HELP_LIMIT: u64 = 64 * 1024;

/// Tauri may place a bundled sidecar next to a newly built desktop. Verify its
/// actual command surface before reporting a successful Worker launch.
pub(crate) async fn validate_worker_runtime(binary: &Path) -> Result<(), String> {
    let mut command = tokio::process::Command::new(binary);
    command.args(["run", "--help"]);
    probe_worker_command(command, Duration::from_secs(2)).await
}

async fn probe_worker_command(mut command: tokio::process::Command, budget: Duration) -> Result<(), String> {
    command.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true);
    configure_background_process(command.as_std_mut());
    let mut child = command.spawn().map_err(|_| "无法检查 Worker 程序，请更新或重新构建软件后重试。".to_string())?;
    let stdout = child.stdout.take().ok_or("无法读取 Worker 程序版本信息。")?;
    let result = tokio::time::timeout(budget, async {
        let mut bytes = Vec::new();
        stdout.take(WORKER_HELP_LIMIT + 1).read_to_end(&mut bytes).await
            .map_err(|_| "无法读取 Worker 程序版本信息。".to_string())?;
        if bytes.len() as u64 > WORKER_HELP_LIMIT {
            return Err("Worker 启动检查输出超出限制，请更新或重新构建软件后重试。".to_string());
        }
        let status = child.wait().await.map_err(|_| "无法确认 Worker 程序版本。".to_string())?;
        if !status.success() { return Err(WORKER_RUNTIME_OUTDATED.to_string()); }
        let help = std::str::from_utf8(&bytes).map_err(|_| WORKER_RUNTIME_OUTDATED.to_string())?;
        let supported = ["--node-id", "--status-file", "--controller-id", "--stop-file"].iter()
            .all(|required| help.split_whitespace().any(|token| token == *required));
        if !supported { return Err(WORKER_RUNTIME_OUTDATED.to_string()); }
        Ok(())
    }).await.unwrap_or_else(|_| Err("Worker 启动检查超时，请更新或重新构建软件后重试。".to_string()));
    if result.is_err() {
        // This is a short-lived command parser probe, with no Worker session or
        // task. Reap it on every bounded-output or timeout failure.
        let _ = child.kill().await;
        let _ = child.wait().await;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worker_probe_fixture() {
        let Ok(mode) = std::env::var("PANOON_WORKER_PROBE_FIXTURE") else { return; };
        match mode.as_str() {
            "supported" => println!("--node-id <ID> --status-file <FILE> --controller-id <ID> --stop-file <FILE>"),
            "old" => println!("--server <URL> --pairing-code <CODE> --workers <COUNT>"),
            "flood" => {
                use std::io::Write;
                std::io::stdout().write_all(&vec![b'x'; WORKER_HELP_LIMIT as usize + 1]).unwrap();
            },
            "hang" => std::thread::sleep(Duration::from_secs(30)),
            _ => panic!("unknown Worker probe fixture"),
        }
    }

    fn fixture_command(mode: &str) -> tokio::process::Command {
        let mut command = tokio::process::Command::new(std::env::current_exe().unwrap());
        command.args(["--exact", "runtime::sidecars::tests::worker_probe_fixture", "--nocapture"])
            .env("PANOON_WORKER_PROBE_FIXTURE", mode);
        command
    }

    #[tokio::test]
    async fn worker_probe_accepts_current_parameters_and_explains_old_sidecars() {
        probe_worker_command(fixture_command("supported"), Duration::from_secs(2)).await.unwrap();
        let error = probe_worker_command(fixture_command("old"), Duration::from_secs(2)).await.unwrap_err();
        assert_eq!(error, WORKER_RUNTIME_OUTDATED);
    }

    #[tokio::test]
    async fn worker_probe_bounds_output() {
        let error = probe_worker_command(fixture_command("flood"), Duration::from_secs(2)).await.unwrap_err();
        assert!(error.contains("输出超出限制"));
    }

    #[tokio::test]
    async fn worker_probe_kills_and_reaps_a_hung_version_check() {
        let started = std::time::Instant::now();
        let error = probe_worker_command(fixture_command("hang"), Duration::from_millis(150)).await.unwrap_err();
        assert!(error.contains("超时"));
        assert!(started.elapsed() < Duration::from_secs(3));
    }
}
