use std::{env, path::PathBuf};
use anyhow::{bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

tokio::task_local! { static OPERATION_CONTEXT: Value; }
std::thread_local! { static SYNC_CONTEXT: std::cell::RefCell<Value> = std::cell::RefCell::new(serde_json::json!({})); }
pub fn current() -> Value { OPERATION_CONTEXT.try_with(Clone::clone).unwrap_or_else(|_| SYNC_CONTEXT.with(|value| value.borrow().clone())) }
pub async fn scope<T>(context: Value, future: impl std::future::Future<Output = T>) -> T { OPERATION_CONTEXT.scope(context, future).await }
pub struct ContextGuard(Value);
pub fn enter(context: Value) -> Result<ContextGuard> {
    validate_context(&context)?;
    Ok(ContextGuard(SYNC_CONTEXT.with(|value| value.replace(context))))
}
impl Drop for ContextGuard {
    fn drop(&mut self) { SYNC_CONTEXT.with(|value| { value.replace(self.0.clone()); }); }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Identity {
    pub host_id: String,
    pub run_id: String,
    pub process_instance_id: String,
    pub parent_process_instance_id: Option<String>,
    pub pid: u32,
    pub component: String,
    pub version: String,
    pub build_id: String,
    pub started_at: String,
    pub lease_protocol: String,
}

pub fn diagnostics_dir() -> Result<PathBuf> {
    if let Some(value) = env::var_os("PANOON_DIAGNOSTICS_DIR") {
        let path = PathBuf::from(value);
        if !path.is_absolute() { bail!("PANOON_DIAGNOSTICS_DIR 必须为绝对路径"); }
        return Ok(path);
    }
    let base = directories::BaseDirs::new().context("无法取得用户数据目录")?;
    Ok(base.data_local_dir().join("PanoOn").join("diagnostics"))
}

pub fn inherited_uuid(name: &str) -> Result<Option<String>> {
    env::var(name).ok().map(|value| Uuid::parse_str(&value)
        .with_context(|| format!("{name} 必须为 UUID")).map(|id| id.to_string())).transpose()
}

pub fn validate_context(context: &Value) -> Result<()> {
    let object = context.as_object().context("日志关联信息必须为对象")?;
    for (key, value) in object {
        if !["originRunId", "traceId", "operationId", "parentOperationId", "requestId", "collectionRequestId", "sessionId", "batchId", "jobId", "executionId", "taskId", "workerId", "windowId"].contains(&key.as_str()) {
            bail!("日志关联字段未登记：{key}");
        }
        let text = value.as_str().context("日志关联标识必须为字符串")?;
        if text.is_empty() || text.len() > 256 { bail!("日志关联标识长度无效：{key}"); }
        if ["originRunId", "traceId", "requestId"].contains(&key.as_str()) { Uuid::parse_str(text)?; }
    }
    Ok(())
}
