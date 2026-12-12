use anyhow::{anyhow, ensure, Context, Result};
use clap::Subcommand;
use panoon_lib::core::parse_mapillary_structured_ids;
use panoon_lib::kernel_api::KernelClient;
use serde_json::{json, Value};
use std::{fs, io::Read, path::PathBuf, time::Duration};

const ID_LIST_BYTES: u64 = 64 * 1024;
const MAX_LOOKUP_IDS: usize = 500;

#[derive(Subcommand)]
pub enum AcquisitionCommands {
    /// 按来源 ID 查找影像，并将记录导入已有项目。
    ImportIds {
        workspace: PathBuf,
        #[arg(long)]
        source: String,
        /// 可重复使用，也可传逗号分隔的 ID。
        #[arg(long = "id", value_delimiter = ',', required_unless_present = "file")]
        ids: Vec<String>,
        /// UTF-8 ID 清单。文本使用空白、逗号或分号分隔，Mapillary 也支持 CSV 和 JSON。
        #[arg(long, conflicts_with = "ids")]
        file: Option<PathBuf>,
        #[arg(long)]
        batch_name: Option<String>,
    },
    /// 从项目版本提交采集。
    Start {
        workspace: PathBuf,
        #[arg(long, default_value = "raw")]
        revision: String,
        #[arg(long = "asset", default_value = "image")]
        assets: Vec<String>,
        #[arg(long)]
        output_dir: PathBuf,
        /// 采集设置 JSON 文件，如缩放、重试次数和命名模板。
        #[arg(long)]
        settings: Option<PathBuf>,
        #[arg(long)]
        overwrite: bool,
        /// 将支持的采集计划分发给已配对的 P4 执行器。
        #[arg(long)]
        p4: bool,
        #[arg(long)]
        wait: bool,
    },
    /// 列出采集任务。
    List,
    /// 查看任务状态。
    Status { id: String },
    /// 暂停任务并保存检查点。
    Pause { id: String },
    /// 从检查点恢复任务。
    Resume { id: String },
    /// 取消任务。
    Cancel { id: String },
    /// 重试尚未成功的记录。
    Retry { id: String },
}

fn path_id(id: &str) -> Result<&str> {
    ensure!(
        !id.is_empty()
            && id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_')),
        "项目或任务 ID 无效"
    );
    Ok(id)
}

fn read_id_file(path: &std::path::Path, source: &str) -> Result<Vec<String>> {
    let mut bytes = Vec::new();
    fs::File::open(path)
        .with_context(|| format!("无法打开 ID 清单 {}", path.display()))?
        .take(ID_LIST_BYTES + 1)
        .read_to_end(&mut bytes)
        .with_context(|| format!("无法读取 ID 清单 {}", path.display()))?;
    ensure!(bytes.len() as u64 <= ID_LIST_BYTES, "ID 清单超过 64 KiB");
    let text = std::str::from_utf8(&bytes).context("ID 清单必须为 UTF-8 文本")?;
    let extension = path
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    if source == "mapillary" && matches!(extension.as_str(), "csv" | "json") {
        return parse_mapillary_structured_ids(text, &extension)
            .with_context(|| format!("无法解析 Mapillary ID 清单 {}", path.display()));
    }
    Ok(text
        .trim_start_matches('\u{feff}')
        .split(|character: char| character.is_whitespace() || matches!(character, ',' | ';'))
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
        .collect())
}

async fn wait_for_task(client: &KernelClient, id: &str) -> Result<Value> {
    let path = format!("/v2/tasks/{}", path_id(id)?);
    loop {
        let task = client.get(&path).await.map_err(|error| anyhow!(error))?;
        match task["state"].as_str() {
            Some("queued" | "running" | "pausing" | "cancelling") => {
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
            Some(_) => return Ok(task),
            None => anyhow::bail!("控制服务返回的采集任务缺少状态"),
        }
    }
}

pub async fn run(server: &str, command: &AcquisitionCommands) -> Result<()> {
    let client = KernelClient::for_cli(server).map_err(|error| anyhow!(error))?;
    let result = match command {
        AcquisitionCommands::ImportIds {
            workspace,
            source,
            ids,
            file,
            batch_name,
        } => {
            ensure!(
                !source.is_empty()
                    && source.len() <= 64
                    && source.as_bytes()[0].is_ascii_lowercase()
                    && source.bytes().all(|byte| byte.is_ascii_lowercase()
                        || byte.is_ascii_digit()
                        || matches!(byte, b'-' | b'_')),
                "来源命名空间无效"
            );
            let workspace = std::path::absolute(workspace)?;
            ensure!(
                workspace.join("session.json").is_file(),
                "指定目录缺少项目清单 session.json"
            );
            let ids = if let Some(path) = file {
                read_id_file(path, source)?
            } else {
                ids.iter()
                    .map(|id| id.trim().to_owned())
                    .collect::<Vec<_>>()
            };
            ensure!(
                (1..=MAX_LOOKUP_IDS).contains(&ids.len())
                    && ids.iter().all(|id| !id.is_empty()
                        && id.len() <= 96
                        && !id.chars().any(char::is_whitespace)),
                "请提供 1 至 500 个无空白字符的来源 ID"
            );
            client.post(&format!("/v2/sources/{source}/lookup"), &json!({
                "ids": ids, "project": { "workspaceDir": workspace, "batchName": batch_name }
            })).await.map_err(|error| anyhow!(error))?
        }
        AcquisitionCommands::Start {
            workspace,
            revision,
            assets,
            output_dir,
            settings,
            overwrite,
            p4,
            wait,
        } => {
            let workspace = std::path::absolute(workspace)?;
            let project: Value =
                serde_json::from_slice(&fs::read(workspace.join("session.json"))?)?;
            let project = path_id(project["id"].as_str().context("项目清单缺少 ID")?)?;
            let settings: Value = if let Some(path) = settings {
                serde_json::from_slice(&fs::read(path)?).context("采集设置必须是 JSON 对象")?
            } else {
                json!({})
            };
            let output_dir = std::path::absolute(output_dir)?;
            let body = json!({
                "workspaceDir": workspace,
                "revision": revision,
                "assets": assets.iter().map(|kind| json!({"kind": kind})).collect::<Vec<_>>(),
                "acquireSettings": settings,
                "output": {"directory": output_dir, "overwrite": overwrite},
                "execution": {"mode": if *p4 { "p4" } else { "local" }},
            });
            let task = client
                .post(&format!("/v2/projects/{project}/acquisitions"), &body)
                .await
                .map_err(|error| anyhow!(error))?;
            if *wait {
                wait_for_task(
                    &client,
                    task["id"].as_str().context("控制服务未返回任务 ID")?,
                )
                .await?
            } else {
                task
            }
        }
        AcquisitionCommands::List => client
            .get("/v2/tasks")
            .await
            .map_err(|error| anyhow!(error))?,
        AcquisitionCommands::Status { id } => client
            .get(&format!("/v2/tasks/{}", path_id(id)?))
            .await
            .map_err(|error| anyhow!(error))?,
        AcquisitionCommands::Pause { id }
        | AcquisitionCommands::Resume { id }
        | AcquisitionCommands::Cancel { id }
        | AcquisitionCommands::Retry { id } => {
            let action = match command {
                AcquisitionCommands::Pause { .. } => "pause",
                AcquisitionCommands::Resume { .. } => "resume",
                AcquisitionCommands::Cancel { .. } => "cancel",
                AcquisitionCommands::Retry { .. } => "retry",
                _ => unreachable!(),
            };
            client
                .post(&format!("/v2/tasks/{}/{action}", path_id(id)?), &json!({}))
                .await
                .map_err(|error| anyhow!(error))?
        }
    };
    println!("{}", serde_json::to_string_pretty(&result)?);
    if matches!(command, AcquisitionCommands::Start { wait: true, .. })
        && matches!(
            result["state"].as_str(),
            Some("failed" | "completed_with_errors" | "cancelled")
        )
    {
        anyhow::bail!("采集任务以 {} 状态结束", result["state"].as_str().unwrap());
    }
    Ok(())
}
