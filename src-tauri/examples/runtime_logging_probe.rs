use std::{path::PathBuf, time::{Duration, Instant}};
use anyhow::{Context, Result};
use std::io::Write;
use serde_json::json;

fn main() -> Result<()> {
    let mut args = std::env::args().skip(1);
    let mode = args.next().context("需要检查模式")?;
    let root = PathBuf::from(args.next().context("需要诊断目录")?);
    std::env::set_var("PANOON_DIAGNOSTICS_DIR", &root);
    if matches!(mode.as_str(), "rotate" | "capacity-source") {
        std::fs::create_dir_all(&root)?;
        let settings = panoon_lib::observability::settings::LoggingSettings { level: "debug".into(),
            debug_expires_at_millis: chrono::Utc::now().timestamp_millis() + 1800000, ..Default::default() };
        if !root.join("settings.json").is_file() { settings.save(&root)?; }
    }
    let logger = panoon_lib::observability::initialize("cli")?;
    match mode.as_str() {
        "snapshot-contention" => {
            let guard = panoon_lib::observability::writer::DirectoryLock::acquire_with_timeout(
                logger.writer.directory.join("snapshot.guard"), Duration::from_secs(30))?;
            let holder = std::thread::spawn(move || { std::thread::sleep(Duration::from_secs(12)); drop(guard); });
            logger.record("info", "operation.started", "同步确认检查", json!({"action": "snapshot-contention"}), json!({}), None)?;
            logger.flush()?;
            holder.join().map_err(|_| anyhow::anyhow!("文件锁检查线程异常结束"))?;
            println!("{}", panoon_lib::observability::export::create_report(&root, &logger.identity, json!({}), Default::default())?);
        }
        "normal" => {
            logger.record("info", "operation.started", "执行文件检查", json!({"action": "probe", "count": 1}), json!({}), None)?;
            logger.flush()?;
            println!("{}", panoon_lib::observability::export::create_report(&root, &logger.identity, json!({}), Default::default())?);
        }
        "capacity-source" => {
            for index in 0..10_000 {
                logger.record("info", "operation.progress", "容量检查事件", json!({"count": index, "summary": "x".repeat(8000)}), json!({}), None)?;
            }
            logger.flush()?;
            logger.close()?;
            println!("{}", json!({"ready": true, "identity": logger.identity, "status": logger.status()?}));
            std::io::stdout().flush()?;
            let mut line = String::new();
            std::io::stdin().read_line(&mut line)?;
            return Ok(());
        }
        "error" => {
            let error = std::fs::read(root.join("missing-input.json")).unwrap_err();
            let original = panoon_lib::observability::event::normalize_std_error(&error, "FILE_READ_FAILED", "probe");
            anyhow::ensure!(original["name"] == "IoError" && original["details"]["systemCode"].is_number(), "文件错误缺少原始系统错误代码");
            logger.record("error", "file.read.failed", "读取文件失败", json!({"fileKind": "json"}), json!({}),
                Some(panoon_lib::observability::event::normalize_error(&anyhow::Error::new(error).context("读取检查输入失败"), "FILE_READ_FAILED", "probe")))?;
            let deadline = Instant::now() + Duration::from_secs(120);
            while panoon_lib::observability::export::list_reports(&root, 0, 25)?["total"] == 0 {
                anyhow::ensure!(Instant::now() < deadline, "错误报告生成超过 120 秒");
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        "legacy" => {
            use panoon_lib::diagnostics::{DiagnosticsApp, DiagnosticsBundle, DiagnosticsEnvironment, DiagnosticsExportPayload};
            let directory = root.join("legacy"); std::fs::create_dir_all(&directory)?;
            let path = directory.join(format!("panoon-diagnostics-{}.json", uuid::Uuid::new_v4()));
            let payload = DiagnosticsExportPayload { bundle: DiagnosticsBundle::empty(chrono::Utc::now().to_rfc3339(),
                DiagnosticsApp { name: "PanoOn".into(), version: env!("CARGO_PKG_VERSION").into(), build_id: logger.identity.build_id.clone() },
                DiagnosticsEnvironment { os: std::env::consts::OS.into(), arch: std::env::consts::ARCH.into(), family: std::env::consts::FAMILY.into(),
                    cpu_count: std::thread::available_parallelism().ok().map(usize::from), memory_bytes: None, locale: std::env::var("LANG").ok() }), ui_context: json!({}) };
            let original = serde_json::to_vec(&payload)?; std::fs::write(&path, &original)?;
            panoon_lib::observability::export::register_legacy_reports(&root, &directory)?;
            let reports = panoon_lib::observability::export::list_reports(&root, 0, 100)?;
            let report = reports["reports"].as_array().unwrap().iter().find(|item| item["source"] == "legacy").context("历史报告未登记")?;
            let id = report["reportId"].as_str().context("历史报告缺少标识")?;
            anyhow::ensure!(panoon_lib::observability::export::report_details(&root, id)?["schemaVersion"] == 1, "历史报告版本读取失败");
            anyhow::ensure!(std::fs::read(panoon_lib::observability::export::report_path(&root, id)?)? == original, "历史报告内容发生变化");
            println!("{}", reports);
        }
        "panic" => panic!("运行日志检查产生的 Rust panic"),
        "caught-panic" => {
            for _ in 0..2 {
                let result = std::panic::catch_unwind(|| panic!("运行日志检查产生的可捕获 Rust panic"));
                anyhow::ensure!(result.is_err(), "panic 没有沿 Rust 错误传播路径返回");
            }
            let mut count = 0;
            for record in panoon_lib::observability::jsonl::Records::open(&logger.writer.directory.join("panic.jsonl"))? {
                let event = record?.value.context("panic 记录无效")?;
                logger.record("error", "operation.failed", "操作产生 panic", json!({"outcome": "failed"}), event["context"].clone(), Some(event["error"].clone()))?;
                count += 1;
            }
            anyhow::ensure!(count == 2, "panic 紧急记录数量不一致");
        }
        "permissions" => {
            println!("{}", json!({"ready": true})); std::io::stdout().flush()?;
            let mut line = String::new(); std::io::stdin().read_line(&mut line)?;
            logger.record("info", "operation.started", "目录写入权限检查", json!({}), json!({}), None)?;
            logger.flush()?;
            anyhow::bail!("目录禁止写入后，日志仍然确认保存成功");
        },
        "lock-hold" | "lock-check" => {
            let guard = panoon_lib::observability::writer::DirectoryLock::try_acquire(root.join("probe.guard"))?;
            println!("{}", json!({"acquired": guard.is_some()})); std::io::stdout().flush()?;
            if mode == "lock-hold" && guard.is_some() { loop { std::thread::sleep(Duration::from_secs(1)); } }
        },
        "wait" => {
            logger.flush()?;
            std::fs::write(root.join("probe-ready.json"), b"{}")?;
            loop { logger.flush()?; std::thread::sleep(Duration::from_millis(100)); }
        },
        "maintenance-contention" => {
            let deadline = Instant::now() + Duration::from_secs(60);
            let mut count = 0;
            while !root.join("contention-stop").exists() {
                anyhow::ensure!(Instant::now() < deadline, "并发日志检查超过允许时间");
                count += 1;
                logger.record("info", "operation.progress", "并发日志保存检查", json!({"count": count, "action": "contention-rust"}), json!({}), None)?;
                logger.flush()?;
                panoon_lib::observability::writer::atomic_json(&root.join("progress-rust.json"), &json!({"count": count, "identity": logger.identity}))?;
                std::thread::sleep(Duration::from_millis(80));
            }
            println!("{}", panoon_lib::observability::export::create_report(&root, &logger.identity, json!({}), Default::default())?);
        },
        "rotate" => {
          for index in 0..3000 {
            logger.record("info", "operation.progress", "日志轮换检查", json!({"summary": "x".repeat(8000), "count": index}), json!({}), None)?;
          }
          logger.flush()?;
          anyhow::ensure!(logger.writer.directory.join("events.jsonl.1").is_file(), "没有生成轮换文件");
          println!("{}", panoon_lib::observability::export::create_report(&root, &logger.identity, json!({}), Default::default())?);
        },
        _ => anyhow::bail!("检查模式无效"),
    }
    logger.close()?;
    for entry in std::fs::read_dir(root.join("incidents"))? {
        let path = entry?.path();
        if path.extension().is_some_and(|extension| extension == "json") {
            let incident: serde_json::Value = serde_json::from_reader(std::fs::File::open(path)?)?;
            anyhow::ensure!(incident["state"] == "ready" && incident["exportError"].is_null(), "关闭后仍有未完成或生成失败的错误报告");
        }
    }
    Ok(())
}
