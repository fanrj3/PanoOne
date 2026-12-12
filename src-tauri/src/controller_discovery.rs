//! Where this computer's desktop controller actually listens.
//!
//! The desktop starts its controller on the configured port (8787 by default)
//! and moves it to a free port when another program holds that one: Windows
//! can give a low port to any outgoing connection when its dynamic port range
//! starts low. The desktop records the port it ended up on here. The CLI, TUI
//! and MCP launcher default to 8787 and follow the record.

use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

/// The controller port every client assumes unless told otherwise.
pub const DEFAULT_CONTROLLER_PORT: u16 = 8787;
const RECORD_FILE: &str = "local-controller.json";
// A live loopback listener accepts at once. Windows takes about two seconds
// to refuse a port nobody listens on, so a short timeout also means "no".
const ACCEPT_TIMEOUT: Duration = Duration::from_millis(400);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalControllerRecord {
    pub port: u16,
    pub requested_port: u16,
    pub pid: Option<u32>,
    pub updated_at_millis: i64,
}

/// `<runtime directory>/local-controller.json`, shared by every PanoOne app
/// of this user.
pub fn record_path() -> Option<PathBuf> {
    crate::runtime::process_lifecycle::runtime_directory()
        .ok()
        .map(|directory| directory.join(RECORD_FILE))
}

pub fn read_record(path: &Path) -> Option<LocalControllerRecord> {
    let bytes = std::fs::read(path).ok()?;
    if bytes.len() > 4096 {
        return None;
    }
    serde_json::from_slice::<LocalControllerRecord>(&bytes)
        .ok()
        .filter(|record| record.port >= 1024 && record.requested_port >= 1024)
}

pub(crate) fn write_record(path: &Path, record: &LocalControllerRecord) -> Result<(), String> {
    let directory = path.parent().ok_or("本机控制服务记录缺少目录")?;
    std::fs::create_dir_all(directory).map_err(|error| error.to_string())?;
    let temporary = path.with_extension(format!("{}.part", std::process::id()));
    let bytes = serde_json::to_vec(record).map_err(|error| error.to_string())?;
    std::fs::write(&temporary, bytes).map_err(|error| error.to_string())?;
    std::fs::rename(&temporary, path).map_err(|error| {
        let _ = std::fs::remove_file(&temporary);
        error.to_string()
    })
}

/// Records where the desktop's controller listens. Without the record the
/// clients only lose the automatic follow, so a failure is logged, not raised.
pub(crate) fn publish(port: u16, requested_port: u16, pid: Option<u32>) {
    let Some(path) = record_path() else { return };
    let record = LocalControllerRecord {
        port,
        requested_port,
        pid,
        updated_at_millis: chrono::Utc::now().timestamp_millis(),
    };
    if let Err(error) = write_record(&path, &record) {
        eprintln!("PanoOn could not record the local controller port: {error}");
    }
}

/// The port an earlier start moved the controller to because `requested`
/// was taken.
pub(crate) fn moved_from(requested: u16) -> Option<u16> {
    record_path()
        .and_then(|path| read_record(&path))
        .filter(|record| record.requested_port == requested && record.port != requested)
        .map(|record| record.port)
}

/// Removes the record while it still names `port`.
pub(crate) fn forget(port: u16) {
    if let Some(path) = record_path() {
        forget_at(&path, port);
    }
}

fn forget_at(path: &Path, port: u16) {
    if read_record(path).is_some_and(|record| record.port == port) {
        let _ = std::fs::remove_file(path);
    }
}

/// True when something accepts TCP connections on `127.0.0.1:port`.
pub fn loopback_accepting(port: u16) -> bool {
    TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), ACCEPT_TIMEOUT).is_ok()
}

/// Returns the desktop controller's URL when `url` is the default local
/// endpoint, nothing answers there, and the desktop recorded a live
/// controller on another port. Any other URL comes back normalized.
pub fn follow_local_controller(url: &str) -> String {
    follow_at(url, record_path().as_deref(), loopback_accepting)
}

fn follow_at(url: &str, record: Option<&Path>, accepting: impl Fn(u16) -> bool) -> String {
    let normalized = crate::service::normalize_server_url(url);
    let default_endpoint = reqwest::Url::parse(&normalized).is_ok_and(|parsed| {
        parsed.scheme() == "http"
            && parsed.host_str().is_some_and(crate::service::host_is_loopback)
            && parsed.port_or_known_default() == Some(DEFAULT_CONTROLLER_PORT)
            && matches!(parsed.path(), "" | "/")
            && parsed.query().is_none()
    });
    if !default_endpoint {
        return normalized;
    }
    let Some(record) = record.and_then(read_record) else {
        return normalized;
    };
    // An answer on 8787 wins: the client may have started its own controller.
    if record.port == DEFAULT_CONTROLLER_PORT
        || !accepting(record.port)
        || accepting(DEFAULT_CONTROLLER_PORT)
    {
        return normalized;
    }
    format!("http://127.0.0.1:{}", record.port)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record_file(port: u16) -> PathBuf {
        let path = std::env::temp_dir()
            .join(format!("panoon-local-controller-{}.json", uuid::Uuid::new_v4()));
        write_record(&path, &LocalControllerRecord {
            port,
            requested_port: DEFAULT_CONTROLLER_PORT,
            pid: Some(42),
            updated_at_millis: 1,
        })
        .unwrap();
        path
    }

    #[test]
    fn default_endpoint_follows_a_live_recorded_controller_while_8787_is_silent() {
        let path = record_file(28787);
        let moved = |port: u16| port == 28787;
        assert_eq!(follow_at("http://127.0.0.1:8787/", Some(&path), moved), "http://127.0.0.1:28787");
        assert_eq!(follow_at("http://localhost:8787", Some(&path), moved), "http://127.0.0.1:28787");
        assert_eq!(follow_at("", Some(&path), moved), "http://127.0.0.1:28787");
        // Something answers on 8787, or the recorded controller is gone.
        assert_eq!(follow_at("http://127.0.0.1:8787", Some(&path), |_| true), "http://127.0.0.1:8787");
        assert_eq!(follow_at("http://127.0.0.1:8787", Some(&path), |_| false), "http://127.0.0.1:8787");
        // Only the default local endpoint follows.
        assert_eq!(follow_at("http://127.0.0.1:9000", Some(&path), moved), "http://127.0.0.1:9000");
        assert_eq!(follow_at("http://192.168.1.20:8787", Some(&path), moved), "http://192.168.1.20:8787");
        assert_eq!(follow_at("https://127.0.0.1:8787", Some(&path), moved), "https://127.0.0.1:8787");
        assert_eq!(follow_at("http://127.0.0.1:8787", None, moved), "http://127.0.0.1:8787");
        forget_at(&path, 9000);
        assert!(path.is_file(), "a record naming another port stays");
        forget_at(&path, 28787);
        assert!(!path.exists());
    }

    #[test]
    fn invalid_records_are_ignored() {
        let path = std::env::temp_dir()
            .join(format!("panoon-local-controller-{}.json", uuid::Uuid::new_v4()));
        for body in ["not json", r#"{"port":80,"requestedPort":8787,"pid":null,"updatedAtMillis":1}"#] {
            std::fs::write(&path, body).unwrap();
            assert_eq!(read_record(&path), None);
            assert_eq!(follow_at("http://127.0.0.1:8787", Some(&path), |port| port != 8787), "http://127.0.0.1:8787");
        }
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn a_live_listener_accepts_and_a_closed_port_does_not() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(loopback_accepting(port));
        drop(listener);
        assert!(!loopback_accepting(port));
    }
}
