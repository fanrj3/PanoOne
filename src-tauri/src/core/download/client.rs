//! HTTP clients, loopback proxy checks and retry pacing shared by the
//! download engine and the transfer executor.

use super::*;

pub fn loopback_proxy_url(port: u16) -> Result<String> {
    if port == 0 {
        return Err(anyhow!("proxy port must be between 1 and 65535"));
    }
    Ok(format!("http://127.0.0.1:{port}"))
}

pub async fn preflight_worker_proxy(port: u16, timeout_secs: u64) -> Result<String> {
    let proxy_url = loopback_proxy_url(port)?;
    tokio::time::timeout(Duration::from_secs(timeout_secs.clamp(5, 30)),
        tokio::net::TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, port)))
        .await.context("连接代理端口超时")?.context("无法连接代理端口")?;
    Ok(proxy_url)
}

pub(crate) fn build_download_client(
    timeout_secs: u64,
    workers: usize,
    proxy_url: Option<&str>,
    no_proxy: Option<&str>,
) -> std::result::Result<Client, reqwest::Error> {
    download_client_builder(timeout_secs, workers, proxy_url, no_proxy)?.build()
}

pub(crate) fn download_client_builder(
    timeout_secs: u64,
    workers: usize,
    proxy_url: Option<&str>,
    no_proxy: Option<&str>,
) -> std::result::Result<reqwest::ClientBuilder, reqwest::Error> {
    // Keep enough keep-alive connections for the parallel tile pipeline.
    let pool_size = tile_concurrency_global().max(workers).clamp(4, 256);
    let mut builder = Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(timeout_secs.max(5)))
        .pool_max_idle_per_host(pool_size)
        .http2_adaptive_window(true)
        .tcp_nodelay(true);
    if let Some(proxy_url) = proxy_url.filter(|value| !value.trim().is_empty()) {
        let bypass = no_proxy.map(str::to_string).unwrap_or_else(|| std::env::var("NO_PROXY")
            .or_else(|_| std::env::var("no_proxy")).unwrap_or_default());
        // Validate once up front: a broken proxy must never become silent direct access.
        let _ = Proxy::all(proxy_url)?;
        let address = proxy_url.to_string();
        builder = builder.proxy(Proxy::custom(move |target| {
            (!crate::network::bypass_proxy(target, &bypass)).then(|| address.clone())
        }));
    }
    Ok(builder)
}

/// Linear backoff with jitter so retries after a burst don't stampede the CDN.
pub(crate) fn backoff_delay(base_ms: u64, attempt: u32) -> Duration {
    let base = base_ms * u64::from(attempt + 1);
    let jitter = rand::random::<u64>() % (base_ms / 2 + 1);
    Duration::from_millis(base + jitter)
}

pub(crate) fn is_retryable_http_status(status: reqwest::StatusCode) -> bool {
    status.is_server_error()
        || status == reqwest::StatusCode::REQUEST_TIMEOUT
        || status == reqwest::StatusCode::TOO_MANY_REQUESTS
}
