//! Launcher for the headless Linux curses UI.
//!
//! The terminal UI intentionally uses Python's standard-library `curses`, the
//! same low-dependency approach used by TensorMesh on the school server. The
//! Python source is embedded in the `panoon` binary and materialized into the
//! current user's config directory at runtime, so Linux release archives still
//! ship a single self-contained launcher executable.

use std::{
    env, fs,
    path::{Path, PathBuf},
    process::Command,
};

const CURSES_SOURCE: &str = include_str!("panoon_curses.py");
const LOGGING_MODULES: [(&str, &str); 3] = [
    ("runtime_logging.py", include_str!("../../mapillary-runtime/runtime_logging.py")),
    ("runtime_log_writer.py", include_str!("../../mapillary-runtime/runtime_log_writer.py")),
    ("runtime_reports.py", include_str!("../../mapillary-runtime/runtime_reports.py")),
];

pub fn run() -> anyhow::Result<()> {
    let logger = crate::observability::initialize("terminal")?;
    let script = materialize_script()?;
    let binary_dir = env::current_exe()?
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    let forwarded = env::args().skip(1).collect::<Vec<_>>();
    let mut failures = Vec::new();

    for python in python_candidates() {
        let mut command = Command::new(&python);
        command
            .envs(logger.child_environment())
            .arg("-S")
            .arg(&script)
            .args(&forwarded)
            .env("PANOON_BIN_DIR", &binary_dir);
        match command.status() {
            Ok(status) if status.success() => { logger.close()?; return Ok(()); }
            Ok(status) => anyhow::bail!(
                "PanoOn terminal UI exited with status {}",
                status
                    .code()
                    .map_or_else(|| "signal".to_string(), |code| code.to_string())
            ),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                failures.push(format!("{}: not found", python.to_string_lossy()));
            }
            Err(error) => {
                failures.push(format!("{}: {error}", python.to_string_lossy()));
            }
        }
    }

    anyhow::bail!(
        "PanoOn terminal UI requires Python 3 with curses support ({})",
        failures.join(", ")
    )
}

fn materialize_script() -> anyhow::Result<PathBuf> {
    if let Ok(override_path) = env::var("PANOON_TUI_SCRIPT") {
        let path = PathBuf::from(override_path);
        if !path.is_file() {
            anyhow::bail!("PANOON_TUI_SCRIPT does not point to a file");
        }
        return Ok(path);
    }

    let config_file = crate::cli_config::config_path()?;
    let root = config_file.parent().ok_or_else(|| anyhow::anyhow!("终端配置缺少父目录"))?.to_path_buf();
    fs::create_dir_all(&root)?;
    for (name, source) in LOGGING_MODULES {
        let path = root.join(name);
        if !path.is_file() || fs::read_to_string(&path)? != source { fs::write(path, source)?; }
    }
    let script = root.join(format!("panoon-curses-{}.py", env!("CARGO_PKG_VERSION")));
    let current = fs::read_to_string(&script).ok();
    if current.as_deref() != Some(CURSES_SOURCE) {
        let temporary = root.join(format!(
            ".panoon-curses-{}-{}.tmp",
            env!("CARGO_PKG_VERSION"),
            std::process::id()
        ));
        fs::write(&temporary, CURSES_SOURCE.as_bytes())?;
        if script.exists() {
            fs::remove_file(&script)?;
        }
        fs::rename(temporary, &script)?;
    }
    Ok(script)
}

fn python_candidates() -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(value) = env::var("PANOON_PYTHON") {
        if !value.trim().is_empty() {
            candidates.push(PathBuf::from(value));
        }
    }
    candidates.push(PathBuf::from("/usr/bin/python3"));
    candidates.push(PathBuf::from("python3"));
    if cfg!(windows) {
        candidates.push(PathBuf::from("python"));
    }
    candidates
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_ui_contains_background_and_restore_contracts() {
        assert!(CURSES_SOURCE.contains("tmux"));
        assert!(CURSES_SOURCE.contains("proxyPort"));
        assert!(CURSES_SOURCE.contains("create_distributed_job"));
        assert!(CURSES_SOURCE.contains("start_local_download"));
        assert!(CURSES_SOURCE.contains("stop_local_download"));
        assert!(CURSES_SOURCE.contains("/v1/distributed/jobs?limit=50"));
        assert!(CURSES_SOURCE.contains("AVERAGE_IMAGE_MEGABYTES = 0.53"));
        assert!(CURSES_SOURCE.contains("def format_eta("));
        assert!(CURSES_SOURCE.contains("class SpeedTracker"));
        assert!(CURSES_SOURCE.contains("def carry_last_snapshot("));
        assert!(CURSES_SOURCE.contains("总进度"));
        assert!(CURSES_SOURCE.contains("预计剩余"));
        assert!(!CURSES_SOURCE.contains("lastJobId"));
        assert!(CURSES_SOURCE.contains("--self-test"));
    }
}
