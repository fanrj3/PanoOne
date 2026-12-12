//! Pairing-code based LAN discovery shared by the desktop and Worker CLI.
//! UDP replies are authenticated and the HTTP handshake is still authoritative.

use std::collections::BTreeMap;
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::net::UdpSocket;

pub const DISCOVERY_PORT: u16 = 48787;
pub const DISCOVERY_MULTICAST_ADDRESS: Ipv4Addr = Ipv4Addr::new(239, 255, 78, 79);
pub const DEFAULT_RELAY_LOOKUP_URL: &str = "https://api.rjfan.org/panoon/discovery/v1/controllers/lookup";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredController {
    pub server_url: String,
    pub controller_id: String,
    pub controller_name: String,
    pub protocol_version: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingDiagnostic {
    pub stage: String,
    pub status: String,
    pub message: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairingReport {
    pub ok: bool,
    pub server_url: String,
    pub controller_id: String,
    pub controller_name: String,
    pub protocol_version: String,
    pub latency_ms: u64,
    pub discovery_method: String,
    pub diagnostics: Vec<PairingDiagnostic>,
    pub message: String,
}

impl PairingReport {
    fn diagnostic(&mut self, stage: &str, status: &str, message: impl Into<String>) {
        self.diagnostics.push(PairingDiagnostic {
            stage: stage.to_owned(),
            status: status.to_owned(),
            message: message.into(),
        });
    }

    fn fail(mut self, stage: &str, message: impl Into<String>) -> Self {
        self.message = message.into();
        self.diagnostic(stage, "failed", self.message.clone());
        self
    }
}

// HMAC-SHA256 per RFC 2104. sha2 already belongs to the portable Worker build.
fn hmac_sha256(code: &str, message: &str) -> String {
    let mut key = [0_u8; 64];
    if code.len() > key.len() {
        key[..32].copy_from_slice(&Sha256::digest(code.as_bytes()));
    } else {
        key[..code.len()].copy_from_slice(code.as_bytes());
    }
    let mut inner_key = key;
    let mut outer_key = key;
    for value in &mut inner_key {
        *value ^= 0x36;
    }
    for value in &mut outer_key {
        *value ^= 0x5c;
    }
    let mut inner = Sha256::new();
    inner.update(inner_key);
    inner.update(message.as_bytes());
    let mut outer = Sha256::new();
    outer.update(outer_key);
    outer.update(inner.finalize());
    outer
        .finalize()
        .iter()
        .map(|value| format!("{value:02x}"))
        .collect()
}

fn equal_proof(received: &str, expected: &str) -> bool {
    received.len() == expected.len()
        && received
            .bytes()
            .zip(expected.bytes())
            .fold(0_u8, |diff, (left, right)| {
                diff | (left.to_ascii_lowercase() ^ right)
            })
            == 0
}

fn verified_reply(
    packet: &[u8],
    source: SocketAddr,
    code: &str,
    nonce: &str,
) -> Option<DiscoveredController> {
    if packet.len() > 2048 || !source.is_ipv4() {
        return None;
    }
    let value: Value = serde_json::from_slice(packet).ok()?;
    if value["type"] != "panoon-controller" || value["version"] != 1 || value["nonce"] != nonce {
        return None;
    }
    let controller_id = value["controllerId"].as_str()?;
    if controller_id.is_empty() || controller_id.len() > 128 {
        return None;
    }
    let port = u16::try_from(value["port"].as_u64()?)
        .ok()
        .filter(|port| *port > 0)?;
    let proof = hmac_sha256(
        code,
        &format!("panoon-controller-v1:{nonce}:{controller_id}:{port}"),
    );
    if !equal_proof(value["proof"].as_str()?, &proof) {
        return None;
    }
    Some(DiscoveredController {
        // Never trust an advertised hostname: use the authenticated packet's source.
        server_url: format!("http://{}:{port}", source.ip()),
        controller_id: controller_id.to_owned(),
        controller_name: value["name"]
            .as_str()
            .unwrap_or("PanoOn Controller")
            .chars()
            .take(80)
            .collect(),
        protocol_version: value["protocolVersion"]
            .as_str()
            .unwrap_or_default()
            .to_owned(),
    })
}

async fn discover_at(
    code: &str,
    expected_id: Option<&str>,
    destinations: &[SocketAddr],
    budget: Duration,
) -> Result<DiscoveredController, String> {
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))
        .await
        .map_err(|_| "无法建立局域网发现通道，请检查系统网络权限。".to_owned())?;
    socket
        .set_broadcast(true)
        .map_err(|_| "系统未允许局域网广播，请检查防火墙设置。".to_owned())?;
    let nonce = uuid::Uuid::new_v4().simple().to_string();
    let request = serde_json::to_vec(&json!({
        "type": "panoon-discover", "version": 1, "nonce": nonce,
        "proof": hmac_sha256(code, &format!("panoon-discover-v1:{nonce}")),
    }))
    .map_err(|error| error.to_string())?;
    let deadline = tokio::time::Instant::now() + budget;
    let mut retry = tokio::time::interval(Duration::from_millis(550));
    let mut buffer = [0_u8; 4096];
    let mut controllers: BTreeMap<String, DiscoveredController> = BTreeMap::new();
    let mut sent = false;
    loop {
        tokio::select! {
            _ = tokio::time::sleep_until(deadline) => break,
            _ = retry.tick() => {
                for target in destinations {
                    sent |= socket.send_to(&request, target).await.is_ok();
                }
            },
            received = socket.recv_from(&mut buffer) => {
                let Ok((length, source)) = received else { continue; };
                let Some(controller) = verified_reply(&buffer[..length], source, code, &nonce) else { continue; };
                if expected_id.is_some_and(|id| id != controller.controller_id) { continue; }
                // Prefer the LAN address over a loopback answer from the same controller.
                let previous_loopback = controllers.get(&controller.controller_id)
                    .is_some_and(|item| item.server_url.starts_with("http://127."));
                if previous_loopback || !controllers.contains_key(&controller.controller_id) {
                    controllers.insert(controller.controller_id.clone(), controller);
                }
                if expected_id.is_some() { break; }
            },
        }
    }
    if !sent {
        return Err(
            "无法发送局域网发现请求，请确认已连接 Wi-Fi 或网线并允许 PanoOn 访问专用网络。"
                .to_owned(),
        );
    }
    match controllers.len() {
        0 => Err("未发现使用此配对码的主控。请核对配对码、确认两端在同一局域网并已开启主控；如路由器启用了访客隔离或防火墙拦截发现，可在高级连接中填写主控地址。".to_owned()),
        1 => Ok(controllers.into_values().next().unwrap()),
        _ => Err("局域网内有多个主控使用相同配对码。请在主控端修改配对码，或在高级连接中指定主控地址。".to_owned()),
    }
}


/// Discover the current IP of a controller without storing its LAN address.
pub async fn discover_controller(
    pairing_code: &str,
    expected_controller_id: Option<&str>,
) -> Result<DiscoveredController, String> {
    let code = crate::runtime::service_supervisor::validate_pairing_code(pairing_code)?;
    discover_at(
        &code,
        expected_controller_id,
        &[
            SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::BROADCAST, DISCOVERY_PORT)),
            SocketAddr::V4(SocketAddrV4::new(
                DISCOVERY_MULTICAST_ADDRESS,
                DISCOVERY_PORT,
            )),
            SocketAddr::V4(SocketAddrV4::new(Ipv4Addr::LOCALHOST, DISCOVERY_PORT)),
        ],
        Duration::from_millis(2800),
    )
    .await
}

fn relay_lookup_url_from(configured: Option<&str>) -> Option<String> {
    let configured = configured.map(str::trim).filter(|value| !value.is_empty());
    let value = configured.unwrap_or(DEFAULT_RELAY_LOOKUP_URL);
    if value == "0" || value.eq_ignore_ascii_case("off") { return None; }
    if let Ok(mut url) = reqwest::Url::parse(value) {
        let path = url.path().trim_end_matches('/');
        if let Some(prefix) = path.strip_suffix("/controllers/register")
            .or_else(|| path.strip_suffix("/controllers/lookup")) {
            let path = format!("{prefix}/controllers/lookup");
            url.set_path(&path);
            return Some(url.to_string());
        }
    }
    Some(value.to_owned())
}

fn relay_lookup_url() -> Option<String> {
    relay_lookup_url_from(std::env::var("PANOON_DISCOVERY_RELAY_URL").ok().as_deref())
}

fn relay_lookup_key(code: &str) -> String {
    Sha256::digest(format!("panoon-relay-v1:{code}").as_bytes())
        .iter()
        .map(|value| format!("{value:02x}"))
        .collect()
}

async fn discover_controller_via_relay_at(
    code: &str,
    expected_id: Option<&str>,
    relay_url: &str,
) -> Result<DiscoveredController, String> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(3))
        .timeout(Duration::from_secs(5))
        .build()
        .map_err(|error| format!("无法建立中转查询连接：{error}"))?;
    let response = client
        .post(relay_url)
        .json(&json!({ "lookupKey": relay_lookup_key(code), "expectedControllerId": expected_id }))
        .send()
        .await
        .map_err(|error| format!("中转查询失败：{error}"))?;
    if !response.status().is_success() {
        return Err(format!("中转查询返回 HTTP {}", response.status().as_u16()));
    }
    let body: Value = response.json().await.map_err(|error| format!("中转响应无效：{error}"))?;
    let controllers = body["controllers"].as_array().ok_or("中转响应缺少主控列表")?;
    let mut address_probe_client = None;
    for candidate in controllers {
        let controller_id = candidate["controllerId"].as_str().unwrap_or_default();
        if controller_id.is_empty() || expected_id.is_some_and(|value| value != controller_id) { continue; }
        let addresses = candidate["addresses"].as_array()
            .map(|addresses| addresses.iter().filter_map(Value::as_str).filter_map(|value| normalized_url(value).ok()).collect::<Vec<_>>())
            .unwrap_or_default();
        if addresses.is_empty() { return Err("中转主控记录没有有效地址".to_owned()); }
        let address = if addresses.len() == 1 {
            addresses[0].clone()
        } else {
            let client = address_probe_client.get_or_insert_with(|| {
                reqwest::Client::builder()
                    .no_proxy()
                    .redirect(reqwest::redirect::Policy::none())
                    .connect_timeout(Duration::from_millis(800))
                    .timeout(Duration::from_secs(2))
                    .build()
                    .expect("relay address probe client should build")
            });
            let mut reachable = None;
            for address in addresses {
                if let Ok(response) = client.get(format!("{address}/health")).send().await {
                    if response.status().is_success() {
                        reachable = Some(address);
                        break;
                    }
                }
            }
            reachable.ok_or("中转返回的主控地址均无法访问")?
        };
        return Ok(DiscoveredController {
            server_url: address,
            controller_id: controller_id.to_owned(),
            controller_name: candidate["controllerName"].as_str().unwrap_or("PanoOn Controller").to_owned(),
            protocol_version: candidate["protocolVersion"].as_str().unwrap_or_default().to_owned(),
        });
    }
    Err("中转没有发现符合配对记录的主控".to_owned())
}

async fn discover_controller_via_relay(
    code: &str,
    expected_id: Option<&str>,
) -> Result<DiscoveredController, String> {
    let relay_url = relay_lookup_url().ok_or("已禁用中转发现".to_owned())?;
    discover_controller_via_relay_at(code, expected_id, &relay_url).await
}

/// Discovery used by the long-lived Worker reconnect loop. It tries the local
/// UDP path first, then the HTTPS relay when broadcast or multicast is not
/// routable across the current network.
pub async fn discover_controller_with_relay(
    pairing_code: &str,
    expected_controller_id: Option<&str>,
) -> Result<DiscoveredController, String> {
    let code = crate::runtime::service_supervisor::validate_pairing_code(pairing_code)?;
    match discover_controller(&code, expected_controller_id).await {
        Ok(controller) => Ok(controller),
        Err(local_error) => discover_controller_via_relay(&code, expected_controller_id)
            .await
            .map_err(|relay_error| format!("{local_error} {relay_error}")),
    }
}

fn normalized_url(value: &str) -> Result<String, String> {
    let value = value.trim().trim_end_matches('/');
    let value = if value.contains("://") {
        value.to_owned()
    } else {
        format!("http://{value}")
    };
    let url = reqwest::Url::parse(&value)
        .map_err(|_| "主控地址格式无效，请使用 http://主控地址:端口。".to_owned())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || !matches!(url.path(), "" | "/")
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("主控地址只能包含 http/https、主机和端口，不需要填写配对链接。".to_owned());
    }
    Ok(url.as_str().trim_end_matches('/').to_owned())
}

/// HTTP handshake, identity verification, protocol verification and diagnostics.
/// A failed report is returned as data so the UI can retain every completed step.
pub async fn pair_controller(
    pairing_code: &str,
    server_url: Option<&str>,
    expected_controller_id: Option<&str>,
) -> PairingReport {
    let mut report = PairingReport::default();
    let code = match crate::runtime::service_supervisor::validate_pairing_code(pairing_code) {
        Ok(code) => code,
        Err(_) => {
            return report.fail(
                "pairing",
                "配对码格式无效，请输入主控显示的配对码（4–64 位字母、数字、短横线或下划线）。",
            )
        }
    };
    crate::observability::redaction::register_secret(&code);
    let expected_id = expected_controller_id
        .map(str::trim)
        .filter(|id| !id.is_empty());
    if let Some(url) = server_url.map(str::trim).filter(|url| !url.is_empty()) {
        report.server_url = match normalized_url(url) {
            Ok(url) => url,
            Err(error) => return report.fail("address", error),
        };
        report.discovery_method = "direct".to_owned();
        report.diagnostic("discovery", "skipped", "使用指定的主控地址连接。");
    } else {
        let (discovered, discovery_method) = match discover_controller(&code, expected_id).await {
            Ok(controller) => (controller, "lan"),
            Err(local_error) => match discover_controller_via_relay(&code, expected_id).await {
                Ok(controller) => (controller, "relay"),
                Err(relay_error) => return report.fail("discovery", format!("{local_error} {relay_error}")),
            },
        };
        report.server_url = discovered.server_url;
        report.controller_id = discovered.controller_id;
        report.discovery_method = discovery_method.to_owned();
        report.diagnostic("discovery", "passed", if discovery_method == "relay" {
            "已通过中转恢复主控地址。"
        } else {
            "已通过配对码发现局域网主控。"
        });
    }
    let client = match reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(3))
        .timeout(Duration::from_secs(5))
        .build()
    {
        Ok(client) => client,
        Err(_) => return report.fail("network", "无法建立主控连接。"),
    };
    let started = Instant::now();
    let client_nonce = uuid::Uuid::new_v4().simple().to_string();
    let response = match client.post(format!("{}/v1/distributed/connect", report.server_url))
        .json(&json!({ "pairingCode": code, "protocolVersion": "p3.2", "version": env!("CARGO_PKG_VERSION"),
            "clientNonce": client_nonce,
            "expectedControllerId": expected_id.or_else(|| (!report.controller_id.is_empty()).then_some(report.controller_id.as_str())) }))
        .send().await {
        Ok(response) => response,
        Err(error) => return report.fail("network", if error.is_timeout() {
            "连接主控超时。请确认主控正在运行、端口已放行，且 Wi-Fi 未启用设备隔离。"
        } else if error.is_connect() {
            "无法连接主控。请检查主控地址、网络连接和主控电脑防火墙；主控 IP 变化时请使用配对码重新发现。"
        } else { "与主控通信失败，请检查两端网络后重试。" }),
    };
    report.latency_ms = started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;
    report.diagnostic("network", "passed", "主控网络连接正常。");
    let status = response.status();
    let body: Value = match response.json().await {
        Ok(body) => body,
        Err(_) => {
            return report.fail(
                "handshake",
                "该地址没有返回有效的 PanoOn 握手信息，请确认地址和端口。",
            )
        }
    };
    if !status.is_success() {
        return report.fail(
            "handshake",
            match body["error"].as_str().unwrap_or_default() {
                "invalid_pairing_code" | "pairing_code_required" => {
                    "主控拒绝了配对码，请核对主控当前显示的配对码。".to_owned()
                }
                "controller_identity_mismatch" | "controller_identity_changed" => {
                    "此地址已属于其他主控，为保护任务未连接；请使用原主控的配对码重新发现。"
                        .to_owned()
                }
                "incompatible_worker_version" | "incompatible_protocol_version" => {
                    "两端版本不兼容，请更新主控和 Worker 至相同版本。".to_owned()
                }
                _ => format!(
                    "主控拒绝连接（HTTP {}），请确认主控运行正常。",
                    status.as_u16()
                ),
            },
        );
    }
    if body["ok"] != true
        || (body["handshake"].is_object()
            && (body["handshake"]["status"] != "accepted"
                || body["handshake"]["clientNonce"] != client_nonce))
    {
        return report.fail("handshake", "主控未确认本次握手，请检查服务版本后重试。");
    }
    let id = body
        .pointer("/controller/id")
        .and_then(Value::as_str)
        .or_else(|| {
            body.pointer("/controller/controllerId")
                .and_then(Value::as_str)
        })
        .unwrap_or_default();
    let identity = expected_id
        .or_else(|| (!report.controller_id.is_empty()).then_some(report.controller_id.as_str()));
    if identity.is_some_and(|expected| expected != id) {
        return report.fail(
            "identity",
            "主控身份与配对记录不一致。请确认原主控已启动，再使用配对码重新连接。",
        );
    }
    if !id.is_empty()
        && (body["handshake"]["status"] != "accepted"
            || body["handshake"]["clientNonce"] != client_nonce)
    {
        return report.fail("handshake", "主控未确认本次握手，请更新服务后重试。");
    }
    report.controller_id = id.to_owned();
    report.controller_name = body
        .pointer("/controller/name")
        .and_then(Value::as_str)
        .unwrap_or("PanoOn Controller")
        .to_owned();
    report.protocol_version = body
        .pointer("/controller/protocolVersion")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    if report.protocol_version != "p3.2" {
        return report.fail(
            "compatibility",
            "主控协作协议不兼容，请更新主控和 Worker 至相同版本。",
        );
    }
    if report.controller_id.is_empty() && report.discovery_method == "lan" {
        return report.fail("identity", "主控版本不支持稳定身份识别，请更新主控。");
    }
    report.diagnostic("pairing", "passed", "配对码验证通过。");
    report.diagnostic(
        "identity",
        "passed",
        if report.controller_id.is_empty() {
            "已连接兼容主控；更新主控可启用 IP 变化后的身份验证。"
        } else {
            "主控身份验证通过，后续可自动重新发现地址。"
        },
    );
    report.diagnostic("compatibility", "passed", "两端协作协议兼容。");
    report.ok = true;
    report.message = "已完成握手，可以开始贡献。".to_owned();
    report
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn relay_lookup_url_uses_the_lookup_endpoint_for_either_standard_role() {
        assert_eq!(relay_lookup_url_from(None).as_deref(), Some(DEFAULT_RELAY_LOOKUP_URL));
        assert_eq!(relay_lookup_url_from(Some(" ")).as_deref(), Some(DEFAULT_RELAY_LOOKUP_URL));
        for endpoint in ["register", "lookup", "register/", "lookup/"] {
            let configured = format!(" https://relay.example/panoon/discovery/v1/controllers/{endpoint} ");
            assert_eq!(relay_lookup_url_from(Some(&configured)).as_deref(),
                Some("https://relay.example/panoon/discovery/v1/controllers/lookup"));
        }
        assert_eq!(relay_lookup_url_from(Some("http://127.0.0.1:1234/custom-lookup")).as_deref(),
            Some("http://127.0.0.1:1234/custom-lookup"));
        assert_eq!(relay_lookup_url_from(Some("OFF")), None);
        assert_eq!(relay_lookup_url_from(Some("0")), None);
    }

    #[test]
    fn discovery_hmac_matches_node_crypto_and_rejects_tampering() {
        assert_eq!(
            hmac_sha256("key", "The quick brown fox jumps over the lazy dog"),
            "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8"
        );
        let nonce = "00112233445566778899aabbccddeeff";
        let mut response = json!({ "type": "panoon-controller", "version": 1, "nonce": nonce,
            "controllerId": "controller-1", "port": 8787, "serverUrl": "http://attacker.invalid:1",
            "proof": hmac_sha256("PAIR-123", &format!("panoon-controller-v1:{nonce}:controller-1:8787")) });
        let source: SocketAddr = "192.168.1.8:48787".parse().unwrap();
        let verified = verified_reply(
            &serde_json::to_vec(&response).unwrap(),
            source,
            "PAIR-123",
            nonce,
        )
        .unwrap();
        assert_eq!(verified.server_url, "http://192.168.1.8:8787");
        assert!(verified_reply(
            &serde_json::to_vec(&response).unwrap(),
            source,
            "OTHER-CODE",
            nonce
        )
        .is_none());
        assert!(verified_reply(
            &serde_json::to_vec(&response).unwrap(),
            source,
            "PAIR-123",
            "previous-nonce"
        )
        .is_none());
        response["port"] = json!(9999);
        assert!(verified_reply(
            &serde_json::to_vec(&response).unwrap(),
            source,
            "PAIR-123",
            nonce
        )
        .is_none());
    }

    #[tokio::test]
    async fn discovery_receives_valid_controller_and_ignores_wrong_identity() {
        let responder = UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let address = responder.local_addr().unwrap();
        let task = tokio::spawn(async move {
            let mut packet = [0; 1024];
            let (len, peer) = responder.recv_from(&mut packet).await.unwrap();
            let request: Value = serde_json::from_slice(&packet[..len]).unwrap();
            assert!(request.get("pairingCode").is_none());
            let nonce = request["nonce"].as_str().unwrap();
            assert_eq!(
                request["proof"],
                hmac_sha256("PAIR-123", &format!("panoon-discover-v1:{nonce}"))
            );
            for id in ["other", "expected"] {
                let reply = json!({ "type": "panoon-controller", "version": 1, "nonce": nonce,
                    "controllerId": id, "port": 8787, "protocolVersion": "p3.2",
                    "proof": hmac_sha256("PAIR-123", &format!("panoon-controller-v1:{nonce}:{id}:8787")) });
                responder
                    .send_to(&serde_json::to_vec(&reply).unwrap(), peer)
                    .await
                    .unwrap();
            }
        });
        let controller = discover_at(
            "PAIR-123",
            Some("expected"),
            &[address],
            Duration::from_millis(400),
        )
        .await
        .unwrap();
        assert_eq!(controller.controller_id, "expected");
        assert_eq!(controller.server_url, "http://127.0.0.1:8787");
        task.await.unwrap();
    }

    #[tokio::test]
    async fn relay_lookup_returns_a_candidate_for_the_pairing_key() {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let url = format!("http://{}", server.server_addr());
        let lookup_url = url.clone();
        let task = std::thread::spawn(move || {
            for _ in 0..2 {
                let mut request = server.recv_timeout(Duration::from_secs(5)).unwrap().expect("relay fixture request");
                if request.url() == "/health" {
                    request.respond(tiny_http::Response::from_string("{\"ok\":true}"))
                        .unwrap();
                    continue;
                }
                let mut raw = String::new();
                request.as_reader().read_to_string(&mut raw).unwrap();
                let body: Value = serde_json::from_str(&raw).unwrap();
                assert_eq!(body["lookupKey"], relay_lookup_key("PAIR-123"));
                request.respond(tiny_http::Response::from_string(json!({
                    "ok": true,
                    "controllers": [{
                        "controllerId": "relay-controller",
                        "controllerName": "Relay Controller",
                        "protocolVersion": "p3.2",
                        "addresses": ["http://127.0.0.2:1", url]
                    }]
                }).to_string())).unwrap();
            }
        });
        let controller = discover_controller_via_relay_at("PAIR-123", Some("relay-controller"), &format!("{lookup_url}/lookup")).await.unwrap();
        assert_eq!(controller.controller_id, "relay-controller");
        assert_eq!(controller.server_url, lookup_url);
        task.join().unwrap();
    }

    #[test]
    fn direct_connection_rejects_unexpected_url_payloads() {
        assert_eq!(
            normalized_url("192.168.1.8:8787").unwrap(),
            "http://192.168.1.8:8787"
        );
        for url in [
            "file:///tmp/service",
            "http://user:pass@192.168.1.8:8787",
            "http://host:8787/?pairingCode=secret",
        ] {
            assert!(normalized_url(url).is_err(), "{url}");
        }
    }

    fn handshake_server(
        status: u16,
        responder: impl FnOnce(Value) -> Value + Send + 'static,
    ) -> (String, std::thread::JoinHandle<()>) {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let url = format!("http://{}", server.server_addr());
        let task = std::thread::spawn(move || {
            let mut request = server
                .recv_timeout(Duration::from_secs(3))
                .unwrap()
                .unwrap();
            assert_eq!(request.url(), "/v1/distributed/connect");
            let mut raw = String::new();
            request.as_reader().read_to_string(&mut raw).unwrap();
            let value: Value = serde_json::from_str(&raw).unwrap();
            let body = responder(value).to_string();
            request
                .respond(tiny_http::Response::from_string(body).with_status_code(status))
                .unwrap();
        });
        (url, task)
    }

    #[tokio::test]
    async fn handshake_verifies_identity_nonce_and_reports_auth_failure() {
        let (url, task) = handshake_server(200, |request| {
            assert_eq!(request["expectedControllerId"], "stable-controller");
            json!({ "ok": true, "controller": { "id": "stable-controller", "name": "Office", "protocolVersion": "p3.2" },
                "handshake": { "status": "accepted", "clientNonce": request["clientNonce"] } })
        });
        let report = pair_controller("PAIR-123", Some(&url), Some("stable-controller")).await;
        assert!(report.ok, "{}", report.message);
        assert_eq!(report.controller_id, "stable-controller");
        assert_eq!(report.controller_name, "Office");
        assert!(report
            .diagnostics
            .iter()
            .any(|step| step.stage == "identity" && step.status == "passed"));
        task.join().unwrap();

        let (url, task) = handshake_server(
            200,
            |_| json!({ "ok": true, "controller": { "id": "other", "protocolVersion": "p3.2" } }),
        );
        let report = pair_controller("PAIR-123", Some(&url), Some("stable-controller")).await;
        assert!(!report.ok);
        assert_eq!(report.diagnostics.last().unwrap().stage, "identity");
        task.join().unwrap();

        let (url, task) = handshake_server(403, |_| json!({ "error": "invalid_pairing_code" }));
        let report = pair_controller("PAIR-123", Some(&url), None).await;
        assert!(!report.ok);
        assert!(report.message.contains("配对码"));
        assert!(!report.message.contains("PAIR-123"));
        assert!(report
            .diagnostics
            .iter()
            .any(|step| step.stage == "network" && step.status == "passed"));
        task.join().unwrap();
    }

    #[tokio::test]
    async fn handshake_rejects_stale_challenge_and_incompatible_protocol() {
        let (url, task) = handshake_server(
            200,
            |_| json!({ "ok": true, "controller": { "id": "same", "protocolVersion": "p3.2" }, "handshake": { "clientNonce": "stale" } }),
        );
        let report = pair_controller("PAIR-123", Some(&url), None).await;
        assert!(!report.ok);
        assert_eq!(report.diagnostics.last().unwrap().stage, "handshake");
        task.join().unwrap();

        let (url, task) = handshake_server(200, |request| {
            json!({ "ok": true, "controller": { "id": "same", "protocolVersion": "future" },
                "handshake": { "status": "accepted", "clientNonce": request["clientNonce"] } })
        });
        let report = pair_controller("PAIR-123", Some(&url), None).await;
        assert!(!report.ok);
        assert_eq!(report.diagnostics.last().unwrap().stage, "compatibility");
        task.join().unwrap();
    }

    #[tokio::test]
    async fn identified_controller_requires_an_explicit_current_handshake() {
        let (url, task) = handshake_server(
            200,
            |_| json!({ "ok": true, "controller": { "id": "modern", "protocolVersion": "p3.2" } }),
        );
        let report = pair_controller("PAIR-123", Some(&url), None).await;
        assert!(!report.ok);
        assert_eq!(report.diagnostics.last().unwrap().stage, "handshake");
        task.join().unwrap();

        let (url, task) = handshake_server(
            200,
            |_| json!({ "ok": true, "controller": { "protocolVersion": "p3.2" } }),
        );
        let report = pair_controller("PAIR-123", Some(&url), None).await;
        assert!(
            report.ok,
            "Legacy direct controller remains compatible: {}",
            report.message
        );
        task.join().unwrap();
    }
}
