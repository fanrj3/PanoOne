//! Cross-platform configuration and history persistence for the CLI tools.
//!
//! Location (via the `directories` crate):
//! - Linux: `~/.config/panoon/config.json`
//! - Windows: `%APPDATA%\panoon\config.json`
//! - macOS: `~/Library/Application Support/panoon/config.json`
//!
//! Tests and one-off tooling can override the location with
//! `PANOON_CLI_CONFIG=/path/to/config.json`.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::service::DEFAULT_SERVER_URL;

pub const MAX_HISTORY_ENTRIES: usize = 50;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub kind: String, // "download" | "area" | "distributed"
    pub id: String,
    pub command: String,
    pub state: String,
    pub started_at_millis: i64,
    pub finished_at_millis: Option<i64>,
    pub output_dir: Option<String>,
    pub summary: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CliConfig {
    pub server_url: String,
    pub pairing_code: String,
    #[serde(default)]
    pub terminal_ui: TerminalUiConfig,
    pub history: Vec<HistoryEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TerminalUiConfig {
    pub proxy_port: Option<u16>,
    pub panoid_file: String,
    pub output_dir: String,
    pub profile: String,
    pub worker_count: u32,
    pub public_server_url: String,
    pub worker_name: String,
    pub worker_spec: String,
}

impl Default for TerminalUiConfig {
    fn default() -> Self {
        Self {
            proxy_port: None,
            panoid_file: String::new(),
            output_dir: String::new(),
            profile: "balanced".to_string(),
            worker_count: 8,
            public_server_url: String::new(),
            worker_name: String::new(),
            worker_spec: String::new(),
        }
    }
}

impl Default for CliConfig {
    fn default() -> Self {
        Self {
            server_url: std::env::var("PANOON_SERVICE_URL")
                .unwrap_or_else(|_| DEFAULT_SERVER_URL.to_string()),
            pairing_code: String::new(),
            terminal_ui: TerminalUiConfig::default(),
            history: Vec::new(),
        }
    }
}

/// Resolve the CLI config file path, honoring `PANOON_CLI_CONFIG` override.
pub fn config_path() -> anyhow::Result<PathBuf> {
    if let Ok(override_path) = std::env::var("PANOON_CLI_CONFIG") {
        let path = PathBuf::from(override_path);
        if path.file_name().is_none() {
            anyhow::bail!("PANOON_CLI_CONFIG must point to a file, not a directory");
        }
        return Ok(path);
    }
    let dirs = directories::ProjectDirs::from("", "", "panoon")
        .ok_or_else(|| anyhow::anyhow!("Could not determine a configuration directory"))?;
    Ok(dirs.config_dir().join("config.json"))
}

/// Load the config, returning defaults when the file does not exist yet.
pub fn load() -> anyhow::Result<CliConfig> {
    let path = config_path()?;
    if !path.exists() {
        return Ok(CliConfig::default());
    }
    let text = std::fs::read_to_string(&path)?;
    let config: CliConfig = serde_json::from_str(&text)?;
    Ok(config)
}

/// Persist the config to disk, creating parent directories as needed.
pub fn save(config: &CliConfig) -> anyhow::Result<()> {
    let path = config_path()?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_vec_pretty(config)?;
    std::fs::write(&path, json)?;
    Ok(())
}

/// Prepend a history entry and trim the newest `MAX_HISTORY_ENTRIES` records.
pub fn record_history(config: &mut CliConfig, entry: HistoryEntry) {
    config.history.insert(0, entry);
    config.history.truncate(MAX_HISTORY_ENTRIES);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    // The tests share the PANOON_CLI_CONFIG process variable, so they must not
    // run in parallel with each other.
    static CONFIG_TEST_LOCK: Mutex<()> = Mutex::new(());

    fn with_isolated_config<T>(run: impl FnOnce() -> T) -> T {
        let _guard = CONFIG_TEST_LOCK.lock().unwrap();
        let template = std::env::temp_dir().join(format!(
            "panoon-cli-config-test-{}-{}.json",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|value| value.as_nanos())
                .unwrap_or_default()
        ));
        let _ = std::fs::remove_file(&template);
        std::env::set_var("PANOON_CLI_CONFIG", &template);
        let result = run();
        let _ = std::fs::remove_file(&template);
        std::env::remove_var("PANOON_CLI_CONFIG");
        result
    }

    #[test]
    fn defaults_round_trip_and_persist() {
        with_isolated_config(|| {
            let mut config = load().unwrap();
            config.server_url = "http://10.0.0.5:8787".to_string();
            config.pairing_code = "abc-123".to_string();
            config.terminal_ui.proxy_port = Some(7890);
            config.terminal_ui.panoid_file = "/data/user/panoids.txt".to_string();
            record_history(
                &mut config,
                HistoryEntry {
                    kind: "download".to_string(),
                    id: "d1".to_string(),
                    command: "download".to_string(),
                    state: "completed".to_string(),
                    started_at_millis: 1,
                    finished_at_millis: Some(2),
                    output_dir: Some("D:/out".to_string()),
                    summary: Some("success=1".to_string()),
                },
            );
            save(&config).unwrap();
            let loaded = load().unwrap();
            assert_eq!(loaded.server_url, "http://10.0.0.5:8787");
            assert_eq!(loaded.pairing_code, "abc-123");
            assert_eq!(loaded.terminal_ui.proxy_port, Some(7890));
            assert_eq!(loaded.terminal_ui.panoid_file, "/data/user/panoids.txt");
            assert_eq!(loaded.history.len(), 1);
            assert_eq!(loaded.history[0].kind, "download");
        });
    }

    #[test]
    fn history_is_bounded() {
        with_isolated_config(|| {
            let mut config = load().unwrap();
            for index in 0..(MAX_HISTORY_ENTRIES + 10) {
                record_history(
                    &mut config,
                    HistoryEntry {
                        kind: "area".to_string(),
                        id: format!("a{index}"),
                        command: "area-start".to_string(),
                        state: "completed".to_string(),
                        started_at_millis: index as i64,
                        finished_at_millis: None,
                        output_dir: None,
                        summary: None,
                    },
                );
            }
            assert_eq!(config.history.len(), MAX_HISTORY_ENTRIES);
            assert_eq!(
                config.history[0].id,
                format!("a{}", MAX_HISTORY_ENTRIES + 9)
            );
        });
    }

    #[test]
    fn legacy_config_without_terminal_ui_uses_safe_defaults() {
        with_isolated_config(|| {
            let path = config_path().unwrap();
            std::fs::write(
                &path,
                r#"{"serverUrl":"http://127.0.0.1:8787","pairingCode":"","history":[]}"#,
            )
            .unwrap();
            let loaded = load().unwrap();
            assert_eq!(loaded.terminal_ui.proxy_port, None);
            assert_eq!(loaded.terminal_ui.profile, "balanced");
            assert_eq!(loaded.terminal_ui.worker_count, 8);
        });
    }

    #[test]
    fn terminal_ui_written_by_the_curses_tui_loads_without_last_job_id() {
        with_isolated_config(|| {
            let path = config_path().unwrap();
            // The curses TUI owns terminalUi and no longer writes lastJobId; a
            // missing field must not stop the CLI from saving run history.
            std::fs::write(
                &path,
                r#"{"serverUrl":"http://127.0.0.1:8787","pairingCode":"PAIR","history":[],
                   "terminalUi":{"proxyPort":7717,"panoidFile":"/tmp/ids.txt","outputDir":"/tmp/out",
                   "profile":"balanced","workerCount":48,"publicServerUrl":"","workerName":"w","workerSpec":""}}"#,
            )
            .unwrap();
            let mut loaded = load().unwrap();
            assert_eq!(loaded.terminal_ui.proxy_port, Some(7717));
            assert_eq!(loaded.terminal_ui.worker_count, 48);
            record_history(
                &mut loaded,
                HistoryEntry {
                    kind: "download".to_string(),
                    id: "tui".to_string(),
                    command: "download".to_string(),
                    state: "completed".to_string(),
                    started_at_millis: 1,
                    finished_at_millis: Some(2),
                    output_dir: Some("/tmp/out".to_string()),
                    summary: Some("success=3 failed=0 exists=0".to_string()),
                },
            );
            save(&loaded).unwrap();
            let reloaded = load().unwrap();
            assert_eq!(reloaded.history.len(), 1, "history must survive a TUI-written config");
            let stored = std::fs::read_to_string(&path).unwrap();
            assert!(!stored.contains("lastJobId"), "the retired field must not come back on save");
        });
    }
}
