use anyhow::{ensure, Context, Result};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use panoon_lib::node_p4_pairing::{NodeP4Client, PairingWindow};
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};
use std::io::{BufRead, Read, Write};
use std::time::Instant;
use zeroize::Zeroizing;

const MAX_LINE_BYTES: u64 = 8192;

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Request {
    Identity,
    Open {
        fixed_code: Option<String>,
    },
    Close,
    Status,
    Start {
        node_id: String,
        spake2_message: String,
        certificate_fingerprint: String,
    },
    Confirm {
        pairing_id: String,
        confirmation: String,
    },
}

fn decode<const N: usize>(value: &str) -> Result<[u8; N]> {
    let value = URL_SAFE_NO_PAD
        .decode(value)
        .context("invalid pairing encoding")?;
    value
        .try_into()
        .map_err(|_| anyhow::anyhow!("invalid pairing message length"))
}

fn handle(window: &mut PairingWindow, request: Request, now: Instant) -> Result<Value> {
    Ok(match request {
        Request::Identity => {
            let identity = panoon_lib::node_p4_tls::create_controller_identity()?;
            json!({"certificate": identity.certificate, "privateKey": identity.private_key.as_str(),
                "fingerprint": URL_SAFE_NO_PAD.encode(identity.fingerprint)})
        }
        Request::Open { fixed_code } => {
            let fixed_code = fixed_code.map(Zeroizing::new);
            let opened = window.open(now, fixed_code.as_deref().map(String::as_str))?;
            json!({"code": opened.code.as_str(), "rendezvousId": opened.rendezvous_id})
        }
        Request::Close => {
            window.close();
            json!({})
        }
        Request::Status => {
            json!({"remainingMs": window.remaining(now).map(|duration| duration.as_millis())})
        }
        Request::Start {
            node_id,
            spake2_message,
            certificate_fingerprint,
        } => {
            let challenge = window.start(
                now,
                &node_id,
                &decode(&spake2_message)?,
                &decode(&certificate_fingerprint)?,
            )?;
            json!({"pairingId": challenge.pairing_id, "spake2Message": URL_SAFE_NO_PAD.encode(challenge.message)})
        }
        Request::Confirm {
            pairing_id,
            confirmation,
        } => {
            let paired = window.confirm(now, &pairing_id, &decode(&confirmation)?)?;
            json!({"nodeId": paired.node_id, "confirmation": URL_SAFE_NO_PAD.encode(paired.confirmation),
                "nodeCredential": paired.node_credential.as_str()})
        }
    })
}

fn serve(mut input: impl BufRead, mut output: impl Write) -> Result<()> {
    let mut window = PairingWindow::default();
    loop {
        let mut line = Zeroizing::new(String::new());
        let length = (&mut input).take(MAX_LINE_BYTES + 1).read_line(&mut line)?;
        if length == 0 {
            return Ok(());
        }
        ensure!(
            length as u64 <= MAX_LINE_BYTES,
            "pairing helper request is too large"
        );
        let response = match serde_json::from_str::<Request>(&line) {
            Ok(request) => match handle(&mut window, request, Instant::now()) {
                Ok(value) => json!({"result": value}),
                Err(error) => json!({"error": error.to_string()}),
            },
            Err(_) => json!({"error": "invalid pairing helper request"}),
        };
        serde_json::to_writer(&mut output, &response)?;
        output.write_all(b"\n")?;
        output.flush()?;
    }
}

pub fn run() -> Result<()> {
    serve(std::io::stdin().lock(), std::io::stdout().lock())
}

fn read_input<T: DeserializeOwned>() -> Result<T> {
    read_input_with_limit(MAX_LINE_BYTES)
}

fn read_input_with_limit<T: DeserializeOwned>(limit: u64) -> Result<T> {
    let mut line = Zeroizing::new(String::new());
    let length = std::io::stdin()
        .lock()
        .take(limit + 1)
        .read_line(&mut line)?;
    ensure!(length as u64 <= limit, "p4 node input is too large");
    serde_json::from_str(&line).map_err(|_| anyhow::anyhow!("invalid p4 node input"))
}

fn write_result(result: &Value) -> Result<()> {
    let mut stdout = std::io::stdout().lock();
    serde_json::to_writer(&mut stdout, result)?;
    writeln!(stdout)?;
    Ok(())
}

pub async fn join(origin: reqwest::Url, node_id: &str) -> Result<()> {
    #[derive(Deserialize)]
    struct Input {
        code: String,
        fingerprint: Option<String>,
    }
    let input: Input = read_input()?;
    let code = Zeroizing::new(input.code);
    let (origin, expected) = pairing_target(origin, input.fingerprint.as_deref()).await?;
    let joined =
        panoon_lib::node_p4_pairing::pair_with_controller(origin, node_id, &code, expected).await?;
    write_result(
        &json!({"fingerprint": URL_SAFE_NO_PAD.encode(joined.fingerprint),
        "nodeCredential": joined.node_credential.as_str()}),
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ControllerAccess {
    fingerprint: String,
    node_credential: String,
}

impl ControllerAccess {
    fn client(self, origin: reqwest::Url) -> Result<NodeP4Client> {
        let credential = Zeroizing::new(self.node_credential);
        NodeP4Client::new(origin, decode(&self.fingerprint)?, &credential)
    }
}

pub async fn register(origin: reqwest::Url, node_id: &str) -> Result<()> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Input {
        #[serde(flatten)]
        access: ControllerAccess,
        node_name: String,
        concurrency: u32,
        network: Value,
    }
    let input: Input = read_input()?;
    let client = input.access.client(origin)?;
    let reply = register_client(
        &client,
        node_id,
        &input.node_name,
        input.concurrency,
        input.network,
    )
    .await?;
    write_result(&reply)
}

async fn register_client(
    client: &NodeP4Client,
    node_id: &str,
    node_name: &str,
    concurrency: u32,
    network: Value,
) -> Result<Value> {
    let body = json!({
        "nodeId": node_id,
        "nodeName": node_name,
        "protocolVersion": "p4.0",
        "kernelVersion": env!("CARGO_PKG_VERSION"),
        "strategies": ["single", "tiles", "multi"],
        "postprocessors": ["resize", "encode", "embed", "checksum"],
        "encoders": ["jpeg", "png"],
        "network": network,
        "concurrency": concurrency,
    });
    let reply = client
        .post(&["v2", "nodes", "executors", "register"], &body)
        .await?;
    ensure!(
        reply["compatible"] == true,
        "p4 controller refused this executor version"
    );
    Ok(reply)
}

pub async fn heartbeat(origin: reqwest::Url, node_id: &str) -> Result<()> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Input {
        #[serde(flatten)]
        access: ControllerAccess,
        active_leases: Vec<String>,
        stats: Value,
    }
    let input: Input = read_input()?;
    let client = input.access.client(origin)?;
    let reply = client
        .post(
            &["v2", "nodes", "executors", node_id, "heartbeat"],
            &json!({ "activeLeases": input.active_leases, "stats": input.stats }),
        )
        .await?;
    write_result(&reply)
}

pub async fn lease(origin: reqwest::Url, node_id: &str) -> Result<()> {
    #[derive(Deserialize)]
    struct Input {
        #[serde(flatten)]
        access: ControllerAccess,
        capacity: u32,
    }
    let input: Input = read_input()?;
    let client = input.access.client(origin)?;
    let reply = client.lease_group(node_id, input.capacity).await?;
    write_result(&reply)
}

pub async fn task(
    origin: reqwest::Url,
    node_id: &str,
    task_id: &str,
    operation: &str,
) -> Result<()> {
    #[derive(Deserialize)]
    struct Input {
        #[serde(flatten)]
        access: ControllerAccess,
        body: Value,
    }
    let input: Input = read_input_with_limit(1024 * 1024 + MAX_LINE_BYTES)?;
    let client = input.access.client(origin)?;
    let reply = client
        .post(
            &[
                "v2",
                "nodes",
                "executors",
                node_id,
                "tasks",
                task_id,
                operation,
            ],
            &input.body,
        )
        .await?;
    write_result(&reply)
}

pub async fn upload(origin: reqwest::Url, node_id: &str, task_id: &str) -> Result<()> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Input {
        #[serde(flatten)]
        access: ControllerAccess,
        lease_id: String,
        name: String,
        sha256: String,
        path: std::path::PathBuf,
    }
    let input: Input = read_input()?;
    let client = input.access.client(origin)?;
    let file = tokio::fs::File::open(input.path).await?;
    let reply = client
        .upload_artifact(
            node_id,
            task_id,
            &input.lease_id,
            &input.name,
            &input.sha256,
            file,
        )
        .await?;
    write_result(&reply)
}

pub async fn run_group(origin: reqwest::Url, node_id: &str) -> Result<()> {
    #[derive(Deserialize)]
    struct Input {
        #[serde(flatten)]
        access: ControllerAccess,
        capacity: u32,
        #[serde(default)]
        network: panoon_lib::network::NetworkConfig,
    }
    let input: Input = read_input()?;
    let client = input.access.client(origin)?;
    let reply =
        super::transfer_plan::run_p4_group(&client, node_id, input.capacity, input.network).await?;
    write_result(&reply)
}

pub async fn discover(target: std::net::SocketAddrV4) -> Result<()> {
    use std::time::Duration;
    use tokio::{net::UdpSocket, time};

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Reply {
        controller_id: String,
        name: String,
        port: u16,
    }

    let socket = UdpSocket::bind("0.0.0.0:0").await?;
    socket.set_broadcast(true)?;
    let request = json!({ "version": 4, "nonce": uuid::Uuid::new_v4().simple().to_string() });
    socket
        .send_to(&serde_json::to_vec(&request)?, target)
        .await?;
    let deadline = time::Instant::now() + Duration::from_millis(750);
    let mut packet = [0u8; 1025];
    let mut controllers = std::collections::BTreeMap::new();
    while let Ok(received) = time::timeout_at(deadline, socket.recv_from(&mut packet)).await {
        let (length, from) = received?;
        if length >= packet.len() || from.port() != target.port() {
            continue;
        }
        if let Ok(reply) = serde_json::from_slice::<Reply>(&packet[..length]) {
            if reply.port == 0
                || reply.name.is_empty()
                || reply.controller_id.is_empty()
                || reply.controller_id.len() > 128
                || !reply
                    .controller_id
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
            {
                continue;
            }
            let address = from.ip().to_string();
            controllers.insert((reply.controller_id.clone(), address.clone(), reply.port),
                json!({ "controllerId": reply.controller_id, "name": reply.name, "port": reply.port, "address": address }));
        }
    }
    write_result(&json!(controllers.into_values().collect::<Vec<_>>()))
}

pub async fn lookup(relay: reqwest::Url, rendezvous_id: &str) -> Result<()> {
    write_result(&rendezvous_lookup(relay, rendezvous_id).await?)
}

async fn rendezvous_lookup(mut relay: reqwest::Url, rendezvous_id: &str) -> Result<Value> {
    let loopback = relay.host_str().is_some_and(|host| {
        host.eq_ignore_ascii_case("localhost")
            || host
                .trim_matches(['[', ']'])
                .parse::<std::net::IpAddr>()
                .is_ok_and(|address| address.is_loopback())
    });
    ensure!(
        (relay.scheme() == "https" || (relay.scheme() == "http" && loopback))
            && relay.host().is_some()
            && relay.username().is_empty()
            && relay.password().is_none()
            && relay.query().is_none()
            && relay.fragment().is_none(),
        "the p4 relay requires an HTTPS base URL"
    );
    let _: [u8; 16] = decode(rendezvous_id)?;
    relay
        .path_segments_mut()
        .map_err(|_| anyhow::anyhow!("invalid relay URL"))?
        .pop_if_empty()
        .extend(["v2", "controllers", "lookup"]);
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(5))
        .build()?;
    let mut response = client
        .post(relay)
        .json(&json!({ "rendezvousId": rendezvous_id }))
        .send()
        .await?
        .error_for_status()?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(
            bytes.len() + chunk.len() <= 16 * 1024,
            "p4 relay reply is too large"
        );
        bytes.extend_from_slice(&chunk);
    }
    Ok(serde_json::from_slice(&bytes)?)
}

async fn pairing_target(
    input: reqwest::Url,
    expected: Option<&str>,
) -> Result<(reqwest::Url, Option<[u8; 32]>)> {
    let expected = expected.map(decode).transpose()?;
    if input.scheme() != "panoone" {
        return Ok((input, expected));
    }
    ensure!(
        input.host_str() == Some("join")
            && matches!(input.path(), "" | "/")
            && input.username().is_empty()
            && input.password().is_none()
            && input.port().is_none()
            && input.fragment().is_none(),
        "invalid p4 join link"
    );
    let mut parameters = std::collections::HashMap::new();
    for (key, value) in input.query_pairs() {
        ensure!(
            matches!(
                key.as_ref(),
                "fp" | "origin" | "relay" | "rendezvousId" | "controllerId"
            ) && parameters
                .insert(key.into_owned(), value.into_owned())
                .is_none(),
            "invalid or repeated p4 join parameter"
        );
    }
    let fingerprint = parameters.remove("fp").as_deref().map(decode).transpose()?;
    ensure!(
        expected
            .zip(fingerprint)
            .is_none_or(|(supplied, linked)| supplied == linked),
        "the p4 join link fingerprint does not match the supplied fingerprint"
    );
    let origin = match parameters.remove("origin") {
        Some(origin) => {
            ensure!(
                parameters.is_empty(),
                "a direct p4 join link requires only an origin"
            );
            reqwest::Url::parse(&origin)?
        }
        None => {
            let relay = parameters.remove("relay").context("missing p4 relay")?;
            let rendezvous = parameters
                .remove("rendezvousId")
                .context("missing p4 rendezvous ID")?;
            let controller = parameters
                .remove("controllerId")
                .context("missing p4 controller ID")?;
            let matches = rendezvous_lookup(reqwest::Url::parse(&relay)?, &rendezvous).await?;
            let addresses = matches["controllers"]
                .as_array()
                .and_then(|items| items.iter().find(|item| item["controllerId"] == controller))
                .and_then(|item| item["addresses"].as_array())
                .context("the p4 rendezvous was not found")?;
            ensure!(
                addresses.len() == 1,
                "use lookup-p4 to select one advertised HTTPS origin"
            );
            reqwest::Url::parse(addresses[0].as_str().context("invalid p4 origin")?)?
        }
    };
    Ok((origin, expected.or(fingerprint)))
}

pub async fn run_p4(origin: reqwest::Url, node_id: &str) -> Result<()> {
    use panoon_lib::network::NetworkConfig;
    use std::time::Duration;

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Input {
        code: String,
        fingerprint: Option<String>,
        node_name: String,
        concurrency: u32,
        #[serde(default)]
        network: NetworkConfig,
    }
    let input: Input = read_input()?;
    ensure!(input.concurrency > 0, "p4 concurrency must be positive");
    ensure!(!input.node_name.trim().is_empty(), "p4 node name is empty");
    panoon_lib::network::resolve_proxy(&input.network)?;
    let (origin, expected) = pairing_target(origin, input.fingerprint.as_deref()).await?;
    let joined = {
        let code = Zeroizing::new(input.code);
        panoon_lib::node_p4_pairing::pair_with_controller(origin.clone(), node_id, &code, expected)
            .await?
    };
    let client = NodeP4Client::new(origin, joined.fingerprint, &joined.node_credential)?;
    drop(joined);
    // The executor uses its own proxy settings; the controller needs only the mode.
    let network = json!({ "mode": input.network.mode });
    let registered = register_client(
        &client,
        node_id,
        &input.node_name,
        input.concurrency,
        network,
    )
    .await?;
    write_result(&registered)?;
    let stop = tokio::signal::ctrl_c();
    tokio::pin!(stop);
    let outcome = loop {
        let group = super::transfer_plan::run_p4_group(
            &client,
            node_id,
            input.concurrency,
            input.network.clone(),
        );
        match group.await {
            Ok(result) if result["stopped"] == true => break Ok(()),
            Ok(result) if result.is_null() => {
                let heartbeat = client
                    .post(
                        &["v2", "nodes", "executors", node_id, "heartbeat"],
                        &json!({ "activeLeases": [], "stats": {} }),
                    )
                    .await;
                let reply = match heartbeat {
                    Ok(reply) => reply,
                    Err(error) => break Err(error),
                };
                if reply["directives"].as_array().is_some_and(|directives| {
                    directives
                        .iter()
                        .any(|directive| directive == "drain" || directive == "stop")
                }) {
                    break Ok(());
                }
                tokio::select! {
                    restored = &mut stop => break restored.map_err(Into::into),
                    _ = tokio::time::sleep(Duration::from_secs(2)) => {}
                }
            }
            Ok(_) => {}
            Err(error) => break Err(error),
        }
    };
    let _ = client
        .post(&["v2", "nodes", "executors", node_id, "leave"], &json!({}))
        .await;
    outcome
}
