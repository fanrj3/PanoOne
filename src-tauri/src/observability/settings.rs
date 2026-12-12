use std::{fs::File, path::Path};
use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoggingSettings {
    pub level: String,
    pub log_retention_days: u32,
    pub log_budget_bytes: u64,
    pub report_retention_days: u32,
    pub report_budget_bytes: u64,
    pub report_limit: usize,
    #[serde(default)]
    pub debug_expires_at_millis: i64,
}
impl Default for LoggingSettings {
    fn default() -> Self { Self { level: "info".into(), log_retention_days: 7, log_budget_bytes: 64 * 1024 * 1024,
        report_retention_days: 7, report_budget_bytes: 32 * 1024 * 1024, report_limit: 20, debug_expires_at_millis: 0 } }
}
impl LoggingSettings {
    pub fn validate(&self) -> Result<()> {
        if !["info", "debug"].contains(&self.level.as_str()) || !(1..=365).contains(&self.log_retention_days)
            || !(1..=365).contains(&self.report_retention_days) || !(16 * 1024 * 1024..=16 * 1024 * 1024 * 1024).contains(&self.log_budget_bytes)
            || !(8 * 1024 * 1024..=4 * 1024 * 1024 * 1024).contains(&self.report_budget_bytes) || !(1..=1000).contains(&self.report_limit)
            || self.debug_expires_at_millis < 0 {
            bail!("日志设置超出允许范围");
        }
        Ok(())
    }
    pub fn load(root: &Path) -> Result<Self> {
        let path = root.join("settings.json");
        let mut value: Self = if path.exists() { serde_json::from_reader(File::open(&path)?)? } else { Self::default() };
        value.validate()?;
        if value.level == "debug" {
            if value.debug_expires_at_millis == 0 {
                let modified: chrono::DateTime<chrono::Utc> = path.metadata()?.modified()?.into();
                value.debug_expires_at_millis = modified.timestamp_millis() + 30 * 60 * 1000;
            }
            if chrono::Utc::now().timestamp_millis() >= value.debug_expires_at_millis { value.level = "info".into(); }
        }
        Ok(value)
    }
    pub fn save(&self, root: &Path) -> Result<()> {
        self.validate()?;
        super::writer::atomic_json(&root.join("settings.json"), &serde_json::to_value(self)?)
    }
}
