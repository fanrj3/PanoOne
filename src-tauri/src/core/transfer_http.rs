//! HTTP transport for rendered transfer requests.

use super::download::download_client_builder;
use super::transfer_execution::{cancelled, StageExecutor, StageResponse, TransportFailure};
use super::transfer_fetch::FetchStrategy;
use super::transfer_manifest::ManifestRecord;
use super::transfer_plan::TransferPlan;
use super::transfer_plugin::{PluginAssets, PluginError};
use super::transfer_postprocess::ProcessedTransfer;
use super::transfer_publication::PublishedTransfer;
use super::transfer_stage::{bindings, fail, http_bindings, StageFailure, StageRequest};
use anyhow::{ensure, Result};
use reqwest::{header, redirect, Client, Url};
use serde_json::{Map, Value};
use std::path::Path;
use std::time::{Duration, SystemTime};
use tokio::sync::watch;

pub struct TransferHttp {
    client: Client,
    hosts: Vec<String>,
    max_response_bytes: usize,
    #[cfg(test)]
    fixture_origin: Option<String>,
}

#[derive(Default)]
pub struct PublicationOptions<'a> {
    pub resume_variant: Option<&'a str>,
    pub overwrite: bool,
    pub stage_variables: Option<Map<String, Value>>,
    pub plugin_assets: Option<PluginAssets>,
    pub plugin_error: Option<PluginError>,
}

pub enum PublicationStep {
    Published(PublishedTransfer),
    Acquire {
        stage_variables: Map<String, Value>,
        variables: Map<String, Value>,
        output_filename: String,
    },
}

fn network_failure(error: reqwest::Error) -> TransportFailure {
    if error.is_timeout() {
        TransportFailure::Timeout
    } else {
        TransportFailure::Network
    }
}

fn parse_retry_after(value: &header::HeaderValue) -> Option<Duration> {
    let value = value.to_str().ok()?;
    if let Ok(seconds) = value.parse::<u64>() {
        return Some(Duration::from_secs(seconds));
    }
    let date = chrono::DateTime::parse_from_rfc2822(value).ok()?;
    let retry_at: SystemTime = date.into();
    Some(
        retry_at
            .duration_since(SystemTime::now())
            .unwrap_or_default(),
    )
}

impl TransferHttp {
    pub fn new(
        hosts: Vec<String>,
        max_response_bytes: usize,
        timeout_secs: u64,
        workers: usize,
        proxy_url: Option<&str>,
        no_proxy: Option<&str>,
    ) -> Result<Self> {
        ensure!(
            max_response_bytes > 0,
            "transfer response limit must be positive"
        );
        let redirect_hosts = hosts.clone();
        let policy = redirect::Policy::custom(move |attempt| {
            let url = attempt.url();
            // A source may put a credential into a custom header. Keep every
            // redirect on the original origin so such headers stay scoped.
            let original = &attempt.previous()[0];
            if attempt.previous().len() < 6
                && url.origin() == original.origin()
                && TransferPlan::checked_url(url.as_str(), &redirect_hosts).is_ok()
            {
                attempt.follow()
            } else {
                attempt.stop()
            }
        });
        let client = download_client_builder(timeout_secs, workers, proxy_url, no_proxy)?
            .redirect(policy)
            .build()?;
        Ok(Self {
            client,
            hosts,
            max_response_bytes,
            #[cfg(test)]
            fixture_origin: None,
        })
    }

    pub async fn send(&self, request: StageRequest) -> Result<StageResponse, TransportFailure> {
        if request.headers.contains_key(header::HOST)
            || request.headers.contains_key(header::PROXY_AUTHORIZATION)
        {
            return Err(TransportFailure::Forbidden);
        }
        let url = TransferPlan::checked_url(request.url.as_str(), &self.hosts)
            .map_err(|_| TransportFailure::Forbidden)?;
        #[cfg(test)]
        if let Some(target) = self
            .fixture_origin
            .as_deref()
            .and_then(|origin| crate::network::fixture_url_for(origin, &url))
        {
            return self.send_to(request, target).await;
        }
        let target = crate::network::fixture_url(&url).unwrap_or(url);
        self.send_to(request, target).await
    }

    async fn send_to(
        &self,
        request: StageRequest,
        target: Url,
    ) -> Result<StageResponse, TransportFailure> {
        let mut builder = self
            .client
            .request(request.method, target)
            .headers(request.headers);
        if let Some(body) = request.body {
            builder = builder.body(body);
        }
        let mut response = builder.send().await.map_err(network_failure)?;
        let status = response.status();
        let content_type = response
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let retry_after = response
            .headers()
            .get(header::RETRY_AFTER)
            .and_then(parse_retry_after);
        let mut bytes = Vec::new();
        if status.is_success() {
            if response
                .content_length()
                .is_some_and(|size| size > self.max_response_bytes as u64)
            {
                return Err(TransportFailure::ResponseTooLarge);
            }
            while let Some(chunk) = response.chunk().await.map_err(network_failure)? {
                if chunk.len() > self.max_response_bytes - bytes.len() {
                    return Err(TransportFailure::ResponseTooLarge);
                }
                bytes.extend_from_slice(&chunk);
            }
        }
        Ok(StageResponse {
            status: status.as_u16(),
            bytes,
            content_type,
            retry_after,
        })
    }

    pub async fn execute(
        &self,
        executor: &StageExecutor,
        plan: &TransferPlan,
        context: &Value,
        cancel: watch::Receiver<bool>,
    ) -> Result<Result<ProcessedTransfer, StageFailure>> {
        executor
            .execute(plan, context, &self.hosts, cancel, |request| {
                self.send(request)
            })
            .await
    }

    pub async fn execute_and_publish(
        &self,
        executor: &StageExecutor,
        plan: &TransferPlan,
        record: &ManifestRecord<'_>,
        context: &Value,
        output_dir: &Path,
        cancel: watch::Receiver<bool>,
        options: PublicationOptions<'_>,
    ) -> Result<PublicationStep> {
        let has_reply = options.plugin_assets.is_some() || options.plugin_error.is_some();
        if has_reply {
            ensure!(
                plan.document()["fetch"]["strategy"] == "plugin"
                    && options.stage_variables.is_some()
                    && options.plugin_assets.is_none() != options.plugin_error.is_none(),
                "invalid source.acquire reply"
            );
        }
        let transport = |request| self.send(request);
        let metadata = match options.stage_variables {
            Some(variables) => Ok(variables),
            None => {
                executor
                    .run(plan, context, &self.hosts, cancel.clone(), &transport)
                    .await?
            }
        };
        let stage_variables = metadata
            .as_ref()
            .ok()
            .filter(|_| {
                plan.document()["stages"]
                    .as_array()
                    .is_some_and(|stages| !stages.is_empty())
            })
            .cloned();
        let prepared = match metadata {
            Ok(variables) => plan.prepare_fetch(context, variables, &self.hosts)?,
            Err(failure) => Err(failure),
        };
        let result = match prepared {
            Ok(prepared) => {
                if !has_reply
                    && !options.overwrite
                    && options.resume_variant.is_none()
                    && !*cancel.borrow()
                {
                    if let Some(mut existing) =
                        plan.existing_output(record, context, output_dir, &prepared)?
                    {
                        existing.stage_variables = stage_variables;
                        return Ok(PublicationStep::Published(existing));
                    }
                }
                let acquired = if *cancel.borrow() {
                    Err(cancelled().with_variables(prepared.variables))
                } else if matches!(prepared.strategy, FetchStrategy::Plugin) {
                    if let Some(error) = options.plugin_error {
                        Err(error.failure(prepared.variables))
                    } else if let Some(assets) = options.plugin_assets {
                        assets
                            .receive(
                                plan,
                                output_dir,
                                self.max_response_bytes,
                                prepared.variables,
                                cancel.clone(),
                            )
                            .await
                    } else {
                        let output_filename = plan.output_name(
                            context,
                            &prepared.variables,
                            record.identity,
                            plan.plugin_content_type(),
                        )?;
                        return Ok(PublicationStep::Acquire {
                            stage_variables: stage_variables.unwrap_or_default(),
                            variables: prepared.variables,
                            output_filename,
                        });
                    }
                } else {
                    executor
                        .acquire_prepared(
                            plan,
                            context,
                            &self.hosts,
                            prepared,
                            cancel.clone(),
                            options.resume_variant,
                            &transport,
                        )
                        .await?
                };
                match acquired {
                    Ok(acquired) => plan.postprocess_async(acquired, context, cancel).await?,
                    Err(failure) => Err(failure),
                }
            }
            Err(failure) => Err(failure),
        };
        match result {
            Ok(processed) => {
                let mut published = plan.publish(record, context, output_dir, processed)?;
                published.stage_variables = stage_variables;
                Ok(PublicationStep::Published(published))
            }
            Err(failure) => {
                let mut no_credential_manifest = None;
                if failure.category == "expired" {
                    if let Some(spec) = plan.document()["expiry"].get("noCredential") {
                        let mut bound = bindings(context, &failure.variables, None);
                        bound["http"] = http_bindings(failure.http_status);
                        let mut auth = fail(plan, "/expiry/noCredential", spec, &bound, "failed")?
                            .with_variables(failure.variables.clone());
                        auth.category = "auth".into();
                        auth.http_status = failure.http_status;
                        no_credential_manifest =
                            Some(plan.manifest_failure(record, context, &auth)?);
                    }
                }
                Ok(PublicationStep::Published(PublishedTransfer {
                    artifacts: Vec::new(),
                    manifest: plan.manifest_failure(record, context, &failure)?,
                    controller_postprocessors: Vec::new(),
                    variables: failure.variables,
                    failure_http_status: failure.http_status,
                    no_credential_manifest,
                    output_name: None,
                    stage_variables,
                }))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use reqwest::{header::HeaderMap, Method};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn fixture_request(stream: &mut tokio::net::TcpStream) -> Vec<u8> {
        let mut request = Vec::new();
        while !request.ends_with(b"\r\n\r\n") {
            request.push(stream.read_u8().await.unwrap());
        }
        request
    }

    #[tokio::test]
    async fn reads_headers_and_caps_streamed_success_bodies() {
        let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = Url::parse(&format!("http://{}/", server.local_addr().unwrap())).unwrap();
        let fixture = tokio::spawn(async move {
            for response in [
                "HTTP/1.1 429 Too Many Requests\r\nContent-Type: text/plain\r\nRetry-After: 12\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n3\r\nabc\r\n3\r\ndef\r\n0\r\n\r\n",
            ] {
                let (mut stream, _) = server.accept().await.unwrap();
                fixture_request(&mut stream).await;
                stream.write_all(response.as_bytes()).await.unwrap();
            }
        });
        let request = || StageRequest {
            method: Method::GET,
            url: Url::parse("https://assets.example.test/photo").unwrap(),
            headers: HeaderMap::new(),
            body: None,
        };
        let transport =
            TransferHttp::new(vec!["assets.example.test".into()], 5, 5, 1, None, None).unwrap();
        let response = transport.send_to(request(), target.clone()).await.unwrap();
        assert_eq!(response.status, 429);
        assert_eq!(response.content_type.as_deref(), Some("text/plain"));
        assert_eq!(response.retry_after, Some(Duration::from_secs(12)));
        let oversized = transport.send_to(request(), target).await;
        assert!(matches!(oversized, Err(TransportFailure::ResponseTooLarge)));
        fixture.await.unwrap();
        let mut blocked = request();
        blocked
            .url
            .set_host(Some("undeclared.example.test"))
            .unwrap();
        assert!(matches!(
            transport.send(blocked).await,
            Err(TransportFailure::Forbidden)
        ));
    }

    #[tokio::test]
    async fn executes_http_plan_and_publishes_an_image_and_manifest() {
        let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let fixture_origin = format!("http://{}", server.local_addr().unwrap());
        let fixture = tokio::spawn(async move {
            let mut image = std::io::Cursor::new(Vec::new());
            image::DynamicImage::new_rgb8(3, 2)
                .write_to(&mut image, image::ImageFormat::Png)
                .unwrap();
            let image = image.into_inner();
            let (mut stream, _) = server.accept().await.unwrap();
            let request = fixture_request(&mut stream).await;
            assert!(request.starts_with(b"GET /assets.example.test/photo "));
            let header = format!("HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", image.len());
            stream.write_all(header.as_bytes()).await.unwrap();
            stream.write_all(&image).await.unwrap();
        });
        let mut transport =
            TransferHttp::new(vec!["assets.example.test".into()], 4096, 5, 1, None, None).unwrap();
        transport.fixture_origin = Some(fixture_origin);
        let plan = TransferPlan::parse(
            br#"{
          "planVersion":1,"asset":{"kind":"image"},"stages":[],
          "fetch":{"strategy":"single","url":"https://assets.example.test/photo"},
          "output":{"template":"'{source_id}.jpg'"},
          "postprocess":[{"op":"encode","format":"jpeg","quality":"90"},{"op":"checksum"}],
          "existing":{"rendered":{"sizeCheck":"file.width == 3 && file.height == 2"}}
        }"#,
        )
        .unwrap();
        let output = super::super::test_support::temp_dir("transfer-http-output");
        let (_sender, cancel) = watch::channel(false);
        let record = ManifestRecord {
            identity: super::super::transfer_output::OutputIdentity {
                source: "test.photos",
                legacy_provider: None,
                record_id: "capture",
            },
            key: "test.photos/capture",
        };
        let PublicationStep::Published(result) = transport
            .execute_and_publish(
                &StageExecutor::new(Default::default()),
                &plan,
                &record,
                &serde_json::json!({}),
                &output,
                cancel.clone(),
                PublicationOptions::default(),
            )
            .await
            .unwrap() else {
                panic!("single fetch requested a plugin")
            };
        assert_eq!(result.manifest.legacy.status, "success");
        assert_eq!(result.manifest.legacy.width, "3");
        assert_eq!(result.artifacts[0].relative_path, "capture.jpg");
        assert!(result.artifacts[0].sha256.is_some());
        assert!(std::fs::read(output.join("capture.jpg"))
            .unwrap()
            .starts_with(&[0xff, 0xd8]));
        fixture.await.unwrap();
        let PublicationStep::Published(result) = transport
            .execute_and_publish(
                &StageExecutor::new(Default::default()),
                &plan,
                &record,
                &serde_json::json!({}),
                &output,
                cancel,
                PublicationOptions::default(),
            )
            .await
            .unwrap() else {
                panic!("existing file requested a plugin")
            };
        assert_eq!(result.manifest.legacy.status, "exists");
        assert_eq!(result.artifacts[0].relative_path, "capture.jpg");
    }

    #[tokio::test]
    async fn bundled_gsv_plan_downloads_a_panorama_from_the_record_id() {
        let plan = TransferPlan::parse(include_bytes!(
            "../../../plugins/panoone.gsv/image-plan.json"
        ))
        .unwrap();
        let context = serde_json::json!({
            "record": {"id": "fixture-pano"},
            "settings": {"sourceSizeMode": "auto", "zoom": 0, "metadataRetries": 1,
                "tileRetries": 1, "resizeWidth": 256, "resizeHeight": 128, "jpegQuality": 90}
        });
        let photo = serde_json::json!([
            null,
            [[
                null,
                null,
                [null, null, null, [[[[128, 256]], [[256, 512]]]]],
                null,
                null,
                [[null, [[null, null, 31.2304, 121.4737], null, [90]]]],
                [null, null, null, null, null, null, null, [2021, 6]]
            ]]
        ]);
        let mut metadata = b")]}'\n".to_vec();
        serde_json::to_writer(&mut metadata, &photo).unwrap();
        let mut tile = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgb8(512, 512)
            .write_to(&mut tile, image::ImageFormat::Png)
            .unwrap();
        let (_sender, cancel) = watch::channel(false);
        let result = StageExecutor::new(Default::default())
            .execute(
                &plan,
                &context,
                &[
                    "www.google.com".into(),
                    "streetviewpixels-pa.googleapis.com".into(),
                ],
                cancel,
                |request| {
                    let (bytes, mime) = match request.url.path() {
                        "/maps/photometa/v1" => {
                            assert!(request.url.query().unwrap().contains("!2sfixture-pano"));
                            assert!(request.headers.contains_key(header::USER_AGENT));
                            (metadata.clone(), "application/json")
                        }
                        "/v1/tile" => {
                            assert_eq!(
                                request.url.query(),
                                Some(
                                    "cb_client=maps_sv.tactile&panoid=fixture-pano&zoom=0&x=0&y=0"
                                )
                            );
                            (tile.get_ref().clone(), "image/png")
                        }
                        _ => panic!("unexpected GSV request"),
                    };
                    std::future::ready(Ok(StageResponse {
                        status: 200,
                        bytes,
                        content_type: Some(mime.into()),
                        retry_after: None,
                    }))
                },
            )
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result.files[0].dimensions, Some((256, 128)));
        assert_eq!(
            result.files[0].part.content_type.as_deref(),
            Some("image/jpeg")
        );
        assert_eq!(result.variables["year"], 2021);
        assert_eq!(result.variables["heading"].as_f64(), Some(90.0));
    }
}
