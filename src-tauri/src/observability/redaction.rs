use std::{env, collections::BTreeMap, sync::{OnceLock, RwLock, Mutex}};
use regex::Regex;
use serde_json::Value;

pub const POLICY_VERSION: u32 = 1;
const SECRET: &str = "[REDACTED]";
static SECRETS: OnceLock<RwLock<Vec<String>>> = OnceLock::new();

fn private_service(origin: String) -> String {
    static ALIAS: OnceLock<Regex> = OnceLock::new();
    if let Some(address) = origin.strip_prefix("address:") {
        if ALIAS.get_or_init(|| Regex::new(r"^service-[0-9a-f-]{36}-[1-9][0-9]*$").unwrap()).is_match(address) { return address.to_owned(); }
    }
    static SERVICES: OnceLock<Mutex<BTreeMap<String, String>>> = OnceLock::new();
    static PREFIX: OnceLock<String> = OnceLock::new();
    assert!(origin.len() <= 1024, "日志服务地址超过长度限制");
    let mut services = SERVICES.get_or_init(|| Mutex::new(BTreeMap::new())).lock().unwrap();
    if let Some(alias) = services.get(&origin) { return alias.clone(); }
    assert!(services.len() < 1024, "日志服务标识达到容量限制");
    let alias = format!("service-{}-{}", PREFIX.get_or_init(|| uuid::Uuid::new_v4().to_string()), services.len() + 1);
    services.insert(origin, alias.clone()); alias
}

pub fn register_secret(secret: &str) {
    if secret.len() >= 4 {
        let mut values = SECRETS.get_or_init(|| RwLock::new(Vec::new())).write().unwrap();
        if !values.iter().any(|value| value == secret) { values.push(secret.to_owned()); }
    }
}

pub fn text(value: &str) -> String {
    static TOKEN: OnceLock<Regex> = OnceLock::new();
    static FIELD: OnceLock<Regex> = OnceLock::new();
    static URL: OnceLock<Regex> = OnceLock::new();
    static APP_ASSET: OnceLock<Regex> = OnceLock::new();
    static ADDRESS: OnceLock<Regex> = OnceLock::new();
    static NETWORK_ADDRESS: OnceLock<Regex> = OnceLock::new();
    static ENVIRONMENT_SECRETS: OnceLock<Vec<String>> = OnceLock::new();
    let mut result = value.to_owned();
    if let Some(values) = SECRETS.get() { for value in values.read().unwrap().iter() { result = result.replace(value, SECRET); } }
    for name in ["USERPROFILE", "HOME"] {
        if let Ok(home) = env::var(name) { if home.len() > 3 { result = result.replace(&home, "<USER_HOME>").replace(&home.replace('\\', "/"), "<USER_HOME>"); } }
    }
    if let Ok(directory) = env::current_dir() {
        let directory = directory.to_string_lossy();
        result = result.replace(directory.as_ref(), "<WORKSPACE>").replace(&directory.replace('\\', "/"), "<WORKSPACE>");
    }
    for secret in ENVIRONMENT_SECRETS.get_or_init(|| env::vars().filter(|(name, value)| sensitive_key(name) && value.len() >= 6).map(|(_, value)| value).collect()) {
        result = result.replace(secret, SECRET);
    }
    result = TOKEN.get_or_init(|| Regex::new(r#"(?i)(?:Bearer|OAuth)\s+[^\s\"'<>]+|AIza[0-9A-Za-z_-]{20,}"#).unwrap()).replace_all(&result, SECRET).into_owned();
    result = FIELD.get_or_init(|| Regex::new(r#"(?i)((?:access[_-]?token|api[_-]?key|pairing[_-]?code|license[_-]?key|password|authorization|cookie|secret)\s*[=:]\s*)[^\s,;\"'}]+"#).unwrap())
        .replace_all(&result, format!("${{1}}{SECRET}")).into_owned();
    result = URL.get_or_init(|| Regex::new(r#"(?i)https?://[^\s\"'<>]+"#).unwrap()).replace_all(&result, |captures: &regex::Captures<'_>| {
        match reqwest::Url::parse(&captures[0]) {
            Ok(url) if APP_ASSET.get_or_init(|| Regex::new(r"^/assets/[A-Za-z0-9._-]+\.js(?::\d+(?::\d+)?)?\)?$").unwrap()).is_match(url.path()) => format!("<APP>{}", url.path()),
            Ok(url) => match url.host_str() {
                Some(host) if host == "google.com" || host.ends_with(".google.com") || host.ends_with(".googleapis.com") || host == "graph.mapillary.com" || host == "tiles.mapillary.com" => format!("{}://{host}/<ENDPOINT>", url.scheme()),
                _ => private_service(url.origin().ascii_serialization()),
            },
            Err(_) => "<URL>".to_owned(),
        }
    }).into_owned();
    result = ADDRESS.get_or_init(|| Regex::new(r#"(?i)(\b(?:hostname|host|address)[ \t]*[=:][ \t]*["']?)([^,\s;"')]+)"#).unwrap())
        .replace_all(&result, |capture: &regex::Captures<'_>| format!("{}{}", &capture[1], private_service(format!("address:{}", &capture[2])))).into_owned();
    NETWORK_ADDRESS.get_or_init(|| Regex::new(r#"(\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH)[ \t]+)([^\s,;"')]+)"#).unwrap())
        .replace_all(&result, |capture: &regex::Captures<'_>| format!("{}{}", &capture[1], private_service(format!("address:{}", &capture[2])))).into_owned()
}

pub fn sensitive_key(key: &str) -> bool {
    let key = key.to_ascii_lowercase().replace(['_', '-'], "");
    ["authorization", "cookie", "token", "apikey", "googlekey", "password", "secret", "pairingcode", "licensekey", "signature", "credential"].iter().any(|part| key.contains(part))
}

pub fn value(input: &Value) -> Value {
    match input {
        Value::String(string) => Value::String(text(string)),
        Value::Array(items) => Value::Array(items.iter().map(value).collect()),
        Value::Object(items) => Value::Object(items.iter().map(|(key, item)| (key.clone(), if sensitive_key(key) { Value::String(SECRET.into()) }
            else if ["eventId", "hostId", "runId", "processInstanceId", "parentProcessInstanceId", "producerId", "errorId", "incidentId", "reportId", "originRunId", "traceId", "operationId", "parentOperationId", "requestId"].contains(&key.as_str())
                && item.as_str().is_some_and(|value| value.len() == 36 && uuid::Uuid::parse_str(value).is_ok()) {
                assert!(!SECRETS.get().is_some_and(|secrets| secrets.read().unwrap().iter().any(|secret| secret == item.as_str().unwrap())), "诊断标识包含认证凭据");
                item.clone()
            }
            else if ["hostname", "host", "address"].contains(&key.to_lowercase().as_str()) && item.as_str().is_some_and(|value| !value.is_empty()) {
                Value::String(private_service(format!("address:{}", item.as_str().unwrap())))
            } else { value(item) })).collect()),
        other => other.clone(),
    }
}

pub fn limit(input: &mut Value, path: &str, fields: &mut Vec<String>, depth: usize) {
    if depth >= 32 { *input = Value::String("<DEPTH_LIMIT>".into()); fields.push(path.into()); return; }
    match input {
        Value::String(text) if text.len() > if path.ends_with(".stack") { 65536 } else { 8192 } => {
            let mut end = if path.ends_with(".stack") { 65536 } else { 8192 };
            while !text.is_char_boundary(end) { end -= 1; }
            text.truncate(end);
            fields.push(path.into());
        }
        Value::Array(items) => {
            if items.len() > 128 { items.truncate(128); fields.push(path.into()); }
            for (index, item) in items.iter_mut().enumerate() { limit(item, &format!("{path}.{index}"), fields, depth + 1); }
        }
        Value::Object(items) => for (key, item) in items { limit(item, &format!("{path}.{key}"), fields, depth + 1); },
        _ => {}
    }
}
