use std::time::Instant;
use anyhow::{Context, Result};
use serde_json::{json, Value};
use uuid::Uuid;

tokio::task_local! {
    static TRANSFER_BYTES: std::sync::Arc<std::sync::atomic::AtomicU64>;
}

/// Count source response bytes for a particular Worker task. Futures polled by
/// the task (including concurrent tile requests) inherit this scope; unrelated
/// metadata requests and LAN probes do not inflate download traffic.
pub async fn with_transfer_counter<F: std::future::Future>(counter: std::sync::Arc<std::sync::atomic::AtomicU64>, future: F) -> F::Output {
    TRANSFER_BYTES.scope(counter, future).await
}

pub struct RequestLog {
    logger: std::sync::Arc<super::RuntimeLogger>, context: Value, data: Value, started: Instant, completed: bool,
}
impl RequestLog {
    pub fn start(endpoint: &str, method: &str, attempt: u32) -> Result<Self> {
        let logger = super::global()?;
        let mut context = super::context::current();
        context["requestId"] = json!(Uuid::new_v4().to_string());
        let data = json!({"endpointName": endpoint, "method": method, "attempt": attempt});
        logger.record("info", "network.request.started", "网络请求开始", data.clone(), context.clone(), None)?;
        Ok(Self { logger, context, data, started: Instant::now(), completed: false })
    }
    pub fn finish(&mut self, status: Option<u16>, bytes: usize, error: Option<&anyhow::Error>) -> Result<()> {
        self.completed = true;
        self.data["statusCode"] = json!(status);
        self.data["bytesRead"] = json!(bytes);
        self.data["durationMs"] = json!(self.started.elapsed().as_millis());
        self.data["outcome"] = json!(if error.is_some() {"failed"} else if status.is_some_and(|status| status >= 400) {"httpError"} else {"completed"});
        self.logger.record(if error.is_some() || status.is_some_and(|status| status >= 400) {"warn"} else {"info"},
            if error.is_some() {"network.request.failed"} else {"network.request.finished"}, "网络请求结束", self.data.clone(), self.context.clone(),
            error.map(|error| super::event::normalize_error(error, "NETWORK_REQUEST_FAILED", "network")))?;
        Ok(())
    }
    pub fn headers(&self, mut request: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        for (key, header) in [("traceId", "X-PanoOn-Trace-Id"), ("operationId", "X-PanoOn-Operation-Id")] {
            if let Some(value) = self.context[key].as_str().filter(|value| Uuid::parse_str(value).is_ok()) { request = request.header(header, value); }
        }
        request.header("X-PanoOn-Origin-Run-Id", &self.logger.identity.run_id)
            .header("X-PanoOn-Request-Id", self.context["requestId"].as_str().unwrap())
    }
}
impl Drop for RequestLog {
    fn drop(&mut self) {
        if !self.completed {
            self.data["outcome"] = json!("cancelled");
            self.data["durationMs"] = json!(self.started.elapsed().as_millis());
            self.logger.record("info", "network.request.finished", "网络请求取消", self.data.clone(), self.context.clone(), None).expect("无法保存请求取消状态");
        }
    }
}

/// Sends a request, through the test fixture server when one is configured
/// (`network::fixture_url`; only builds with the `test-fixtures` feature).
async fn send(request: reqwest::RequestBuilder) -> reqwest::Result<reqwest::Response> {
    let (client, request) = request.build_split();
    let mut request = request?;
    if let Some(url) = crate::network::fixture_url(request.url()) { *request.url_mut() = url; }
    client.execute(request).await
}

pub async fn request_bytes(request: reqwest::RequestBuilder, endpoint: &str, attempt: u32) -> Result<(reqwest::StatusCode, Vec<u8>)> {
    let mut log = RequestLog::start(endpoint, "GET", attempt)?;
    let result: Result<_> = async {
        let mut response = send(request).await?;
        let status = response.status();
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            let _ = TRANSFER_BYTES.try_with(|counter| counter.fetch_add(chunk.len() as u64, std::sync::atomic::Ordering::Relaxed));
            bytes.extend_from_slice(&chunk);
        }
        Ok((status, bytes))
    }.await;
    match result {
        Ok((status, bytes)) => { log.finish(Some(status.as_u16()), bytes.len(), None)?; Ok((status, bytes)) }
        Err(error) => { log.finish(None, 0, Some(&error))?; Err(error) }
    }
}

pub async fn request_json(request: reqwest::RequestBuilder, endpoint: &str, method: &str, attempt: u32, propagate: bool) -> Result<(reqwest::StatusCode, Value)> {
    let mut log = RequestLog::start(endpoint, method, attempt)?;
    let request = if propagate { log.headers(request) } else { request };
    let mut status = None;
    let mut read = 0;
    let result: Result<_> = async {
        let response = send(request).await?;
        status = Some(response.status());
        let bytes = response.bytes().await?;
        read = bytes.len();
        serde_json::from_slice(&bytes).context("网络响应 JSON 无效")
    }.await;
    match result {
        Ok(value) => { log.finish(status.map(|status| status.as_u16()), read, None)?; Ok((status.unwrap(), value)) }
        Err(error) => { log.finish(status.map(|status| status.as_u16()), read, Some(&error))?; Err(error) }
    }
}
