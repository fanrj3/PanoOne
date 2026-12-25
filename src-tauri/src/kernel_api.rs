//! Kernel API v2 client side (design §5.5): principal tokens and the
//! loopback `/v2` routes. Free of `tauri` types, so `panoon-tui` uses it too.
//!
//! The service keeps its token files in the user's kernel directory, under
//! `tokens/<port>/`, and approvals there too
//! (`service-runtime/kernel-api/kernel-api.js`, `defaultKernelDir`). This
//! module resolves the same directory.

use std::{collections::HashSet, ffi::OsString, fs, path::PathBuf, time::Duration};

use base64::Engine;
use rand::RngCore;
use reqwest::{Client, Method, RequestBuilder};
use serde_json::{json, Value};

use crate::service::{normalize_server_url, server_url_is_loopback};

/// The environment variable that carries the desktop shell's token to the service it starts.
pub const DESKTOP_TOKEN_ENV: &str = "PANOONE_KERNEL_TOKEN";

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
/// An install request downloads, unpacks and verifies a package of up to 512 MiB.
const INSTALL_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const SOURCE_LOOKUP_TIMEOUT: Duration = Duration::from_secs(30 * 60);
const SOURCE_ESTIMATE_TIMEOUT: Duration = Duration::from_secs(65);

fn timeout_for(method: &Method, path: &str) -> Duration {
    let route = path.split('?').next().unwrap_or_default();
    if method == Method::POST && route == "/v2/plugins/installs" {
        INSTALL_TIMEOUT
    } else if method == Method::POST
        && route.strip_prefix("/v2/sources/")
            .and_then(|suffix| suffix.strip_suffix("/lookup"))
            .is_some_and(|source| !source.is_empty() && !source.contains('/'))
    {
        SOURCE_LOOKUP_TIMEOUT
    } else if method == Method::POST
        && route.strip_prefix("/v2/sources/")
            .and_then(|suffix| suffix.strip_suffix("/estimate"))
            .is_some_and(|source| source_namespace(source).is_ok())
    {
        SOURCE_ESTIMATE_TIMEOUT
    } else {
        REQUEST_TIMEOUT
    }
}

/// The user's kernel directory: `PANOONE_KERNEL_DIR`, or the platform default.
pub fn kernel_dir() -> Result<PathBuf, String> {
    kernel_dir_from(|name| std::env::var_os(name), std::env::consts::OS)
}

fn kernel_dir_from(var: impl Fn(&str) -> Option<OsString>, os: &str) -> Result<PathBuf, String> {
    let var = |name: &str| var(name).filter(|value| !value.is_empty());
    if let Some(dir) = var("PANOONE_KERNEL_DIR") {
        return Ok(PathBuf::from(dir));
    }
    let home = || {
        var(if os == "windows" { "USERPROFILE" } else { "HOME" })
            .map(PathBuf::from)
            .ok_or_else(|| "Could not determine the home directory for the PanoOne kernel directory.".to_string())
    };
    Ok(match os {
        "windows" => match var("LOCALAPPDATA") {
            Some(dir) => PathBuf::from(dir),
            None => home()?.join("AppData").join("Local"),
        }
        .join("PanoOne")
        .join("kernel"),
        "macos" => home()?.join("Library").join("Application Support").join("PanoOne").join("kernel"),
        _ => match var("XDG_STATE_HOME") {
            Some(dir) => PathBuf::from(dir),
            None => home()?.join(".local").join("state"),
        }
        .join("panoone")
        .join("kernel"),
    })
}

/// The token file of principal `kind` (`cli` or `mcp`) for the service on `port`.
pub fn token_file(kernel_dir: &std::path::Path, port: u16, kind: &str) -> PathBuf {
    kernel_dir.join("tokens").join(port.to_string()).join(format!("{kind}.token"))
}

/// A new random principal token, as the service issues them.
pub fn generate_token(kind: &str) -> String {
    let mut bytes = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    format!("pko_{kind}_{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes))
}

/// The message for a refused `/v2` request: `{"error": {"code", "message"}}`.
pub fn error_message(status: u16, body: &Value) -> String {
    let code = body["error"]["code"].as_str().unwrap_or("http_error");
    let message = body["error"]["message"].as_str().unwrap_or("the Kernel API refused the request");
    format!("{message} ({code}, HTTP {status})")
}

/// A `/v2` client authenticated as one principal.
pub struct KernelClient {
    base: String,
    token: String,
    client: Client,
}

impl KernelClient {
    /// A client for the service at `server_url`, which must be on this machine,
    /// with the CLI token that service wrote for its port.
    pub fn for_cli(server_url: &str) -> Result<Self, String> {
        let base = normalize_server_url(server_url);
        if !server_url_is_loopback(&base) {
            return Err(format!(
                "The Kernel API answers callers on the same machine only, and {base} is not a loopback address. Run panoon-tui on the machine that runs the service."
            ));
        }
        let port = reqwest::Url::parse(&base)
            .ok()
            .and_then(|url| url.port_or_known_default())
            .ok_or_else(|| format!("{base} has no port"))?;
        let path = token_file(&kernel_dir()?, port, "cli");
        let token = fs::read_to_string(&path).map_err(|error| {
            format!(
                "Could not read the CLI token {}: {error}. Is a PanoOne service of version 0.7 or later running on port {port}?",
                path.display()
            )
        })?;
        Self::new(&base, token.trim())
    }

    /// A client with a token the caller already holds.
    pub fn new(server_url: &str, token: &str) -> Result<Self, String> {
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(REQUEST_TIMEOUT)
            .build()
            .map_err(|error| format!("Failed to build the Kernel API client: {error}"))?;
        Ok(Self { base: normalize_server_url(server_url), token: token.to_string(), client })
    }

    pub async fn get(&self, path: &str) -> Result<Value, String> {
        self.send(self.client.get(format!("{}{path}", self.base))).await
    }

    pub async fn post(&self, path: &str, body: &Value) -> Result<Value, String> {
        let request = self.client.post(format!("{}{path}", self.base)).timeout(timeout_for(&Method::POST, path));
        self.send(request.json(body)).await
    }

    /// Any route: the status and JSON body whatever the status, so callers can
    /// read error codes and install problems.
    pub async fn request(&self, method: &str, path: &str, body: Option<&Value>) -> Result<(u16, Value), String> {
        let method = Method::from_bytes(method.as_bytes()).map_err(|_| format!("{method} is not an HTTP method"))?;
        let mut request = self
            .client
            .request(method.clone(), format!("{}{path}", self.base))
            .timeout(timeout_for(&method, path))
            .bearer_auth(&self.token);
        if let Some(body) = body {
            request = request.json(body);
        }
        let response = request
            .send()
            .await
            .map_err(|error| format!("Could not reach the PanoOne service at {}: {error}", self.base))?;
        let status = response.status().as_u16();
        Ok((status, response.json::<Value>().await.unwrap_or(Value::Null)))
    }

    pub async fn delete(&self, path: &str) -> Result<Value, String> {
        self.send(self.client.delete(format!("{}{path}", self.base))).await
    }

    async fn send(&self, request: RequestBuilder) -> Result<Value, String> {
        let response = request
            .bearer_auth(&self.token)
            .send()
            .await
            .map_err(|error| format!("Could not reach the PanoOne service at {}: {error}", self.base))?;
        let status = response.status();
        let body = response.json::<Value>().await.unwrap_or(Value::Null);
        if status.is_success() {
            Ok(body)
        } else {
            Err(error_message(status.as_u16(), &body))
        }
    }
}

/// The Kernel API takes ID text of up to 4 MiB per `parse-ids` call
/// (`MAX_ID_TEXT_BODY_BYTES` in kernel-api.js).
const PARSE_BODY_BYTES: usize = 4 * 1024 * 1024;
/// Line text goes to `parse-ids` in parts of at most this size.
pub const PARSE_CHUNK_BYTES: usize = 1024 * 1024;

/// A line that a source plugin could not read as an ID.
#[derive(Debug, Clone)]
pub struct InvalidSourceLine {
    /// The caller's name for the text (a file), absent for inline text.
    pub label: Option<String>,
    /// 1-based line number in that text.
    pub line: usize,
    pub source: String,
    pub reason: String,
}

/// IDs that a source plugin read from several texts.
#[derive(Debug, Default)]
pub struct ParsedSourceIds {
    /// Unique IDs in input order.
    pub ids: Vec<String>,
    /// IDs given again after their first appearance.
    pub duplicates: usize,
    pub invalid: Vec<InvalidSourceLine>,
}

/// Splits ID text into `parse-ids` calls: a JSON document stays whole, so
/// the plugin reads its structure, and line text is cut at line ends.
pub fn id_text_chunks(text: &str) -> Result<Vec<&str>, String> {
    if text.trim_start_matches('\u{feff}').trim_start().starts_with(['[', '{']) {
        // The request carries the document as one JSON string.
        if serde_json::to_string(text).map_or(usize::MAX, |escaped| escaped.len()) > PARSE_BODY_BYTES - 64 {
            return Err("JSON ID files over 4 MiB are not supported; list one ID per line instead".to_string());
        }
        return Ok(vec![text]);
    }
    let mut chunks = Vec::new();
    let mut rest = text;
    while rest.len() > PARSE_CHUNK_BYTES {
        let mut end = PARSE_CHUNK_BYTES;
        while !rest.is_char_boundary(end) {
            end -= 1;
        }
        let cut = rest[..end].rfind('\n').map(|index| index + 1).ok_or("an ID line is longer than 1 MiB")?;
        chunks.push(&rest[..cut]);
        rest = &rest[cut..];
    }
    if !rest.is_empty() {
        chunks.push(rest);
    }
    Ok(chunks)
}

pub fn source_namespace(provider: &str) -> Result<&str, String> {
    let namespace = if provider == "google" { "gsv" } else { provider };
    let mut bytes = namespace.bytes();
    if namespace.len() > 64 || !bytes.next().is_some_and(|byte| byte.is_ascii_lowercase())
        || !bytes.all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'-'))
    {
        return Err(format!("无效的数据源名称 {provider}"));
    }
    Ok(namespace)
}

/// Reads IDs from `texts` (a label and the text) with the plugin of the
/// source `namespace` (`POST /v2/sources/{namespace}/parse-ids`).
pub async fn parse_source_ids(
    client: &KernelClient,
    namespace: &str,
    texts: &[(Option<String>, String)],
) -> Result<ParsedSourceIds, String> {
    let namespace = source_namespace(namespace)?;
    let path = format!("/v2/sources/{namespace}/parse-ids");
    let mut parsed = ParsedSourceIds::default();
    let mut seen = HashSet::new();
    for (label, text) in texts {
        let mut first_line = 0;
        for chunk in id_text_chunks(text)? {
            let result = client.post(&path, &json!({"text": chunk})).await?;
            parsed.duplicates += result["duplicates"].as_u64().unwrap_or(0) as usize;
            for id in result["ids"].as_array().into_iter().flatten().filter_map(Value::as_str) {
                if seen.insert(id.to_string()) {
                    parsed.ids.push(id.to_string());
                } else {
                    parsed.duplicates += 1;
                }
            }
            for invalid in result["invalid"].as_array().into_iter().flatten() {
                parsed.invalid.push(InvalidSourceLine {
                    label: label.clone(),
                    line: first_line + invalid["line"].as_u64().unwrap_or(0) as usize,
                    source: invalid["source"].as_str().unwrap_or_default().to_string(),
                    reason: invalid["reason"].as_str().unwrap_or("INVALID_PANO_ID_TYPE").to_string(),
                });
            }
            first_line += chunk.matches('\n').count();
        }
    }
    Ok(parsed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::HashMap;

    fn env(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<OsString> {
        let map: HashMap<String, OsString> = pairs.iter().map(|(k, v)| (k.to_string(), OsString::from(v))).collect();
        move |name| map.get(name).cloned()
    }

    #[test]
    fn kernel_dir_matches_the_service() {
        assert_eq!(kernel_dir_from(env(&[("PANOONE_KERNEL_DIR", "/k")]), "linux").unwrap(), PathBuf::from("/k"));
        assert_eq!(
            kernel_dir_from(env(&[("LOCALAPPDATA", "/local")]), "windows").unwrap(),
            PathBuf::from("/local").join("PanoOne").join("kernel")
        );
        assert_eq!(
            kernel_dir_from(env(&[("USERPROFILE", "/u")]), "windows").unwrap(),
            PathBuf::from("/u").join("AppData").join("Local").join("PanoOne").join("kernel")
        );
        assert_eq!(
            kernel_dir_from(env(&[("HOME", "/h")]), "macos").unwrap(),
            PathBuf::from("/h").join("Library").join("Application Support").join("PanoOne").join("kernel")
        );
        assert_eq!(
            kernel_dir_from(env(&[("XDG_STATE_HOME", "/state"), ("HOME", "/h")]), "linux").unwrap(),
            PathBuf::from("/state").join("panoone").join("kernel")
        );
        assert_eq!(
            kernel_dir_from(env(&[("XDG_STATE_HOME", ""), ("HOME", "/h")]), "linux").unwrap(),
            PathBuf::from("/h").join(".local").join("state").join("panoone").join("kernel")
        );
        assert!(kernel_dir_from(env(&[]), "linux").is_err());
    }

    #[test]
    fn token_files_are_per_port() {
        assert_eq!(
            token_file(&PathBuf::from("/k"), 8787, "cli"),
            PathBuf::from("/k").join("tokens").join("8787").join("cli.token")
        );
    }

    #[test]
    fn generated_tokens_are_long_and_distinct() {
        let first = generate_token("desktop");
        assert!(first.starts_with("pko_desktop_"));
        assert!(first.len() >= 32 + 12);
        assert_ne!(first, generate_token("desktop"));
    }

    #[test]
    fn errors_name_their_code() {
        assert_eq!(
            error_message(403, &json!({"error": {"code": "self_approval", "message": "no"}})),
            "no (self_approval, HTTP 403)"
        );
        assert_eq!(error_message(502, &Value::Null), "the Kernel API refused the request (http_error, HTTP 502)");
    }

    #[test]
    fn the_cli_client_refuses_remote_services() {
        let error = KernelClient::for_cli("http://192.168.1.20:8787").err().unwrap();
        assert!(error.contains("not a loopback address"), "{error}");
    }

    #[test]
    fn id_text_splits_lines_and_keeps_json_documents_whole() {
        let line = format!("{}\n", "a".repeat(22));
        let text = line.repeat(PARSE_CHUNK_BYTES / line.len() * 2 + 3);
        let chunks = id_text_chunks(&text).unwrap();
        assert!(chunks.len() >= 3);
        assert!(chunks.iter().all(|chunk| chunk.len() <= PARSE_CHUNK_BYTES && chunk.ends_with('\n')));
        assert_eq!(chunks.concat(), text);
        let json = format!("[{}]", "\"aaaaaaaaaaaaaaaaaaaaaa\",".repeat(PARSE_CHUNK_BYTES / 20));
        assert_eq!(id_text_chunks(&json).unwrap(), vec![json.as_str()]);
        let huge = format!("[{}]", "\"aaaaaaaaaaaaaaaaaaaaaa\",".repeat(PARSE_BODY_BYTES / 20));
        assert!(id_text_chunks(&huge).is_err());
    }
}
