//! Runs plan request stages through an injected transport.

use super::transfer_plan::TransferPlan;
use super::transfer_stage::{bindings, fail, http_bindings, StageFailure, StageRequest};
use anyhow::{ensure, Context, Result};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{watch, OwnedSemaphorePermit, Semaphore};

pub struct StageResponse {
    pub status: u16,
    pub bytes: Vec<u8>,
    pub content_type: Option<String>,
    pub retry_after: Option<Duration>,
}

#[derive(Clone, Copy, Debug)]
pub enum TransportFailure {
    Network,
    Timeout,
    Forbidden,
    ResponseTooLarge,
}

impl TransportFailure {
    pub(super) fn classify(self) -> StageFailure {
        let (category, description) = match self {
            Self::Network => ("network", "Transfer request failed"),
            Self::Timeout => ("timeout", "Transfer request timed out"),
            Self::Forbidden => (
                "forbidden",
                "Transfer request is outside the source's allowed hosts",
            ),
            Self::ResponseTooLarge => ("invalid_data", "Transfer response exceeds its size limit"),
        };
        StageFailure {
            code: "failed".into(),
            category: category.into(),
            message: Some(description.into()),
            retryable: matches!(self, Self::Network | Self::Timeout),
            http_status: None,
            variables: Map::new(),
        }
    }
}

#[derive(Default)]
pub struct StageWindows(Mutex<HashMap<String, (Arc<Semaphore>, usize)>>);

impl StageWindows {
    fn window(&self, key: String, limit: usize) -> Result<Arc<Semaphore>> {
        ensure!(
            limit > 0 && limit <= Semaphore::MAX_PERMITS,
            "invalid transfer stage concurrency"
        );
        let mut windows = self
            .0
            .lock()
            .map_err(|_| anyhow::anyhow!("stage concurrency lock was poisoned"))?;
        let (window, previous_limit) = windows
            .entry(key)
            .or_insert_with(|| (Arc::new(Semaphore::new(limit)), limit));
        ensure!(
            *previous_limit == limit,
            "conflicting limits for a shared transfer stage"
        );
        Ok(window.clone())
    }
}

pub(super) fn integer(value: &Value, context: &Value) -> Result<u64> {
    if let Some(path) = value.as_str() {
        let (root, key) = path
            .split_once('.')
            .context("missing transfer settings key")?;
        return context[root][key]
            .as_u64()
            .with_context(|| format!("missing integer setting {path}"));
    }
    value
        .as_u64()
        .context("transfer setting must be a nonnegative integer")
}

pub(super) fn cancelled() -> StageFailure {
    StageFailure {
        code: "cancelled".into(),
        category: "cancelled".into(),
        message: None,
        retryable: false,
        http_status: None,
        variables: Map::new(),
    }
}

async fn cancel_requested(cancel: &mut watch::Receiver<bool>) {
    while !*cancel.borrow_and_update() {
        if cancel.changed().await.is_err() {
            std::future::pending::<()>().await;
        }
    }
}

pub(super) async fn wait_or_cancel<T>(
    future: impl Future<Output = T>,
    cancel: &mut watch::Receiver<bool>,
) -> Option<T> {
    tokio::select! {
        biased;
        _ = cancel_requested(cancel) => None,
        value = future => Some(value),
    }
}

pub struct StageExecutor {
    task: StageWindows,
    executor: Arc<StageWindows>,
}

impl StageExecutor {
    pub fn new(executor: Arc<StageWindows>) -> Self {
        Self {
            task: StageWindows::default(),
            executor,
        }
    }

    pub(super) fn tile_window(&self, limit: usize) -> Result<Arc<Semaphore>> {
        self.executor.window("fetch/tiles".into(), limit)
    }

    fn permit_source(
        &self,
        plan: &TransferPlan,
        stage: &Value,
        context: &Value,
    ) -> Result<Option<Arc<Semaphore>>> {
        let Some(concurrency) = stage.get("concurrency") else {
            return Ok(None);
        };
        let key = &concurrency["limit"];
        if concurrency["scope"] == "executor" && key == "kernel.metadataConcurrency" {
            return Ok(Some(super::config::global_metadata_semaphore()));
        }
        let limit = usize::try_from(integer(key, context)?)?;
        let key = format!(
            "{}/{}",
            plan.document()["asset"]["kind"].as_str().unwrap(),
            stage["id"].as_str().unwrap()
        );
        let windows = if concurrency["scope"] == "executor" {
            &*self.executor
        } else {
            &self.task
        };
        windows.window(key, limit).map(Some)
    }

    /// Runs the metadata requests for one record. The owner supplies a transport scoped to
    /// the source, with a timeout and response size limit appropriate to the task.
    pub async fn run<F, Reply>(
        &self,
        plan: &TransferPlan,
        context: &Value,
        allowed_hosts: &[String],
        mut cancel: watch::Receiver<bool>,
        transport: F,
    ) -> Result<Result<Map<String, Value>, StageFailure>>
    where
        F: Fn(StageRequest) -> Reply,
        Reply: Future<Output = Result<StageResponse, TransportFailure>>,
    {
        let mut variables = Map::new();
        let stages = plan.document()["stages"].as_array().unwrap();
        for (index, stage) in stages.iter().enumerate() {
            if *cancel.borrow() {
                return Ok(Err(cancelled().with_variables(variables)));
            }
            let Some(mut request) =
                plan.stage_request(index, context, &variables, allowed_hosts, 0)?
            else {
                continue;
            };
            let window = self.permit_source(plan, stage, context)?;
            let policy = stage.get("retries");
            let attempts = policy
                .map(|policy| integer(&policy["attempts"], context))
                .transpose()?
                .unwrap_or(1)
                .max(1);
            let backoff =
                Duration::from_millis(policy.and_then(|p| p["backoffMs"].as_u64()).unwrap_or(0));
            for attempt in 0..attempts {
                let permit: Option<OwnedSemaphorePermit> = if let Some(window) = &window {
                    let Some(permit) =
                        wait_or_cancel(window.clone().acquire_owned(), &mut cancel).await
                    else {
                        return Ok(Err(cancelled().with_variables(variables)));
                    };
                    Some(permit.context("transfer concurrency window closed")?)
                } else {
                    None
                };
                let Some(reply) = wait_or_cancel(transport(request), &mut cancel).await else {
                    return Ok(Err(cancelled().with_variables(variables)));
                };
                drop(permit);
                let (failure, retry_after, status) = match reply {
                    Ok(reply) => match plan.apply_stage_response(
                        index,
                        context,
                        &mut variables,
                        reply.status,
                        &reply.bytes,
                    )? {
                        Ok(()) => break,
                        Err(failure) => (failure, reply.retry_after, Some(reply.status)),
                    },
                    Err(error) => (error.classify(), None, None),
                };
                if !failure.retryable {
                    return Ok(Err(failure.with_variables(variables)));
                }
                if attempt + 1 == attempts {
                    let Some(policy) = policy else {
                        return Ok(Err(failure.with_variables(variables)));
                    };
                    let mut details = bindings(context, &variables, None);
                    details["http"] = http_bindings(status);
                    details["error"] = json!(failure
                        .message
                        .clone()
                        .or_else(|| status.map(|status| format!("HTTP {status}"))));
                    let mut exhausted = fail(
                        plan,
                        &format!("/stages/{index}/retries/exhausted"),
                        &policy["exhausted"],
                        &details,
                        "failed",
                    )?;
                    exhausted.category = failure.category;
                    exhausted.http_status = status;
                    if exhausted.message.is_none() {
                        exhausted.message = failure.message;
                    }
                    return Ok(Err(exhausted.with_variables(variables)));
                }
                let delay = retry_after.map_or(backoff, |retry_after| retry_after.max(backoff));
                if wait_or_cancel(tokio::time::sleep(delay), &mut cancel)
                    .await
                    .is_none()
                {
                    return Ok(Err(cancelled().with_variables(variables)));
                }
                request = plan
                    .stage_request(
                        index,
                        context,
                        &variables,
                        allowed_hosts,
                        attempt as usize + 1,
                    )?
                    .context("transfer stage changed during retry")?;
            }
        }
        Ok(Ok(variables))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn plan() -> TransferPlan {
        TransferPlan::parse(br#"{
          "planVersion":1,"asset":{"kind":"image"},"stages":[{
            "id":"metadata","request":{"method":"GET","url":"https://assets.example.test/meta",
                                       "headerChoices":{"User-Agent":["one","two"]}},
            "response":{"format":"json"},"concurrency":{"scope":"executor","limit":1},
            "extract":{"count":{"pointer":"/count","type":"integer"}},
            "failures":[{"when":"status 429","code":"limited","category":"rate_limited","retryable":true}],
            "retries":{"attempts":"settings.attempts","backoffMs":1,
                        "exhausted":{"fail":"unavailable","message":"last status {http.status}"}}
          }],"fetch":{"strategy":"single","url":"https://assets.example.test/image"}
        }"#).unwrap()
    }

    #[tokio::test]
    async fn retries_in_order_and_preserves_the_final_failure_category() {
        let plan = plan();
        let window = Arc::new(StageWindows::default());
        let executor = StageExecutor::new(window);
        let attempts = AtomicUsize::new(0);
        let (_cancel, signal) = watch::channel(false);
        let direct = executor
            .run(
                &plan,
                &json!({"settings":{"attempts":2}}),
                &["assets.example.test".into()],
                signal.clone(),
                |request| {
                    let attempt = attempts.fetch_add(1, Ordering::SeqCst);
                    assert_eq!(
                        request.headers["User-Agent"],
                        if attempt == 0 { "one" } else { "two" }
                    );
                    std::future::ready(Ok(StageResponse {
                        status: if attempt == 0 { 429 } else { 200 },
                        bytes: br#"{"count":4}"#.to_vec(),
                        content_type: None,
                        retry_after: None,
                    }))
                },
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(direct["count"], 4);
        assert_eq!(attempts.load(Ordering::SeqCst), 2);
        let exhausted = executor
            .run(
                &plan,
                &json!({"settings":{"attempts":2}}),
                &["assets.example.test".into()],
                signal,
                |_| {
                    std::future::ready(Ok(StageResponse {
                        status: 429,
                        bytes: Vec::new(),
                        content_type: None,
                        retry_after: None,
                    }))
                },
            )
            .await
            .unwrap()
            .unwrap_err();
        assert_eq!(exhausted.code, "unavailable");
        assert_eq!(exhausted.category, "rate_limited");
        assert_eq!(exhausted.message.as_deref(), Some("last status 429"));
    }

    #[tokio::test]
    async fn cancellation_while_waiting_releases_the_shared_window() {
        let plan = plan();
        let windows = Arc::new(StageWindows::default());
        let executor = StageExecutor::new(windows.clone());
        let hosts = ["assets.example.test".into()];
        let context = json!({"settings":{"attempts":1}});
        let (cancel, signal) = watch::channel(false);
        let (started, start_rx) = watch::channel(false);
        let request = executor.run(&plan, &context, &hosts, signal, |_| {
            started.send_replace(true);
            std::future::pending::<Result<StageResponse, TransportFailure>>()
        });
        let trigger = async {
            let mut start_rx = start_rx;
            start_rx.wait_for(|started| *started).await.unwrap();
            assert_eq!(
                windows
                    .window("image/metadata".into(), 1)
                    .unwrap()
                    .available_permits(),
                0
            );
            cancel.send_replace(true);
        };
        let (cancelled, _) = tokio::time::timeout(Duration::from_secs(2), async {
            tokio::join!(request, trigger)
        })
        .await
        .unwrap();
        assert_eq!(cancelled.unwrap().unwrap_err().category, "cancelled");
        assert_eq!(
            windows
                .window("image/metadata".into(), 1)
                .unwrap()
                .available_permits(),
            1
        );
    }
}
