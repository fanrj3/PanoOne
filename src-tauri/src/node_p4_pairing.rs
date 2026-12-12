//! SPAKE2 and certificate-bound key confirmation for Node protocol p4.

use anyhow::{ensure, Context, Result};
use aws_lc_sys::{
    spake2_role_t_spake2_role_alice, spake2_role_t_spake2_role_bob, SPAKE2_CTX_free,
    SPAKE2_CTX_new, SPAKE2_generate_msg, SPAKE2_process_msg, SPAKE2_CTX,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use hmac::{Hmac, Mac};
use rand::{rngs::OsRng, Rng, RngCore};
use reqwest::{Client, Url};
use serde_json::{json, Value};
use sha2::Digest;
use sha2::Sha256;
use std::collections::HashMap;
use std::ptr::NonNull;
use std::time::{Duration, Instant};
use zeroize::Zeroizing;

pub const MESSAGE_BYTES: usize = 32;
const SHARED_KEY_BYTES: usize = 64;
pub const CONFIRMATION_BYTES: usize = 32;
const PAIRING_WINDOW: Duration = Duration::from_secs(600);
const CONFIRMATION_WINDOW: Duration = Duration::from_secs(30);
const MAX_FAILURES: usize = 5;
type ConfirmationMac = Hmac<Sha256>;

#[derive(Clone, Copy)]
pub enum PairingRole {
    Executor,
    Controller,
}

impl PairingRole {
    fn name(self) -> &'static [u8] {
        match self {
            Self::Executor => b"panoone-p4-executor",
            Self::Controller => b"panoone-p4-controller",
        }
    }

    fn peer(self) -> Self {
        match self {
            Self::Executor => Self::Controller,
            Self::Controller => Self::Executor,
        }
    }
}

pub struct PairingIdentity<'a> {
    pub node_id: &'a str,
    pub pairing_id: &'a str,
    /// SHA-256 of the DER certificate on the current TLS connection.
    pub certificate_fingerprint: &'a [u8; 32],
}

pub struct PairingExchange {
    context: NonNull<SPAKE2_CTX>,
    role: PairingRole,
    message: [u8; MESSAGE_BYTES],
}

impl Drop for PairingExchange {
    fn drop(&mut self) {
        // This object owns the context and frees it exactly once.
        unsafe { SPAKE2_CTX_free(self.context.as_ptr()) };
    }
}

impl PairingExchange {
    pub fn start(role: PairingRole, code: &str) -> Result<Self> {
        ensure!(
            (6..=64).contains(&code.chars().count()),
            "pairing codes must contain 6 to 64 characters"
        );
        let raw_role = match role {
            PairingRole::Executor => spake2_role_t_spake2_role_alice,
            PairingRole::Controller => spake2_role_t_spake2_role_bob,
        };
        let mine = role.name();
        let peer = role.peer().name();
        // AWS-LC copies the names into the newly allocated context.
        let context = unsafe {
            SPAKE2_CTX_new(
                raw_role,
                mine.as_ptr(),
                mine.len(),
                peer.as_ptr(),
                peer.len(),
            )
        };
        let mut exchange = Self {
            context: NonNull::new(context).context("could not initialize SPAKE2")?,
            role,
            message: [0; MESSAGE_BYTES],
        };
        let mut message_len = 0;
        // The input and output slices remain live for the duration of this call.
        let success = unsafe {
            SPAKE2_generate_msg(
                exchange.context.as_ptr(),
                exchange.message.as_mut_ptr(),
                &mut message_len,
                MESSAGE_BYTES,
                code.as_ptr(),
                code.len(),
            )
        };
        ensure!(
            success == 1 && message_len == MESSAGE_BYTES,
            "could not generate a SPAKE2 message"
        );
        Ok(exchange)
    }

    pub fn message(&self) -> [u8; MESSAGE_BYTES] {
        self.message
    }

    pub fn finish(
        self,
        peer_message: &[u8; MESSAGE_BYTES],
        identity: PairingIdentity<'_>,
    ) -> Result<PairingConfirmation> {
        let mut key = Zeroizing::new([0; SHARED_KEY_BYTES]);
        let mut key_len = 0;
        // The context is consumed by this method, so the peer message can be processed once.
        let success = unsafe {
            SPAKE2_process_msg(
                self.context.as_ptr(),
                key.as_mut_ptr(),
                &mut key_len,
                key.len(),
                peer_message.as_ptr(),
                peer_message.len(),
            )
        };
        ensure!(
            success == 1 && key_len == SHARED_KEY_BYTES,
            "invalid SPAKE2 peer message"
        );
        let (executor_message, controller_message) = match self.role {
            PairingRole::Executor => (&self.message, peer_message),
            PairingRole::Controller => (peer_message, &self.message),
        };
        let base = ConfirmationMac::new_from_slice(key.as_ref())
            .map_err(|_| anyhow::anyhow!("could not initialize pairing confirmation"))?;
        let mac = |confirming_role: PairingRole| -> Result<ConfirmationMac> {
            let mut mac = base.clone();
            for field in [
                b"panoone-p4-pairing-confirmation".as_slice(),
                confirming_role.name(),
                identity.node_id.as_bytes(),
                identity.pairing_id.as_bytes(),
                executor_message.as_slice(),
                controller_message.as_slice(),
                identity.certificate_fingerprint.as_slice(),
            ] {
                mac.update(&u32::try_from(field.len())?.to_be_bytes());
                mac.update(field);
            }
            Ok(mac)
        };
        let local = mac(self.role)?.finalize().into_bytes().into();
        Ok(PairingConfirmation {
            local,
            peer: mac(self.role.peer())?,
        })
    }
}

struct PendingPairing {
    confirmation: PairingConfirmation,
    node_id: String,
    expires: Instant,
}

struct OpenWindow {
    code: Zeroizing<String>,
    expires: Instant,
    failed: usize,
    pending: HashMap<String, PendingPairing>,
}

pub struct OpenPairing {
    pub code: Zeroizing<String>,
    pub rendezvous_id: String,
}

pub struct PairingChallenge {
    pub pairing_id: String,
    pub message: [u8; MESSAGE_BYTES],
}

pub struct PairedNode {
    pub node_id: String,
    pub confirmation: [u8; CONFIRMATION_BYTES],
    pub node_credential: Zeroizing<String>,
}

#[derive(Default)]
pub struct PairingWindow {
    window: Option<OpenWindow>,
}

fn random_token<const BYTES: usize>() -> String {
    let mut bytes = Zeroizing::new([0u8; BYTES]);
    OsRng.fill_bytes(bytes.as_mut());
    URL_SAFE_NO_PAD.encode(bytes.as_ref())
}

impl PairingWindow {
    pub fn open(&mut self, now: Instant, fixed_code: Option<&str>) -> Result<OpenPairing> {
        let code = fixed_code.map_or_else(
            || format!("{:06}", OsRng.gen_range(0..1_000_000)),
            str::to_owned,
        );
        ensure!(
            (6..=64).contains(&code.chars().count()),
            "pairing codes must contain 6 to 64 characters"
        );
        let code = Zeroizing::new(code);
        self.window = Some(OpenWindow {
            code: code.clone(),
            expires: now + PAIRING_WINDOW,
            failed: 0,
            pending: HashMap::new(),
        });
        Ok(OpenPairing {
            code,
            rendezvous_id: random_token::<16>(),
        })
    }

    pub fn close(&mut self) {
        self.window = None;
    }

    pub fn remaining(&mut self, now: Instant) -> Option<Duration> {
        self.open_window(now).ok().map(|window| window.expires - now)
    }

    fn open_window(&mut self, now: Instant) -> Result<&mut OpenWindow> {
        if self
            .window
            .as_ref()
            .is_some_and(|window| now >= window.expires || window.failed >= MAX_FAILURES)
        {
            self.close();
        }
        let window = self.window.as_mut().context("pairing window is closed")?;
        window.pending.retain(|_, pairing| now < pairing.expires);
        Ok(window)
    }

    pub fn start(
        &mut self,
        now: Instant,
        node_id: &str,
        peer_message: &[u8; MESSAGE_BYTES],
        certificate_fingerprint: &[u8; 32],
    ) -> Result<PairingChallenge> {
        let window = self.open_window(now)?;
        ensure!(
            window.failed + window.pending.len() < MAX_FAILURES,
            "pairing window has no remaining attempts"
        );
        ensure!(
            !node_id.is_empty() && node_id.len() <= 128,
            "invalid pairing node ID"
        );
        let exchange = PairingExchange::start(PairingRole::Controller, &window.code)?;
        let pairing_id = random_token::<16>();
        let message = exchange.message();
        let confirmation = exchange
            .finish(
                peer_message,
                PairingIdentity {
                    node_id,
                    pairing_id: &pairing_id,
                    certificate_fingerprint,
                },
            )
            .inspect_err(|_| window.failed += 1)?;
        window.pending.insert(
            pairing_id.clone(),
            PendingPairing {
                confirmation,
                node_id: node_id.to_owned(),
                expires: now + CONFIRMATION_WINDOW,
            },
        );
        Ok(PairingChallenge {
            pairing_id,
            message,
        })
    }

    pub fn confirm(
        &mut self,
        now: Instant,
        pairing_id: &str,
        proof: &[u8; CONFIRMATION_BYTES],
    ) -> Result<PairedNode> {
        let window = self.open_window(now)?;
        let pending = window
            .pending
            .remove(pairing_id)
            .context("pairing challenge has expired or was already used")?;
        let confirmation = pending.confirmation.proof();
        pending
            .confirmation
            .verify_peer(proof)
            .inspect_err(|_| window.failed += 1)?;
        Ok(PairedNode {
            node_id: pending.node_id,
            confirmation,
            node_credential: Zeroizing::new(random_token::<32>()),
        })
    }
}

pub struct PairingConfirmation {
    local: [u8; CONFIRMATION_BYTES],
    peer: ConfirmationMac,
}

impl PairingConfirmation {
    pub fn proof(&self) -> [u8; CONFIRMATION_BYTES] {
        self.local
    }

    pub fn verify_peer(self, proof: &[u8; CONFIRMATION_BYTES]) -> Result<()> {
        self.peer
            .verify_slice(proof)
            .map_err(|_| anyhow::anyhow!("pairing confirmation did not match"))
    }
}

pub struct JoinedController {
    pub fingerprint: [u8; 32],
    pub node_credential: Zeroizing<String>,
}

fn decode_proof<const BYTES: usize>(value: &Value) -> Result<[u8; BYTES]> {
    let encoded = value.as_str().context("missing p4 proof")?;
    URL_SAFE_NO_PAD
        .decode(encoded)?
        .try_into()
        .map_err(|_| anyhow::anyhow!("invalid p4 proof length"))
}

async fn pairing_request(client: &Client, endpoint: Url, body: Value) -> Result<(Value, [u8; 32])> {
    let response = client.post(endpoint).json(&body).send().await?;
    ensure!(
        response.status().is_success(),
        "p4 pairing was refused (HTTP {})",
        response.status()
    );
    let certificate = response
        .extensions()
        .get::<reqwest::tls::TlsInfo>()
        .and_then(reqwest::tls::TlsInfo::peer_certificate)
        .context("p4 pairing response has no TLS certificate")?;
    let fingerprint = Sha256::digest(certificate).into();
    Ok((read_node_reply(response, 8192).await?, fingerprint))
}

async fn read_node_reply(mut response: reqwest::Response, limit: usize) -> Result<Value> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(
            bytes.len() + chunk.len() <= limit,
            "p4 node reply is too large"
        );
        bytes.extend_from_slice(&chunk);
    }
    Ok(serde_json::from_slice(&bytes)?)
}

fn validate_controller_origin(origin: &Url) -> Result<()> {
    ensure!(
        origin.scheme() == "https"
            && origin.host_str().is_some()
            && origin.path() == "/"
            && origin.query().is_none()
            && origin.fragment().is_none()
            && origin.username().is_empty()
            && origin.password().is_none(),
        "p4 node requests require an HTTPS origin"
    );
    Ok(())
}

fn controller_http_client() -> reqwest::ClientBuilder {
    Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(15))
}

pub struct NodeP4Client {
    client: Client,
    origin: Url,
    credential: reqwest::header::HeaderValue,
}

impl NodeP4Client {
    pub fn new(origin: Url, fingerprint: [u8; 32], credential: &str) -> Result<Self> {
        validate_controller_origin(&origin)?;
        ensure!(
            credential.len() == 43 && URL_SAFE_NO_PAD.decode(credential)?.len() == 32,
            "invalid p4 node credential"
        );
        let bearer = Zeroizing::new(format!("Bearer {credential}"));
        let mut credential = reqwest::header::HeaderValue::from_str(&bearer)?;
        credential.set_sensitive(true);
        let tls_config = crate::node_p4_tls::pinned_controller_config(fingerprint)?;
        let client = controller_http_client()
            .use_preconfigured_tls(tls_config)
            .build()?;
        Ok(Self {
            client,
            origin,
            credential,
        })
    }

    pub async fn post(&self, path: &[&str], body: &Value) -> Result<Value> {
        self.request(reqwest::Method::POST, path, Some(body), 8192)
            .await
    }

    pub async fn lease_group(&self, node_id: &str, capacity: u32) -> Result<Value> {
        const MAX_GROUP_REPLY: usize = 8 * 1024 * 1024;
        let lease = self
            .request(
                reqwest::Method::POST,
                &["v2", "nodes", "executors", node_id, "groups", "lease"],
                Some(&json!({ "capacity": capacity })),
                MAX_GROUP_REPLY,
            )
            .await?;
        if lease.is_null() {
            return Ok(lease);
        }
        let group_id = lease["groupId"].as_str().context("missing p4 group ID")?;
        ensure!(
            lease["inputUrl"] == format!("/v2/nodes/executors/{node_id}/groups/{group_id}/input"),
            "invalid p4 group input URL"
        );
        let input = self
            .request(
                reqwest::Method::GET,
                &[
                    "v2",
                    "nodes",
                    "executors",
                    node_id,
                    "groups",
                    group_id,
                    "input",
                ],
                None,
                MAX_GROUP_REPLY,
            )
            .await?;
        Ok(json!({ "lease": lease, "input": input }))
    }

    async fn request(
        &self,
        method: reqwest::Method,
        path: &[&str],
        body: Option<&Value>,
        limit: usize,
    ) -> Result<Value> {
        let request = self.authenticated_request(method, path);
        let request = match body {
            Some(body) => request.json(body),
            None => request,
        };
        Self::send(request, limit).await
    }

    pub async fn upload_artifact(
        &self,
        node_id: &str,
        task_id: &str,
        lease_id: &str,
        name: &str,
        sha256: &str,
        file: tokio::fs::File,
    ) -> Result<Value> {
        let mut path = vec![
            "v2",
            "nodes",
            "executors",
            node_id,
            "tasks",
            task_id,
            "artifacts",
        ];
        path.extend(name.split('/'));
        let size = file.metadata().await?.len();
        let request = self
            .authenticated_request(reqwest::Method::PUT, &path)
            .header("x-panoon-lease-id", lease_id)
            .header("x-panoon-sha256", sha256)
            .header(reqwest::header::CONTENT_LENGTH, size)
            .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
            .body(file);
        Self::send(request, 8192).await
    }

    fn authenticated_request(
        &self,
        method: reqwest::Method,
        path: &[&str],
    ) -> reqwest::RequestBuilder {
        let mut endpoint = self.origin.clone();
        endpoint
            .path_segments_mut()
            .expect("validated HTTPS origin")
            .pop_if_empty()
            .extend(path);
        self.client
            .request(method, endpoint)
            .header(reqwest::header::AUTHORIZATION, self.credential.clone())
    }

    async fn send(request: reqwest::RequestBuilder, limit: usize) -> Result<Value> {
        let response = request
            .send()
            .await
            .context("could not connect to the pinned p4 controller")?;
        if response.status() == reqwest::StatusCode::UPGRADE_REQUIRED {
            anyhow::bail!("p4 controller requires a compatible executor version");
        }
        ensure!(
            response.status().is_success(),
            "p4 node request refused (HTTP {})",
            response.status()
        );
        if response.status() == reqwest::StatusCode::NO_CONTENT {
            return Ok(Value::Null);
        }
        read_node_reply(response, limit).await
    }
}

pub async fn pair_with_controller(
    origin: Url,
    node_id: &str,
    code: &str,
    expected_fingerprint: Option<[u8; 32]>,
) -> Result<JoinedController> {
    validate_controller_origin(&origin)?;
    // This client is used only for the PAKE. The peer proves ownership of the
    // observed certificate by authenticating its fingerprint in both proofs.
    let client = controller_http_client()
        .danger_accept_invalid_certs(true)
        .min_tls_version(reqwest::tls::Version::TLS_1_3)
        .tls_info(true)
        .build()?;
    let exchange = PairingExchange::start(PairingRole::Executor, code)?;
    let (challenge, fingerprint) = pairing_request(
        &client,
        origin.join("/v2/nodes/pair/start")?,
        json!({"nodeId": node_id, "spake2Message": URL_SAFE_NO_PAD.encode(exchange.message())}),
    )
    .await?;
    ensure!(
        expected_fingerprint.is_none_or(|expected| fingerprint == expected),
        "controller certificate does not match the expected fingerprint"
    );
    let pairing_id = challenge["pairingId"]
        .as_str()
        .context("missing p4 pairing ID")?;
    let confirmation = exchange.finish(
        &decode_proof(&challenge["spake2Message"])?,
        PairingIdentity {
            node_id,
            pairing_id,
            certificate_fingerprint: &fingerprint,
        },
    )?;
    let (mut paired, confirmed_fingerprint) = pairing_request(&client, origin.join("/v2/nodes/pair/confirm")?,
        json!({"pairingId": pairing_id, "confirmation": URL_SAFE_NO_PAD.encode(confirmation.proof())})).await?;
    ensure!(
        fingerprint == confirmed_fingerprint,
        "controller certificate changed during pairing"
    );
    confirmation.verify_peer(&decode_proof(&paired["confirmation"])?)?;
    let Value::String(node_credential) = paired["nodeCredential"].take() else {
        anyhow::bail!("missing p4 node credential");
    };
    ensure!(
        node_credential.len() == 43 && URL_SAFE_NO_PAD.decode(&node_credential)?.len() == 32,
        "invalid p4 node credential"
    );
    Ok(JoinedController {
        fingerprint,
        node_credential: Zeroizing::new(node_credential),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn exchange(code: &str, fingerprint: [u8; 32]) -> (PairingConfirmation, PairingConfirmation) {
        let executor = PairingExchange::start(PairingRole::Executor, "012345").unwrap();
        let controller = PairingExchange::start(PairingRole::Controller, code).unwrap();
        let first = executor.message();
        let second = controller.message();
        let from_executor = executor
            .finish(
                &second,
                PairingIdentity {
                    node_id: "node-1",
                    pairing_id: "pair-1",
                    certificate_fingerprint: &[5; 32],
                },
            )
            .unwrap();
        let from_controller = controller
            .finish(
                &first,
                PairingIdentity {
                    node_id: "node-1",
                    pairing_id: "pair-1",
                    certificate_fingerprint: &fingerprint,
                },
            )
            .unwrap();
        (from_executor, from_controller)
    }

    #[test]
    fn paired_roles_confirm_the_same_connection() {
        let (executor, controller) = exchange("012345", [5; 32]);
        let first = executor.proof();
        let second = controller.proof();
        assert_ne!(first, second);
        executor.verify_peer(&second).unwrap();
        controller.verify_peer(&first).unwrap();
    }

    #[test]
    fn wrong_codes_and_certificate_fingerprints_fail_confirmation() {
        for (code, fingerprint) in [("012346", [5; 32]), ("012345", [6; 32])] {
            let (executor, controller) = exchange(code, fingerprint);
            assert!(executor.verify_peer(&controller.proof()).is_err());
        }
        assert!(PairingExchange::start(PairingRole::Executor, "12345").is_err());
    }

    #[test]
    fn window_issues_one_time_challenges_and_closes_after_five_bad_confirmations() {
        let now = Instant::now();
        let certificate = [9; 32];
        let mut window = PairingWindow::default();
        assert!(window.start(now, "node-1", &[0; 32], &certificate).is_err());
        let opened = window.open(now, Some("secret-code")).unwrap();
        assert_eq!(opened.rendezvous_id.len(), 22);
        let executor = PairingExchange::start(PairingRole::Executor, &opened.code).unwrap();
        let challenge = window
            .start(now, "node-1", &executor.message(), &certificate)
            .unwrap();
        let session = executor
            .finish(
                &challenge.message,
                PairingIdentity {
                    node_id: "node-1",
                    pairing_id: &challenge.pairing_id,
                    certificate_fingerprint: &certificate,
                },
            )
            .unwrap();
        let proof = session.proof();
        let paired = window.confirm(now, &challenge.pairing_id, &proof).unwrap();
        assert_eq!(paired.node_id, "node-1");
        assert_eq!(paired.node_credential.len(), 43);
        session.verify_peer(&paired.confirmation).unwrap();
        assert!(window.confirm(now, &challenge.pairing_id, &proof).is_err());

        let executor = PairingExchange::start(PairingRole::Executor, &opened.code).unwrap();
        let message = executor.message();
        let guesses: Vec<_> = (0..5)
            .map(|_| window.start(now, "node-1", &message, &certificate).unwrap())
            .collect();
        assert!(window.start(now, "node-1", &message, &certificate).is_err());
        for guess in guesses {
            assert!(window.confirm(now, &guess.pairing_id, &[0; 32]).is_err());
        }
        assert_eq!(window.remaining(now), None);
        assert!(window
            .start(now, "node-1", &message, &certificate)
            .err()
            .unwrap()
            .to_string()
            .contains("closed"));
        let next = window.open(now, None).unwrap();
        assert_ne!(next.rendezvous_id, opened.rendezvous_id);
        assert!(next.code.bytes().all(|byte| byte.is_ascii_digit()));
        assert_eq!(window.remaining(now), Some(PAIRING_WINDOW));
        assert_eq!(window.remaining(now + PAIRING_WINDOW), None);
        assert!(window
            .start(now + PAIRING_WINDOW, "node-1", &message, &certificate)
            .is_err());
    }
}
