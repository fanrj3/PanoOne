use keyring::{Entry, Error};
use hmac::{Hmac, Mac};
use sha2::Sha256;
use std::io::Read;
use std::process::Command;
use std::sync::{Arc, Mutex, atomic::{AtomicBool, Ordering}};
use std::time::Duration;
use tiny_http::{Header, Method, Response, Server};

static CREDENTIAL_ACCESS: Mutex<()> = Mutex::new(());
const MAPILLARY_CREDENTIAL_PATH: &str = "/mapillary/accessToken";
const MAPILLARY_STATUS_PATH: &str = "/mapillary/accessToken/status";
const MAX_CREDENTIAL_BYTES: usize = 4096;

fn entry(service: &str, account: &str) -> Result<Entry, String> {
    Entry::new(service, account)
        .map_err(|_| "无法访问系统凭据管理器".to_string())
}

fn current_entry() -> Result<Entry, String> {
    entry("panoone/mapillary", "accessToken")
}

fn legacy_entry() -> Result<Entry, String> {
    entry("PanoOn", "mapillary-access-token")
}

fn read_entry(credential: &Entry) -> Result<Option<String>, String> {
    match credential.get_password() {
        Ok(value) => Ok(Some(value)),
        Err(Error::NoEntry) => Ok(None),
        Err(_) => Err("无法从系统凭据管理器读取 Mapillary API key".to_string()),
    }
}

fn read_mapillary_token() -> Result<Option<String>, String> {
    let _guard = CREDENTIAL_ACCESS.lock().map_err(|_| "凭据管理器访问状态无效".to_string())?;
    let current = current_entry()?;
    read_or_migrate(&current, legacy_entry)
}

fn read_or_migrate(current: &Entry, legacy: impl FnOnce() -> Result<Entry, String>) -> Result<Option<String>, String> {
    if let Some(value) = read_entry(current)? {
        return Ok(Some(value));
    }
    let legacy = read_entry(&legacy()?)?;
    if let Some(value) = &legacy {
        current.set_password(value).map_err(|_| "无法迁移已保存的 Mapillary API key".to_string())?;
    }
    Ok(legacy)
}

fn authorization_proof(value: &str) -> Hmac<Sha256> {
    let mut mac = Hmac::<Sha256>::new_from_slice(value.as_bytes()).expect("HMAC accepts any key length");
    mac.update(b"panoone-desktop-credential-broker");
    mac
}

pub(crate) async fn saved_mapillary_token() -> Result<Option<String>, String> {
    let stored = tokio::task::spawn_blocking(read_mapillary_token)
        .await.map_err(|_| "读取 Mapillary API key 的任务失败".to_string())??;
    if let Some(value) = &stored {
        crate::observability::redaction::register_secret(value);
    }
    Ok(stored)
}

pub(crate) async fn apply_mapillary_download_credential(config: &mut crate::core::JobConfig) -> Result<(), String> {
    if config.provider == "mapillary" && config.mapillary.access_token.trim().is_empty() {
        match saved_mapillary_token().await {
            Ok(stored) => config.mapillary.access_token = stored.unwrap_or_default(),
            Err(error) if crate::core::validate_download_source(config).is_err() => return Err(error),
            Err(_) => {} // Existing image links can work without the keychain.
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn get_mapillary_credential_status() -> Result<&'static str, String> {
    let stored = tokio::task::spawn_blocking(read_mapillary_token)
        .await.map_err(|_| "读取 Mapillary API key 的任务失败".to_string())??;
    Ok(if stored.is_some() { "present" } else { "absent" })
}

#[tauri::command]
pub async fn save_mapillary_token(token: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || write_mapillary_token(&token))
        .await.map_err(|_| "保存 Mapillary API key 的任务失败".to_string())?
}

fn write_mapillary_token(token: &str) -> Result<(), String> {
    let token = token.trim();
    if token.len() > MAX_CREDENTIAL_BYTES || token.chars().any(char::is_control) {
        return Err("Mapillary API key 格式不正确".to_string());
    }
    let _guard = CREDENTIAL_ACCESS.lock().map_err(|_| "凭据管理器访问状态无效".to_string())?;
    let credential = current_entry()?;
    if token.is_empty() {
        // Clear the migration source first so an interrupted deletion cannot resurrect it.
        for entry in [legacy_entry()?, credential] {
            match entry.delete_credential() {
                Ok(()) | Err(Error::NoEntry) => {}
                Err(_) => return Err("无法删除已保存的 Mapillary API key".to_string()),
            }
        }
        Ok(())
    } else {
        credential.set_password(token).map_err(|_| "无法将 Mapillary API key 保存至系统凭据管理器".to_string())
    }
}

pub(crate) struct ControllerCredentials {
    server: Arc<Server>,
    stopping: Arc<AtomicBool>,
}

impl ControllerCredentials {
    pub(crate) fn attach(command: &mut Command) -> Result<Self, String> {
        let token = crate::kernel_api::generate_token("credential");
        let broker = Self::start(&token, read_mapillary_token, write_mapillary_token)?;
        command.env("PANOONE_DESKTOP_CREDENTIAL_BROKER", serde_json::json!({
            "port": broker.server.server_addr().to_ip().expect("TCP listener").port(),
            "token": token,
        }).to_string());
        Ok(broker)
    }

    fn start(
        token: &str,
        read: impl Fn() -> Result<Option<String>, String> + Send + 'static,
        write: impl Fn(&str) -> Result<(), String> + Send + 'static,
    ) -> Result<Self, String> {
        let server = Arc::new(Server::http(("127.0.0.1", 0))
            .map_err(|error| format!("Could not start the local credential broker: {error}"))?);
        let stopping = Arc::new(AtomicBool::new(false));
        let host = server.server_addr().to_ip().expect("TCP listener").to_string();
        let expected = authorization_proof(&format!("Bearer {token}")).finalize().into_bytes();
        std::thread::Builder::new().name("controller-credentials".into()).spawn({
            let server = server.clone();
            let stopping = stopping.clone();
            move || {
                while !stopping.load(Ordering::Acquire) {
                    let mut request = match server.recv_timeout(Duration::from_millis(200)) {
                        Ok(Some(request)) => request,
                        Ok(None) => continue,
                        Err(_) => break,
                    };
                    if stopping.load(Ordering::Acquire) { break; }
                    let header = |name| request.headers().iter()
                        .find(|header| header.field.equiv(name)).map(|header| header.value.as_str());
                    let authorized = header("Host") == Some(host.as_str())
                        && header("Origin").is_none()
                        && header("Authorization").is_some_and(|value| authorization_proof(value).verify_slice(&expected).is_ok());
                    let (status, body) = if !authorized {
                        (401, String::new())
                    } else {
                        match (request.method(), request.url()) {
                            (&Method::Get, MAPILLARY_CREDENTIAL_PATH) => match read() {
                                Ok(Some(value)) => (200, value),
                                Ok(None) => (204, String::new()),
                                Err(_) => (503, String::new()),
                            },
                            (&Method::Get, MAPILLARY_STATUS_PATH) => match read() {
                                Ok(Some(_)) => (200, "present".to_owned()),
                                Ok(None) => (200, "absent".to_owned()),
                                Err(_) => (503, String::new()),
                            },
                            (&Method::Put, MAPILLARY_CREDENTIAL_PATH) => {
                                let mut body = String::new();
                                let status = if request.body_length().is_none_or(|length| length > MAX_CREDENTIAL_BYTES)
                                    || request.as_reader().take(MAX_CREDENTIAL_BYTES as u64 + 1).read_to_string(&mut body).is_err()
                                    || body.len() > MAX_CREDENTIAL_BYTES || body.chars().any(char::is_control) {
                                    400
                                } else if write(&body).is_ok() {
                                    204
                                } else {
                                    503
                                };
                                (status, String::new())
                            }
                            _ => (404, String::new()),
                        }
                    };
                    let _ = request.respond(Response::from_string(body).with_status_code(status)
                        .with_header(Header::from_bytes("Cache-Control", "no-store").expect("valid header")));
                }
            }
        }).map_err(|error| format!("Could not run the local credential broker: {error}"))?;
        Ok(Self { server, stopping })
    }
}

impl Drop for ControllerCredentials {
    fn drop(&mut self) {
        self.stopping.store(true, Ordering::Release);
        self.server.unblock();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn copies_legacy_keychain_entry_and_prefers_the_current_value() {
        let current = Entry::new_with_credential(Box::new(keyring::mock::MockCredential::default()));
        let legacy = Entry::new_with_credential(Box::new(keyring::mock::MockCredential::default()));
        legacy.set_password("fixture-legacy").unwrap();
        assert_eq!(read_or_migrate(&current, || Ok(legacy)).unwrap().as_deref(), Some("fixture-legacy"));
        assert_eq!(current.get_password().unwrap(), "fixture-legacy");
        current.set_password("fixture-updated").unwrap();
        assert_eq!(read_or_migrate(&current, || panic!("no legacy lookup")).unwrap().as_deref(), Some("fixture-updated"));
    }

    #[tokio::test]
    async fn broker_checks_authentication_and_reads_the_current_value_each_time() {
        let value = Arc::new(Mutex::new(Some("first-fixture".to_owned())));
        let broker = ControllerCredentials::start("broker-fixture",
            {
                let value = value.clone();
                move || Ok(value.lock().unwrap().clone())
            },
            move |token| {
                *value.lock().unwrap() = (!token.is_empty()).then(|| token.to_owned());
                Ok(())
            },
        ).unwrap();
        let base = format!("http://{}", broker.server.server_addr().to_ip().unwrap());
        let url = format!("{base}{MAPILLARY_CREDENTIAL_PATH}");
        let client = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(2)).build().unwrap();
        assert_eq!(client.get(&url).send().await.unwrap().status(), 401);
        assert_eq!(client.get(&url).bearer_auth("incorrect-fixture").send().await.unwrap().status(), 401);
        assert_eq!(client.get(&url).bearer_auth("broker-fixture").header("Origin", &base).send().await.unwrap().status(), 401);
        assert_eq!(client.get(&url).bearer_auth("broker-fixture").header("Host", "elsewhere").send().await.unwrap().status(), 401);
        assert_eq!(client.post(&url).bearer_auth("broker-fixture").send().await.unwrap().status(), 404);
        let first = client.get(&url).bearer_auth("broker-fixture").send().await.unwrap();
        assert_eq!(first.headers()["cache-control"], "no-store");
        assert_eq!(first.text().await.unwrap(), "first-fixture");
        let status = client.get(format!("{base}{MAPILLARY_STATUS_PATH}")).bearer_auth("broker-fixture").send().await.unwrap();
        assert_eq!(status.text().await.unwrap(), "present");
        assert_eq!(client.put(&url).bearer_auth("broker-fixture").body("second-fixture").send().await.unwrap().status(), 204);
        let second = client.get(&url).bearer_auth("broker-fixture").send().await.unwrap();
        assert_eq!(second.text().await.unwrap(), "second-fixture");
        assert_eq!(client.put(&url).bearer_auth("broker-fixture").header("Content-Length", "0").send().await.unwrap().status(), 204);
        assert_eq!(client.get(&url).bearer_auth("broker-fixture").send().await.unwrap().status(), 204);
        let status = client.get(format!("{base}{MAPILLARY_STATUS_PATH}")).bearer_auth("broker-fixture").send().await.unwrap();
        assert_eq!(status.text().await.unwrap(), "absent");
    }
}
