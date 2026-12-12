#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]

use clap::Parser;
use std::path::PathBuf;

#[derive(Parser)]
struct Arguments {
    #[arg(long, required_unless_present = "diagnostics_dir", conflicts_with = "diagnostics_dir")]
    install_dir: Option<PathBuf>,
    #[arg(long)]
    diagnostics_dir: Option<PathBuf>,
    #[arg(value_parser = ["prepare", "finish", "check", "secure-diagnostics", "check-diagnostics"])]
    action: String,
}

fn main() {
    let arguments = Arguments::parse();
    if let Some(path) = arguments.diagnostics_dir {
        let result = if !path.is_absolute() || !path.is_dir() {
            Err(anyhow::anyhow!("诊断目录必须是已经存在的绝对目录"))
        } else {
            match arguments.action.as_str() {
                "secure-diagnostics" => panoon_lib::observability::security::secure_directory(&path),
                "check-diagnostics" => panoon_lib::observability::security::verify_directory(&path),
                _ => Err(anyhow::anyhow!("诊断目录操作无效")),
            }
        };
        if let Err(error) = result { eprintln!("{error:#}"); std::process::exit(1); }
        return;
    }
    let install_dir = arguments.install_dir.expect("维护操作需要安装目录");
    // Maintenance runs while the installer or uninstaller is replacing files and
    // often while the desktop app still holds the diagnostics locks. Logging is
    // best-effort here: a failed log flush must never turn a successful
    // stop/restore action into an installer failure.
    let logger = panoon_lib::observability::initialize("maintenance").ok();
    match panoon_lib::run_maintenance(&install_dir, &arguments.action) {
        Ok(count) => {
            if let Some(logger) = logger {
                if let Err(error) = logger.close() { eprintln!("维护日志关闭失败：{error}"); }
            }
            println!("{count}");
        }
        Err(error) => {
            let result: anyhow::Result<()> = Err(anyhow::anyhow!(error));
            let error = panoon_lib::observability::observe("maintenance", serde_json::json!({}), result).unwrap_err();
            if let Some(logger) = logger { let _ = logger.close(); }
            eprintln!("{error}"); std::process::exit(1);
        }
    }
}
