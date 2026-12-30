use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkConfig {
    #[serde(default = "default_mode")]
    pub mode: String,
    #[serde(default)]
    pub url: String,
}

fn default_mode() -> String { "auto".to_string() }
impl Default for NetworkConfig {
    fn default() -> Self { Self { mode: default_mode(), url: String::new() } }
}

pub async fn check_connections(config: &NetworkConfig) -> Result<serde_json::Value> {
    let proxy_url = resolve_proxy(config)?;
    let mut builder = reqwest::Client::builder().no_proxy().timeout(std::time::Duration::from_secs(15));
    if let Some(url) = &proxy_url { builder = builder.proxy(reqwest::Proxy::all(url)?); }
    let client = builder.build()?;
    let mut results = Vec::new();
    for (provider, url) in [("Google", "https://www.google.com/generate_204"), ("Mapillary", "https://graph.mapillary.com/images?limit=1")] {
        let result = match client.get(url).send().await {
            Ok(response) => serde_json::json!({ "provider": provider, "ok": response.status().is_success() || (provider == "Mapillary" && matches!(response.status().as_u16(), 400 | 401)), "status": response.status().as_u16() }),
            Err(error) => serde_json::json!({ "provider": provider, "ok": false, "error": error.to_string() }),
        };
        results.push(result);
    }
    Ok(serde_json::json!({ "proxyUrl": proxy_url, "results": results }))
}

pub fn resolve_proxy(config: &NetworkConfig) -> Result<Option<String>> {
    match config.mode.as_str() {
        "direct" => Ok(None),
        "manual" => Ok(Some(validate_proxy(&config.url)?)),
        "auto" => {
            if let Some((_, value)) = environment_proxy(|name| std::env::var(name).ok()) {
                return Ok(Some(validate_proxy(&value)?));
            }
            system_proxy()
        }
        _ => Err(anyhow!("代理模式无效")),
    }
}

fn environment_proxy(lookup: impl Fn(&str) -> Option<String>) -> Option<(&'static str, String)> {
    ["PANOON_PROXY", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"]
        .into_iter().find_map(|name| lookup(name).filter(|value| !value.trim().is_empty()).map(|value| (name, value)))
}

/// Share the desktop's system proxy with Node without routing local IPC through it.
/// An explicit environment proxy wins, including an invalid one: never silently
/// replace a broken configuration with direct access or a different proxy.
pub(crate) fn child_proxy_environment() -> Result<Vec<(String, String)>> {
    let mut entries = Vec::new();
    if environment_proxy(|name| std::env::var(name).ok()).is_none() {
        if let Some(proxy) = system_proxy()? {
            entries.push(("PANOON_PROXY".into(), proxy));
            entries.push(("PANOON_PROXY_SOURCE".into(), "system".into()));
        }
    }
    let bypass = std::env::var("NO_PROXY").or_else(|_| std::env::var("no_proxy")).unwrap_or_default();
    entries.push(("NO_PROXY".into(), loopback_bypass(&bypass)));
    Ok(entries)
}

pub fn loopback_bypass(value: &str) -> String {
    let mut entries: Vec<_> = value.split(',').map(str::trim).filter(|entry| !entry.is_empty()).collect();
    for host in ["localhost", "127.0.0.1", "::1"] {
        if !entries.iter().any(|entry| entry.eq_ignore_ascii_case(host)) { entries.push(host); }
    }
    entries.join(",")
}

/// Keep download bypass rules aligned with the Node collection transport.
pub fn bypass_proxy(target: &reqwest::Url, no_proxy: &str) -> bool {
    let normalize = |host: &str| host.trim_matches(['[', ']']).trim_end_matches('.').to_ascii_lowercase();
    let hostname = normalize(target.host_str().unwrap_or_default());
    if hostname == "localhost" || hostname.ends_with(".localhost") || hostname == "::1"
        || hostname.parse::<std::net::Ipv4Addr>().is_ok_and(|ip| ip.is_loopback()) { return true; }
    no_proxy.split(|value: char| value == ',' || value.is_whitespace()).filter(|entry| !entry.is_empty()).any(|entry| {
        if entry == "*" { return true; }
        if let Some((base, bits)) = entry.split_once('/') {
            if let (Ok(ip), Ok(base), Ok(bits)) = (hostname.parse::<std::net::Ipv4Addr>(), base.parse::<std::net::Ipv4Addr>(), bits.parse::<u32>()) {
                if bits <= 32 {
                    let mask = if bits == 0 { 0 } else { u32::MAX << (32 - bits) };
                    return (u32::from(ip) & mask) == (u32::from(base) & mask);
                }
            }
            return false;
        }
        let (name, port) = if let Some(bracketed) = entry.strip_prefix('[') {
            let Some((name, suffix)) = bracketed.split_once(']') else { return false; };
            (name, suffix.strip_prefix(':'))
        } else if entry.matches(':').count() == 1 {
            let (name, port) = entry.rsplit_once(':').unwrap(); (name, Some(port))
        } else { (entry, None) };
        if let Some(port) = port.filter(|port| !port.is_empty()) {
            if port.parse::<u16>().ok() != target.port_or_known_default() { return false; }
        }
        let name = normalize(name.trim_start_matches("*.").trim_start_matches('.'));
        !name.is_empty() && (hostname == name || hostname.ends_with(&format!(".{name}")))
    })
}

/// Test fixtures for the all-in-plugin goldens (M0). In builds with the
/// `test-fixtures` feature, `PANOONE_TEST_FIXTURE_ORIGIN=http://127.0.0.1:<port>`
/// sends every request for a non-loopback host to
/// `<origin>/<host>[:<port>]<path>?<query>`. Release builds never contain it.
pub const TEST_FIXTURE_ORIGIN_ENV: &str = "PANOONE_TEST_FIXTURE_ORIGIN";

#[cfg(feature = "test-fixtures")]
pub fn fixture_url(url: &reqwest::Url) -> Option<reqwest::Url> {
    fixture_url_for(&std::env::var(TEST_FIXTURE_ORIGIN_ENV).ok()?, url)
}

#[cfg(not(feature = "test-fixtures"))]
pub fn fixture_url(_url: &reqwest::Url) -> Option<reqwest::Url> { None }

/// `fixture_url` for a URL held as text; returns the URL unchanged when no fixture applies.
pub fn fixture_str(url: &str) -> String {
    reqwest::Url::parse(url).ok().and_then(|parsed| fixture_url(&parsed)).map(String::from).unwrap_or_else(|| url.to_string())
}

#[cfg(any(test, feature = "test-fixtures"))]
fn is_loopback_name(host: &str) -> bool {
    let host = host.trim_matches(['[', ']']);
    host.eq_ignore_ascii_case("localhost") || host.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

/// Only a plain-HTTP loopback origin with no path is accepted, and loopback
/// targets (the service, the controller) are never rewritten.
#[cfg(any(test, feature = "test-fixtures"))]
pub(crate) fn fixture_url_for(origin: &str, url: &reqwest::Url) -> Option<reqwest::Url> {
    let origin = reqwest::Url::parse(origin).ok()?;
    if origin.scheme() != "http" || !is_loopback_name(origin.host_str()?) || origin.path() != "/" || origin.query().is_some() {
        return None;
    }
    if !matches!(url.scheme(), "http" | "https") || is_loopback_name(url.host_str()?) { return None; }
    let authority = match url.port() {
        Some(port) => format!("{}:{port}", url.host_str()?),
        None => url.host_str()?.to_string(),
    };
    let mut target = origin;
    target.set_path(&format!("/{authority}{}", url.path()));
    target.set_query(url.query());
    Some(target)
}

pub fn validate_proxy(value: &str) -> Result<String> {
    let url = reqwest::Url::parse(value.trim()).context("代理地址无效")?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none()
        || url.query().is_some() || url.fragment().is_some() || url.path() != "/"
        || !url.username().is_empty() || url.password().is_some() {
        return Err(anyhow!("代理地址需要为 http://host:port 或 https://host:port"));
    }
    Ok(url.as_str().trim_end_matches('/').to_string())
}

#[cfg(windows)]
fn system_proxy() -> Result<Option<String>> {
    use winreg::HKCU;
    let key = match HKCU.open_subkey("Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings") {
        Ok(key) => key,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    let enabled: u32 = match key.get_value("ProxyEnable") {
        Ok(value) => value,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => 0,
        Err(error) => return Err(error.into()),
    };
    if enabled == 0 { return Ok(None); }
    let server: String = key.get_value("ProxyServer")?;
    let selected = server.split(';').find_map(|part| part.trim().strip_prefix("https="))
        .or_else(|| server.split(';').find_map(|part| part.trim().strip_prefix("http=")))
        .unwrap_or(server.as_str());
    let value = if selected.contains("://") { selected.to_string() } else { format!("http://{selected}") };
    Ok(Some(validate_proxy(&value)?))
}

#[cfg(target_os = "macos")]
fn system_proxy() -> Result<Option<String>> {
    // Finder-launched apps typically have no shell proxy variables. Read the active
    // system settings each time so changes do not require restarting PanoOne.
    let output = std::process::Command::new("/usr/sbin/scutil").arg("--proxy").output()?;
    if !output.status.success() { return Err(anyhow!("Could not read macOS proxy settings")); }
    macos_web_proxy(&String::from_utf8_lossy(&output.stdout))
}

#[cfg(any(target_os = "macos", test))]
fn macos_web_proxy(settings: &str) -> Result<Option<String>> {
    let value = |key: &str| settings.lines().find_map(|line| {
        let (name, value) = line.split_once(" : ")?;
        (name.trim() == key).then(|| value.trim())
    });
    // Both system web proxy entries describe HTTP forward proxies. HTTPSEnable
    // selects the proxy for HTTPS destinations, which use CONNECT.
    for prefix in ["HTTPS", "HTTP"] {
        if value(&format!("{prefix}Enable")) != Some("1") { continue; }
        let host = value(&format!("{prefix}Proxy")).filter(|s| !s.is_empty())
            .context("Missing macOS proxy host")?;
        let port = value(&format!("{prefix}Port")).and_then(|p| p.parse::<u16>().ok())
            .filter(|p| *p > 0).context("Invalid macOS proxy port")?;
        let host = match host.parse::<std::net::Ipv6Addr>() {
            Ok(ip) => format!("[{ip}]"),
            Err(_) => host.to_string(),
        };
        return validate_proxy(&format!("http://{host}:{port}")).map(Some);
    }
    Ok(None)
}

#[cfg(not(any(windows, target_os = "macos")))]
fn system_proxy() -> Result<Option<String>> { Ok(None) }

#[cfg(test)]
mod tests {
    #[test]
    fn fixture_url_sends_only_remote_hosts_to_a_loopback_origin() {
        let url = |value: &str| reqwest::Url::parse(value).unwrap();
        let origin = "http://127.0.0.1:8123";
        assert_eq!(
            super::fixture_url_for(origin, &url("https://www.google.com/maps/photometa/v1?authuser=0&pb=!1s%2Fabc")).unwrap().as_str(),
            "http://127.0.0.1:8123/www.google.com/maps/photometa/v1?authuser=0&pb=!1s%2Fabc"
        );
        assert_eq!(super::fixture_url_for(origin, &url("https://example.com:8443/a")).unwrap().as_str(), "http://127.0.0.1:8123/example.com:8443/a");
        assert_eq!(super::fixture_url_for("http://localhost:9", &url("http://graph.mapillary.com/1")).unwrap().as_str(), "http://localhost:9/graph.mapillary.com/1");
        assert!(super::fixture_url_for(origin, &url("http://127.0.0.1:5000/health")).is_none());
        assert!(super::fixture_url_for(origin, &url("http://localhost:5000/health")).is_none());
        assert!(super::fixture_url_for(origin, &url("http://[::1]:5000/health")).is_none());
        assert!(super::fixture_url_for("http://192.168.1.2:8123", &url("https://www.google.com/")).is_none());
        assert!(super::fixture_url_for("https://127.0.0.1:8123", &url("https://www.google.com/")).is_none());
        assert!(super::fixture_url_for("http://127.0.0.1:8123/prefix", &url("https://www.google.com/")).is_none());
        assert!(super::fixture_url_for("not a url", &url("https://www.google.com/")).is_none());
    }

    use super::*;

    #[test]
    fn macos_web_proxy_prefers_https_and_ignores_disabled_entries() {
        let settings = "HTTPEnable : 1\n  HTTPProxy : localhost\n  HTTPPort : 8080\n  HTTPSEnable : 1\n  HTTPSProxy : 127.0.0.1\n  HTTPSPort : 7897";
        assert_eq!(macos_web_proxy(settings).unwrap().as_deref(), Some("http://127.0.0.1:7897"));
        assert_eq!(macos_web_proxy(&settings.replace("HTTPSEnable : 1", "HTTPSEnable : 0")).unwrap().as_deref(), Some("http://localhost:8080"));
        assert_eq!(macos_web_proxy("HTTPEnable : 0\nSOCKSEnable : 1").unwrap(), None);
        assert_eq!(macos_web_proxy("HTTPEnable : 1\nHTTPProxy : ::1\nHTTPPort : 80").unwrap().as_deref(), Some("http://[::1]"));
        assert!(macos_web_proxy(&settings.replace("7897", "0")).is_err());
    }

    #[test]
    fn proxy_environment_priority_and_all_proxy_are_explicit() {
        let lookup = |key: &str| match key {
            "PANOON_PROXY" => Some("http://127.0.0.1:7897".to_string()),
            "HTTPS_PROXY" => Some("http://127.0.0.1:7890".to_string()),
            _ => None,
        };
        assert_eq!(environment_proxy(lookup).unwrap().0, "PANOON_PROXY");
        assert_eq!(environment_proxy(|key| (key == "all_proxy").then(|| "http://127.0.0.1:7897".into())).unwrap().0, "all_proxy");
        assert!(environment_proxy(|_| Some(" ".into())).is_none());
    }

    #[test]
    fn local_control_bypass_preserves_user_destinations() {
        assert_eq!(loopback_bypass("example.org, localhost"), "example.org,localhost,127.0.0.1,::1");
        assert_eq!(loopback_bypass("*"), "*,localhost,127.0.0.1,::1");
        assert!(validate_proxy("socks5://127.0.0.1:1080").is_err());
        assert!(validate_proxy("http://127.0.0.1:7897/path").is_err());
    }

    #[test]
    fn download_bypass_supports_collection_host_port_and_cidr_rules() {
        for (url, rules, expected) in [
            ("https://www.google.com/test", "*.google.com other.org", true),
            ("https://www.google.com/test", "google.com:443", true),
            ("https://www.google.com/test", "google.com:80", false),
            ("https://badgoogle.com/test", "google.com", false),
            ("http://10.2.3.4/test", "10.0.0.0/8", true),
            ("http://11.2.3.4/test", "10.0.0.0/8", false),
            ("http://[::1]:8787/health", "", true),
            ("http://127.2.3.4/health", "", true),
            ("https://anywhere.example/", "*", true),
        ] { assert_eq!(bypass_proxy(&reqwest::Url::parse(url).unwrap(), rules), expected, "{url}: {rules}"); }
    }
}
