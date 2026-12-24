//! Executing the asset portion of a transfer through the source's transport.

use super::transfer_execution::{
    cancelled, integer, wait_or_cancel, StageExecutor, StageResponse, TransportFailure,
};
use super::transfer_fetch::{FetchStrategy, PartSource, PreparedFetch, SingleFetch, TileFetch};
use super::transfer_plan::TransferPlan;
use super::transfer_stage::{
    bindings, fail, failure_for, http_bindings, status_matches, StageFailure, StageRequest,
};
use anyhow::{ensure, Context, Result};
use futures::{stream, StreamExt};
use image::{imageops, RgbImage};
use reqwest::{header::HeaderMap, Method, Url};
use serde_json::{json, Map, Value};
use std::future::Future;
use std::io::Cursor;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{watch, OwnedSemaphorePermit, Semaphore};

type Outcome<T> = Result<T, StageFailure>;

#[derive(Debug)]
pub struct AcquiredPart {
    pub name: Option<String>,
    pub content_type: Option<String>,
    pub bytes: Vec<u8>,
}

#[derive(Debug)]
pub enum AcquiredPayload {
    Single(AcquiredPart),
    Multi(Vec<AcquiredPart>),
    Tiles(AcquiredTileImage),
}

#[derive(Debug)]
pub struct AcquiredTileImage {
    pub(super) image: RgbImage,
    pub(super) _memory_permit: OwnedSemaphorePermit,
}

impl AcquiredTileImage {
    pub fn image(&self) -> &RgbImage {
        &self.image
    }
}

#[derive(Debug)]
pub struct AcquiredTransfer {
    pub payload: AcquiredPayload,
    pub variables: Map<String, Value>,
}

fn transfer_failure(code: &str, category: &str, retryable: bool) -> StageFailure {
    StageFailure {
        code: code.into(),
        category: category.into(),
        message: None,
        retryable,
        http_status: None,
        variables: Map::new(),
    }
}

pub(super) fn checked_body(plan: &TransferPlan, size: usize, content_type: Option<&str>) -> bool {
    let verify = &plan.document()["verify"];
    if verify["minBytes"]
        .as_u64()
        .is_some_and(|minimum| (size as u64) < minimum)
    {
        return false;
    }
    let mime = content_type
        .and_then(|value| value.split(';').next())
        .map(str::trim);
    let matches = |expected: &str| mime.is_some_and(|mime| mime.eq_ignore_ascii_case(expected));
    match &verify["contentType"] {
        Value::String(expected) => matches(expected),
        Value::Array(expected) => expected.iter().filter_map(Value::as_str).any(matches),
        _ => true,
    }
}

fn retry_status(policy: &Value, status: Option<u16>) -> Result<bool> {
    if let Some(classes) = policy["retryOn"].as_array() {
        for entry in classes {
            let entry = entry.as_str().unwrap();
            if match status {
                None => entry == "network",
                Some(status) => entry != "network" && status_matches(entry, status)?,
            } {
                return Ok(true);
            }
        }
        return Ok(false);
    }
    Ok(status.is_none_or(|status| status >= 500 || status == 408 || status == 429))
}

fn response_failure(
    plan: &TransferPlan,
    context: &Value,
    status: u16,
    after_refresh: bool,
) -> Result<StageFailure> {
    let fetch = &plan.document()["fetch"];
    let policy = &fetch["retries"];
    if !after_refresh
        && plan.document()["expiry"]["statuses"]
            .as_array()
            .is_some_and(|statuses| {
                statuses
                    .iter()
                    .any(|code| code.as_u64() == Some(u64::from(status)))
            })
    {
        let mut failure = transfer_failure("failed", "expired", false);
        failure.http_status = Some(status);
        return Ok(failure);
    }
    let category = match status {
        401 => "auth",
        403 => "forbidden",
        404 => "not_found",
        408 => "timeout",
        429 => "rate_limited",
        _ => "network",
    };
    if after_refresh {
        let spec = &plan.document()["expiry"]["afterRefresh"];
        let mut failure = fail(plan, "/expiry/afterRefresh", spec, context, "failed")?;
        failure.category = category.into();
        failure.http_status = Some(status);
        return Ok(failure);
    }
    if let Some(mut failure) = failure_for(plan, "/fetch/retries", policy, context, status, false)?
    {
        failure.category = category.into();
        return Ok(failure);
    }
    let mut failure = transfer_failure("failed", category, retry_status(policy, Some(status))?);
    failure.http_status = Some(status);
    failure.message = Some(format!("HTTP {status}"));
    Ok(failure)
}

struct AssetRequest<'a> {
    url: &'a Url,
    headers: &'a HeaderMap,
    target: Option<(u32, u32)>,
    tile_size: Option<(u32, u32)>,
    window: Option<&'a Arc<Semaphore>>,
    after_refresh: bool,
}

impl TileFetch {
    fn request<'a>(
        &'a self,
        url: &'a Url,
        pixel_x: u32,
        pixel_y: u32,
        window: &'a Arc<Semaphore>,
    ) -> AssetRequest<'a> {
        let (width, height) = self.tile_size;
        let target = if self.exact_tile_size {
            self.tile_size
        } else {
            (
                width.min(self.crop.0 - pixel_x),
                height.min(self.crop.1 - pixel_y),
            )
        };
        AssetRequest {
            url,
            headers: &self.headers,
            target: Some(target),
            tile_size: Some(self.tile_size),
            window: Some(window),
            after_refresh: false,
        }
    }
}

enum ReceivedAsset {
    Bytes(StageResponse),
    Tile(RgbImage),
    Smaller((u32, u32)),
}

fn decoded_asset(response: StageResponse, request: &AssetRequest<'_>) -> Result<ReceivedAsset> {
    if let Some(max) = request.tile_size {
        let mut reader =
            image::ImageReader::new(Cursor::new(&response.bytes)).with_guessed_format()?;
        let mut limits = image::Limits::default();
        limits.max_image_width = Some(max.0);
        limits.max_image_height = Some(max.1);
        reader.limits(limits);
        let tile = reader.decode()?;
        let min = request.target.context("missing target for tile")?;
        ensure!(
            tile.width() >= min.0 && tile.height() >= min.1,
            "tile is smaller than the required dimensions"
        );
        return Ok(ReceivedAsset::Tile(tile.into_rgb8()));
    }
    let image = image::load_from_memory(&response.bytes)?;
    let size = (image.width(), image.height());
    if request
        .target
        .is_some_and(|target| size.0 < target.0 || size.1 < target.1)
    {
        return Ok(ReceivedAsset::Smaller(size));
    }
    Ok(ReceivedAsset::Bytes(response))
}

async fn fetch<F, Reply>(
    plan: &TransferPlan,
    request: AssetRequest<'_>,
    context: &Value,
    cancel: &mut watch::Receiver<bool>,
    transport: &F,
) -> Result<Outcome<ReceivedAsset>>
where
    F: Fn(StageRequest) -> Reply,
    Reply: Future<Output = Result<StageResponse, TransportFailure>>,
{
    let policy = &plan.document()["fetch"]["retries"];
    let attempts = if request.after_refresh {
        1
    } else {
        policy
            .get("attempts")
            .map(|value| integer(value, context))
            .transpose()?
            .unwrap_or(1)
            .max(1)
    };
    let backoff = Duration::from_millis(policy["backoffMs"].as_u64().unwrap_or(0));
    for attempt in 0..attempts {
        let permit = if let Some(window) = request.window {
            let Some(permit) = wait_or_cancel(window.acquire(), cancel).await else {
                return Ok(Err(cancelled()));
            };
            Some(permit.context("transfer tile window closed")?)
        } else {
            None
        };
        let response = wait_or_cancel(
            async {
                transport(StageRequest {
                    method: Method::GET,
                    url: request.url.clone(),
                    headers: request.headers.clone(),
                    body: None,
                })
                .await
            },
            cancel,
        )
        .await;
        drop(permit);
        let Some(response) = response else {
            return Ok(Err(cancelled()));
        };
        let mut details = context.clone();
        details["http"] = http_bindings(None);
        let (failure, retry_after) = match response {
            Ok(response) => {
                details["http"] = http_bindings(Some(response.status));
                if !(200..300).contains(&response.status) {
                    (
                        response_failure(plan, &details, response.status, request.after_refresh)?,
                        response.retry_after,
                    )
                } else if !checked_body(plan, response.bytes.len(), response.content_type.as_deref()) {
                    (transfer_failure("failed", "invalid_data", false), None)
                } else if request.target.is_some() || policy["retryDecodeErrors"] == true {
                    let status = response.status;
                    match decoded_asset(response, &request) {
                        Ok(asset) => return Ok(Ok(asset)),
                        Err(error) => {
                            let mut failure = transfer_failure(
                                "failed",
                                "invalid_data",
                                policy["retryDecodeErrors"] == true,
                            );
                            failure.http_status = Some(status);
                            // Decoder errors describe bytes and formats, without request details.
                            failure.message = Some(error.to_string());
                            details["error"] = json!(failure.message);
                            if let Some(mapped) =
                                failure_for(plan, "/fetch/retries", policy, &details, status, true)?
                            {
                                return Ok(Err(mapped));
                            }
                            (failure, None)
                        }
                    }
                } else {
                    return Ok(Ok(ReceivedAsset::Bytes(response)));
                }
            }
            Err(error) => {
                let mut failure = error.classify();
                failure.retryable &= retry_status(policy, None)?;
                (failure, None)
            }
        };
        if !failure.retryable || request.after_refresh {
            return Ok(Err(failure));
        }
        if attempt + 1 == attempts {
            if policy.get("exhausted").is_none() {
                return Ok(Err(failure));
            }
            details["error"] = json!(failure.message);
            let mut exhausted = fail(
                plan,
                "/fetch/retries/exhausted",
                &policy["exhausted"],
                &details,
                "failed",
            )?;
            exhausted.category = failure.category;
            exhausted.http_status = failure.http_status;
            if exhausted.message.is_none() {
                exhausted.message = failure.message;
            }
            return Ok(Err(exhausted));
        }
        let delay = retry_after.map_or(backoff, |retry_after| retry_after.max(backoff));
        if wait_or_cancel(tokio::time::sleep(delay), cancel)
            .await
            .is_none()
        {
            return Ok(Err(cancelled()));
        }
    }
    unreachable!()
}

async fn single<F, Reply>(
    plan: &TransferPlan,
    input: SingleFetch,
    context: &Value,
    variables: &mut Map<String, Value>,
    resume_variant: Option<&str>,
    cancel: &mut watch::Receiver<bool>,
    transport: &F,
) -> Result<Outcome<AcquiredPart>>
where
    F: Fn(StageRequest) -> Reply,
    Reply: Future<Output = Result<StageResponse, TransportFailure>>,
{
    let start = if let Some(variant) = resume_variant {
        let Some(index) = input
            .candidates
            .iter()
            .position(|candidate| candidate.id.as_deref().unwrap_or_default() == variant)
        else {
            let mut details = bindings(context, variables, None);
            details["variant"] = json!({"field": variant});
            details["variants"] = json!({"available": input.candidates.iter()
                .filter_map(|candidate| candidate.id.as_deref()).collect::<Vec<_>>().join("、")});
            return Ok(Err(fail(
                plan,
                "/fetch/unavailableFixed",
                &plan.document()["fetch"]["unavailableFixed"],
                &details,
                "failed",
            )?));
        };
        index
    } else {
        0
    };
    for (index, candidate) in input.candidates.iter().enumerate().skip(start) {
        if let Some(variant) = &candidate.id {
            variables.insert("variant".into(), Value::String(variant.clone()));
        }
        let mut details = bindings(context, variables, None);
        let request = AssetRequest {
            url: &candidate.url,
            headers: &input.headers,
            target: input.target_size,
            tile_size: None,
            window: None,
            after_refresh: resume_variant.is_some() && index == start,
        };
        match fetch(plan, request, &details, cancel, transport).await? {
            Ok(ReceivedAsset::Bytes(response)) => {
                return Ok(Ok(AcquiredPart {
                    name: None,
                    content_type: response.content_type,
                    bytes: response.bytes,
                }))
            }
            Ok(ReceivedAsset::Smaller(size)) if index + 1 == input.candidates.len() => {
                let target = input.target_size.unwrap();
                details["decoded"] = json!({"width":size.0,"height":size.1});
                details["target"] = json!({"width":target.0,"height":target.1});
                let path = input.too_small_failure.as_deref().unwrap_or("");
                return Ok(Err(fail(
                    plan,
                    path,
                    plan.document().pointer(path).unwrap_or(&Value::Null),
                    &details,
                    "failed",
                )?));
            }
            Ok(ReceivedAsset::Smaller(_)) => {}
            Ok(ReceivedAsset::Tile(_)) => unreachable!(),
            Err(failure) => return Ok(Err(failure)),
        }
    }
    Ok(Err(transfer_failure("failed", "invalid_data", false)))
}

impl StageExecutor {
    async fn acquire_tiles<F, Reply>(
        &self,
        plan: &TransferPlan,
        input: &TileFetch,
        context: &Value,
        variables: &Map<String, Value>,
        hosts: &[String],
        mut cancel: watch::Receiver<bool>,
        transport: &F,
    ) -> Result<Outcome<AcquiredTileImage>>
    where
        F: Fn(StageRequest) -> Reply,
        Reply: Future<Output = Result<StageResponse, TransportFailure>>,
    {
        let details = bindings(context, variables, None);
        let global_limit = super::config::tile_concurrency_global();
        let window = self.tile_window(global_limit)?;
        let concurrency = plan.document()["fetch"]
            .get("concurrency")
            .map(|setting| integer(setting, &details))
            .transpose()?
            .unwrap_or_else(|| super::config::tile_concurrency_per_pano(1) as u64);
        ensure!(concurrency > 0, "tile concurrency must be positive");
        let (width, height) = input.crop;
        let (tile_width, tile_height) = input.tile_size;
        let columns = width.div_ceil(tile_width);
        let rows = height.div_ceil(tile_height);
        let concurrency = usize::try_from(
            concurrency
                .min(global_limit as u64)
                .min(u64::from(columns) * u64::from(rows)),
        )?;
        let tile_memory = u64::from(tile_width)
            .checked_mul(u64::from(tile_height))
            .and_then(|pixels| pixels.checked_mul(12))
            .and_then(|bytes| bytes.checked_mul(concurrency as u64))
            .context("tile buffer dimensions exceed memory accounting")?;
        let Some(memory_permit) = wait_or_cancel(
            super::config::image_memory_permit(width, height, None, None, tile_memory),
            &mut cancel,
        )
        .await
        else {
            return Ok(Err(cancelled()));
        };
        let memory_permit = memory_permit?;
        let mut image = RgbImage::new(width, height);
        let coordinates = (0..rows).flat_map(|row| (0..columns).map(move |column| (column, row)));
        let mut tiles = stream::iter(coordinates)
            .map(|(column, row)| {
                let mut cancel = cancel.clone();
                let (details, window) = (&details, &window);
                async move {
                    let url = input.url(plan, context, variables, column, row, hosts)?;
                    let x = column * tile_width;
                    let y = row * tile_height;
                    let request = input.request(&url, x, y, window);
                    let mut details = details.clone();
                    details["x"] = json!(column);
                    details["y"] = json!(row);
                    fetch(plan, request, &details, &mut cancel, transport)
                        .await
                        .map(|result| (x, y, result))
                }
            })
            .buffer_unordered(concurrency);
        while let Some(tile) = tiles.next().await {
            let (x, y, result) = tile?;
            match result {
                Ok(ReceivedAsset::Tile(tile)) => {
                    imageops::replace(&mut image, &tile, i64::from(x), i64::from(y));
                }
                Ok(ReceivedAsset::Bytes(_) | ReceivedAsset::Smaller(_)) => unreachable!(),
                Err(failure)
                    if input.blank_missing
                        && failure.category != "expired"
                        && matches!(failure.http_status, Some(404 | 410)) => {}
                Err(failure) => return Ok(Err(failure)),
            }
        }
        Ok(Ok(AcquiredTileImage {
            image,
            _memory_permit: memory_permit,
        }))
    }

    pub async fn acquire<F, Reply>(
        &self,
        plan: &TransferPlan,
        context: &Value,
        hosts: &[String],
        cancel: watch::Receiver<bool>,
        transport: F,
    ) -> Result<Outcome<AcquiredTransfer>>
    where
        F: Fn(StageRequest) -> Reply,
        Reply: Future<Output = Result<StageResponse, TransportFailure>>,
    {
        self.acquire_with_resume(plan, context, hosts, cancel, None, transport)
            .await
    }

    pub(super) async fn acquire_with_resume<F, Reply>(
        &self,
        plan: &TransferPlan,
        context: &Value,
        hosts: &[String],
        cancel: watch::Receiver<bool>,
        resume_variant: Option<&str>,
        transport: F,
    ) -> Result<Outcome<AcquiredTransfer>>
    where
        F: Fn(StageRequest) -> Reply,
        Reply: Future<Output = Result<StageResponse, TransportFailure>>,
    {
        let prepared = match self
            .prepare_acquisition(plan, context, hosts, cancel.clone(), &transport)
            .await?
        {
            Ok(prepared) => prepared,
            Err(failure) => return Ok(Err(failure)),
        };
        self.acquire_prepared(
            plan,
            context,
            hosts,
            prepared,
            cancel,
            resume_variant,
            &transport,
        )
        .await
    }

    pub(super) async fn prepare_acquisition<F, Reply>(
        &self,
        plan: &TransferPlan,
        context: &Value,
        hosts: &[String],
        cancel: watch::Receiver<bool>,
        transport: F,
    ) -> Result<Outcome<PreparedFetch>>
    where
        F: Fn(StageRequest) -> Reply,
        Reply: Future<Output = Result<StageResponse, TransportFailure>>,
    {
        if *cancel.borrow() {
            return Ok(Err(cancelled()));
        }
        let variables = match self.run(plan, context, hosts, cancel, transport).await? {
            Ok(variables) => variables,
            Err(failure) => return Ok(Err(failure)),
        };
        plan.prepare_fetch(context, variables, hosts)
    }

    pub(super) async fn acquire_prepared<F, Reply>(
        &self,
        plan: &TransferPlan,
        context: &Value,
        hosts: &[String],
        prepared: PreparedFetch,
        mut cancel: watch::Receiver<bool>,
        resume_variant: Option<&str>,
        transport: &F,
    ) -> Result<Outcome<AcquiredTransfer>>
    where
        F: Fn(StageRequest) -> Reply,
        Reply: Future<Output = Result<StageResponse, TransportFailure>>,
    {
        let mut variables = prepared.variables;
        ensure!(
            resume_variant.is_none() || matches!(prepared.strategy, FetchStrategy::Single(_)),
            "only single-variant assets can resume after URL refresh"
        );
        let payload = match prepared.strategy {
            FetchStrategy::Single(input) => match single(
                plan,
                input,
                context,
                &mut variables,
                resume_variant,
                &mut cancel,
                transport,
            )
            .await?
            {
                Ok(part) => AcquiredPayload::Single(part),
                Err(failure) => return Ok(Err(failure.with_variables(variables))),
            },
            FetchStrategy::Multi(parts) => {
                let mut acquired = Vec::with_capacity(parts.len());
                let details = bindings(context, &variables, None);
                let headers = HeaderMap::new();
                for part in parts {
                    let (bytes, response_type) = match part.source {
                        PartSource::Url(url) => match fetch(
                            plan,
                            AssetRequest {
                                url: &url,
                                headers: &headers,
                                target: None,
                                tile_size: None,
                                window: None,
                                after_refresh: false,
                            },
                            &details,
                            &mut cancel,
                            transport,
                        )
                        .await?
                        {
                            Ok(ReceivedAsset::Bytes(response)) => {
                                (response.bytes, response.content_type)
                            }
                            Ok(ReceivedAsset::Smaller(_) | ReceivedAsset::Tile(_)) => {
                                unreachable!()
                            }
                            Err(failure) => return Ok(Err(failure.with_variables(variables))),
                        },
                        PartSource::StageValue(Value::String(value)) => (value.into_bytes(), None),
                        PartSource::StageValue(Value::Null) => continue,
                        PartSource::StageValue(value) => (serde_json::to_vec(&value)?, None),
                    };
                    acquired.push(AcquiredPart {
                        name: Some(part.name),
                        content_type: part.content_type.or(response_type),
                        bytes,
                    });
                }
                AcquiredPayload::Multi(acquired)
            }
            FetchStrategy::Tiles(input) => match self
                .acquire_tiles(plan, &input, context, &variables, hosts, cancel, transport)
                .await?
            {
                Ok(image) => AcquiredPayload::Tiles(image),
                Err(failure) => return Ok(Err(failure.with_variables(variables))),
            },
            FetchStrategy::Plugin => anyhow::bail!("source.acquire requires the local controller"),
        };
        Ok(Ok(AcquiredTransfer { payload, variables }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::future::ready;

    fn response(status: u16, content_type: &str, bytes: Vec<u8>) -> StageResponse {
        StageResponse {
            status,
            content_type: Some(content_type.into()),
            bytes,
            retry_after: None,
        }
    }

    fn png(width: u32, height: u32) -> Vec<u8> {
        color_png(width, height, [0, 0, 0])
    }

    fn color_png(width: u32, height: u32, color: [u8; 3]) -> Vec<u8> {
        let mut bytes = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgb8(RgbImage::from_pixel(width, height, image::Rgb(color)))
            .write_to(&mut bytes, image::ImageFormat::Png)
            .unwrap();
        bytes.into_inner()
    }

    #[tokio::test]
    async fn bundled_mapillary_plan_escalates_and_preserves_the_expired_variant() {
        let plan = TransferPlan::parse(include_bytes!(
            "../../../plugins/panoone.mapillary/image-plan.json"
        ))
        .unwrap();
        let context = json!({
            "record": {"id": "123456789", "is_pano": false, "width": 512, "height": 256,
                "geometry": {"coordinates": [121.5, 31.25]}, "captured_at": 1700000000000_i64,
                "thumb_1024_url": "https://images.fbcdn.net/small",
                "thumb_original_url": "https://images.fbcdn.net/original"
            },
            "settings": {"sourceSizeMode": "auto", "resizeWidth": 300, "resizeHeight": 150,
                "tileRetries": 3, "jpegQuality": 80}
        });
        let hosts = ["*.fbcdn.net".into()];
        let executor = StageExecutor::new(Default::default());
        let (_sender, cancel) = watch::channel(false);
        let result = executor
            .execute(&plan, &context, &hosts, cancel.clone(), |request| {
                let size = match request.url.path() {
                    "/small" => (256, 128),
                    "/original" => (512, 256),
                    _ => panic!("unexpected thumbnail request"),
                };
                ready(Ok(response(200, "image/png", png(size.0, size.1))))
            })
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result.variables["variant"], "original");
        assert_eq!(result.files[0].dimensions, Some((300, 150)));
        let failure = executor
            .acquire(&plan, &context, &hosts, cancel.clone(), |request| {
                assert_eq!(request.url.path(), "/small");
                ready(Ok(response(403, "text/plain", Vec::new())))
            })
            .await
            .unwrap()
            .unwrap_err();
        assert_eq!(failure.category, "expired");
        assert_eq!(failure.http_status, Some(403));
        assert_eq!(failure.variables["variant"], "1024");
        let attempts = std::cell::Cell::new(0);
        let refreshed = executor
            .acquire_with_resume(
                &plan,
                &context,
                &hosts,
                cancel,
                Some("original"),
                |request| {
                    assert_eq!(request.url.path(), "/original");
                    attempts.set(attempts.get() + 1);
                    ready(Ok(response(403, "text/plain", Vec::new())))
                },
            )
            .await
            .unwrap()
            .unwrap_err();
        assert_eq!(attempts.get(), 1);
        assert_eq!(refreshed.category, "forbidden");
        assert!(refreshed
            .message
            .as_deref()
            .unwrap()
            .contains("刷新链接后的请求失败"));
    }

    #[test]
    fn tile_requests_keep_headers_sensitive_and_apply_edge_size_policy() {
        let hosts = ["assets.example.test".to_string()];
        let context = json!({"record":{"id":"photo-42"}});
        let window = Arc::new(Semaphore::new(1));
        let mut document = json!({
            "planVersion":1, "asset":{"kind":"image"}, "stages":[],
            "fetch":{
                "strategy":"tiles", "urlTemplate":"https://assets.example.test/{x}/{y}",
                "tileWidth":512, "tileHeight":256, "cols":"2", "rows":"2",
                "crop":{"width":"900","height":"400"}, "missingTile":"fail",
                "headers":{"Referer":"https://assets.example.test/{record.id}"}
            }
        });
        for (strict, edge_size) in [(false, (388, 144)), (true, (512, 256))] {
            if strict {
                document["fetch"]["exactTileSize"] = json!(true);
            }
            let plan = TransferPlan::parse(&serde_json::to_vec(&document).unwrap()).unwrap();
            let prepared = plan
                .prepare_fetch(&context, Map::new(), &hosts)
                .unwrap()
                .unwrap();
            let FetchStrategy::Tiles(input) = prepared.strategy else {
                panic!("expected tiles");
            };
            for (col, row, size) in [(0, 0, (512, 256)), (1, 1, edge_size)] {
                let url = input
                    .url(&plan, &context, &prepared.variables, col, row, &hosts)
                    .unwrap();
                let request = input.request(&url, col * 512, row * 256, &window);
                assert_eq!(request.target, Some(size));
                assert_eq!(request.tile_size, Some((512, 256)));
                let referer = &request.headers[reqwest::header::REFERER];
                assert_eq!(referer, "https://assets.example.test/photo-42");
                assert!(referer.is_sensitive());
                assert!(!format!("{input:?}").contains("photo-42"));
            }
        }
    }

    #[tokio::test]
    async fn stitches_visible_tiles_retries_bad_images_and_leaves_missing_pixels_blank() {
        let plan = TransferPlan::parse(
            br#"{
          "planVersion":1,"asset":{"kind":"image"},"stages":[],
          "fetch":{"strategy":"tiles","urlTemplate":"https://assets.example.test/{x}/{y}",
            "tileWidth":2,"tileHeight":2,"cols":"3","rows":"2","missingTile":"blank",
            "crop":{"width":"3","height":"3"},"concurrency":"settings.parallel",
            "retries":{"attempts":2,"backoffMs":0,"retryDecodeErrors":true}}
        }"#,
        )
        .unwrap();
        let attempts = std::cell::Cell::new(0);
        let (_sender, cancel) = watch::channel(false);
        let result = StageExecutor::new(Default::default())
            .acquire(
                &plan,
                &json!({"settings":{"parallel":2}}),
                &["assets.example.test".into()],
                cancel,
                |request| {
                    let response = match request.url.path() {
                        "/0/0" => {
                            let previous = attempts.replace(attempts.get() + 1);
                            let body = if previous == 0 {
                                vec![0]
                            } else {
                                color_png(2, 2, [80, 0, 0])
                            };
                            response(200, "image/png", body)
                        }
                        "/1/0" => response(200, "image/png", color_png(2, 2, [0, 80, 0])),
                        "/0/1" => response(200, "image/png", color_png(2, 1, [0, 0, 80])),
                        "/1/1" => response(404, "text/plain", vec![]),
                        _ => panic!("tile falls outside the output crop"),
                    };
                    ready(Ok(response))
                },
            )
            .await
            .unwrap()
            .unwrap();
        let AcquiredPayload::Tiles(result) = result.payload else {
            panic!("expected tiled image")
        };
        let pixels = result.image();
        assert_eq!(pixels.dimensions(), (3, 3));
        assert_eq!(pixels.get_pixel(1, 1).0, [80, 0, 0]);
        assert_eq!(pixels.get_pixel(2, 1).0, [0, 80, 0]);
        assert_eq!(pixels.get_pixel(1, 2).0, [0, 0, 80]);
        assert_eq!(pixels.get_pixel(2, 2).0, [0, 0, 0]);
        assert_eq!(attempts.get(), 2);
    }

    #[tokio::test]
    async fn cancelling_an_inflight_tile_releases_the_shared_request_window() {
        let plan = TransferPlan::parse(
            br#"{
          "planVersion":1,"asset":{"kind":"image"},"stages":[],
          "fetch":{"strategy":"tiles","urlTemplate":"https://assets.example.test/{x}/{y}",
            "tileWidth":2,"tileHeight":2,"cols":"1","rows":"1","missingTile":"fail","concurrency":1}
        }"#,
        )
        .unwrap();
        let executor = StageExecutor::new(Default::default());
        let (sender, cancel) = watch::channel(false);
        let window = executor
            .tile_window(super::super::config::tile_concurrency_global())
            .unwrap();
        let free_permits = window.available_permits();
        let result = executor
            .acquire(
                &plan,
                &json!({}),
                &["assets.example.test".into()],
                cancel,
                |_| {
                    assert_eq!(window.available_permits(), free_permits - 1);
                    sender.send(true).unwrap();
                    std::future::pending()
                },
            )
            .await
            .unwrap()
            .unwrap_err();
        assert_eq!(result.code, "cancelled");
        assert_eq!(window.available_permits(), free_permits);
    }

    #[tokio::test]
    async fn retries_the_current_variant_before_escalating_to_the_next_size() {
        let plan = TransferPlan::parse(
            br#"{
          "planVersion":1,"asset":{"kind":"image"},"stages":[],
          "fetch":{"strategy":"single","headers":{"X-Asset":"{record.id}"},"variants":[
            {"id":"small","url":"https://assets.example.test/small","width":"4","height":"4"},
            {"id":"large","url":"https://assets.example.test/large","width":"8","height":"8"}],
            "choose":[{"firstCovering":{"width":"4","height":"4"}}],
            "retries":{"attempts":2,"backoffMs":0,"retryOn":["429"]}},
          "verify":{"contentType":["image/png"],"minBytes":8}
        }"#,
        )
        .unwrap();
        let paths = RefCell::new(Vec::new());
        let (_sender, cancel) = watch::channel(false);
        let result = StageExecutor::new(Default::default())
            .acquire(
                &plan,
                &json!({"record":{"id":"one"}}),
                &["assets.example.test".into()],
                cancel,
                |request| {
                    assert_eq!(request.headers["X-Asset"], "one");
                    let path = request.url.path();
                    let mut paths = paths.borrow_mut();
                    paths.push(path.to_string());
                    let response = match (path, paths.len()) {
                        ("/small", 1) => response(429, "text/plain", vec![]),
                        ("/small", 2) => response(200, "image/png", png(2, 2)),
                        ("/large", 3) => response(200, "Image/PNG; charset=binary", png(4, 4)),
                        _ => panic!("unexpected asset request"),
                    };
                    ready(Ok(response))
                },
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result.variables["variant"], "large");
        let AcquiredPayload::Single(part) = result.payload else {
            panic!("expected single asset")
        };
        assert_eq!(part.bytes, png(4, 4));
        assert_eq!(paths.into_inner(), ["/small", "/small", "/large"]);
    }

    #[tokio::test]
    async fn reports_expiry_and_checks_received_type_and_length() {
        let plan = TransferPlan::parse(
            br#"{
          "planVersion":1,"asset":{"kind":"image"},"stages":[],
          "fetch":{"strategy":"single","url":"https://assets.example.test/photo",
            "retries":{"attempts":2,"backoffMs":0,"retryOn":["401"]}},
          "expiry":{"statuses":[401],"refresh":true},
          "verify":{"contentType":"image/png","minBytes":8}
        }"#,
        )
        .unwrap();
        let executor = StageExecutor::new(Default::default());
        for (status, mime, size, category, http_status) in [
            (401, "text/plain", 0, "expired", Some(401)),
            (200, "text/plain", 8, "invalid_data", None),
            (200, "image/png", 7, "invalid_data", None),
        ] {
            let attempts = std::cell::Cell::new(0);
            let (_sender, cancel) = watch::channel(false);
            let failure = executor
                .acquire(
                    &plan,
                    &json!({}),
                    &["assets.example.test".into()],
                    cancel,
                    |_| {
                        attempts.set(attempts.get() + 1);
                        ready(Ok(response(status, mime, vec![0; size])))
                    },
                )
                .await
                .unwrap()
                .unwrap_err();
            assert_eq!(failure.category, category);
            assert_eq!(failure.http_status, http_status);
            assert_eq!(attempts.get(), 1);
        }
    }

    #[tokio::test]
    async fn acquires_remote_and_stage_value_parts_in_order() {
        let plan = TransferPlan::parse(
            br#"{
          "planVersion":1,"asset":{"kind":"depth"},"stages":[{
            "id":"meta","request":{"method":"GET","url":"https://assets.example.test/meta"},
            "response":{"format":"json"},
            "extract":{"depth":{"pointer":"/depth","type":"string"},
                       "missing":{"pointer":"/optional","type":"string","optional":true}}}],
          "fetch":{"strategy":"multi","parts":[
            {"name":"depth.txt","fromVar":"depth","contentType":"text/plain"},
            {"name":"optional.txt","fromVar":"missing"},
            {"name":"mask.png","url":"https://assets.example.test/mask"}]}
        }"#,
        )
        .unwrap();
        let (_sender, cancel) = watch::channel(false);
        let result = StageExecutor::new(Default::default())
            .acquire(
                &plan,
                &json!({}),
                &["assets.example.test".into()],
                cancel,
                |request| {
                    ready(Ok(match request.url.path() {
                        "/meta" => {
                            response(200, "application/json", br#"{"depth":"encoded"}"#.to_vec())
                        }
                        "/mask" => response(200, "image/png", vec![1, 2, 3]),
                        _ => panic!("unexpected asset request"),
                    }))
                },
            )
            .await
            .unwrap()
            .unwrap();
        let AcquiredPayload::Multi(parts) = result.payload else {
            panic!("expected multipart asset")
        };
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0].name.as_deref(), Some("depth.txt"));
        assert_eq!(parts[0].bytes, b"encoded");
        assert_eq!(parts[1].name.as_deref(), Some("mask.png"));
        assert_eq!(parts[1].content_type.as_deref(), Some("image/png"));
        assert_eq!(parts[1].bytes, [1, 2, 3]);
    }
}
