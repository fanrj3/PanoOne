use base64::Engine;
use ed25519_dalek::{SigningKey, VerifyingKey};
use keyring::{Entry, Error};
use rand::rngs::OsRng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::sync::Mutex;

static DEVICE_ID_ACCESS: Mutex<()> = Mutex::new(());
const SERVICE: &str = "PanoOn";
const USER: &str = "device-identity-v1";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct DeviceIdentity {
    pub(crate) device_id: String,
    pub(crate) fingerprint: String,
    pub(crate) public_key: String,
    pub(crate) private_key: String,
}

fn entry() -> Result<Entry, String> {
    Entry::new(SERVICE, USER).map_err(|_| "无法访问系统设备身份存储".to_string())
}

fn public_key_spki(verifying: &VerifyingKey) -> Vec<u8> {
    let mut der = vec![0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];
    der.extend_from_slice(verifying.as_bytes());
    der
}

fn private_key_pkcs8(signing: &SigningKey) -> Vec<u8> {
    let mut der = vec![0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20];
    der.extend_from_slice(&signing.to_bytes());
    der
}

fn create_identity() -> DeviceIdentity {
    let signing = SigningKey::generate(&mut OsRng);
    let public_der = public_key_spki(&signing.verifying_key());
    let public_key = base64::engine::general_purpose::STANDARD.encode(&public_der);
    let private_key = base64::engine::general_purpose::STANDARD.encode(private_key_pkcs8(&signing));
    let fingerprint = format!("sha256:{}", Sha256::digest(&public_der).iter().map(|value| format!("{value:02x}")).collect::<String>());
    let device_id = format!("node_{}", &fingerprint[7..]);
    DeviceIdentity { device_id, fingerprint, public_key, private_key }
}

pub(crate) fn identity() -> Result<DeviceIdentity, String> {
    let _guard = DEVICE_ID_ACCESS.lock().map_err(|_| "设备身份存储状态无效".to_string())?;
    let credential = entry()?;
    match credential.get_password() {
        Ok(value) => {
            if value.starts_with("node_") {
                let identity = create_identity();
                let serialized = serde_json::to_string(&identity).map_err(|error| error.to_string())?;
                credential.set_password(&serialized).map_err(|_| "无法迁移系统设备身份".to_string())?;
                return Ok(identity);
            }
            let identity: DeviceIdentity = serde_json::from_str(&value).map_err(|_| "系统设备身份格式无效，请在偏好设置中重置设备身份".to_string())?;
            if identity.device_id.starts_with("node_") && identity.fingerprint.starts_with("sha256:") && !identity.public_key.is_empty() && !identity.private_key.is_empty() {
                Ok(identity)
            } else { Err("系统设备身份格式无效，请在偏好设置中重置设备身份".to_string()) }
        }
        Err(Error::NoEntry) => {
            let identity = create_identity();
            let serialized = serde_json::to_string(&identity).map_err(|error| error.to_string())?;
            credential.set_password(&serialized).map_err(|_| "无法保存系统设备身份".to_string())?;
            Ok(identity)
        }
        Err(_) => Err("无法从系统凭据管理器读取设备身份".to_string()),
    }
}

pub(crate) fn worker_device_id() -> Result<String, String> {
    Ok(identity()?.device_id)
}
