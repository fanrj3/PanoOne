//! Moves the desktop's local controller off a port another program holds.
//!
//! Windows gives every outgoing connection a port from its dynamic range.
//! When that range starts low (one machine had 1024-15000), any program can
//! sit on 8787 for a while and the controller's listen fails. Before starting
//! the controller, the desktop checks the port. When another program holds
//! it, the controller starts on a free port between that range and Windows'
//! default one, and the frontend is told about the move.

use std::net::TcpListener;
use std::ops::RangeInclusive;

use serde::Serialize;

/// Above the low dynamic range seen on one machine (1024-15000) and below
/// Windows' default range (49152 and up).
pub(crate) const FALLBACK_PORTS: RangeInclusive<u16> = 15001..=49151;
/// Tried first, so a moved controller lands on a recognisable port.
const PREFERRED_FALLBACK_PORTS: [u16; 2] = [28787, 38787];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PortOwner {
    pub(crate) pid: u32,
    pub(crate) name: Option<String>,
    pub(crate) listening: bool,
}

/// Sent to the frontend when the controller did not get the port it asked for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ControllerPortFallback {
    pub(crate) requested_port: u16,
    pub(crate) port: u16,
    pub(crate) owner: Option<PortOwner>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PortState {
    Free,
    /// Another program holds the port, so no controller can listen there.
    HeldByOtherProgram(Option<PortOwner>),
    /// Something listens there that may be a PanoOne controller. A second
    /// controller on another port could split its job queue, so stay put.
    MaybeController(Option<PortOwner>),
}

pub(crate) struct PortChoice {
    pub(crate) port: u16,
    pub(crate) fallback: Option<ControllerPortFallback>,
}

/// The controller listens on every interface, so only a wildcard bind
/// predicts its listen; a loopback bind can succeed while another program
/// holds the port on a LAN address.
pub(crate) fn port_state(port: u16) -> PortState {
    let bindable = TcpListener::bind(("0.0.0.0", port)).is_ok();
    match tcp_port_owners(port) {
        Some(owners) => {
            if let Some(listener) = owners.iter().find(|owner| owner.listening) {
                return classify_listener(listener.clone());
            }
            if bindable { PortState::Free } else { PortState::HeldByOtherProgram(owners.into_iter().next()) }
        }
        // Without an owner table, a refused connection is the evidence that
        // nobody listens.
        None if bindable => PortState::Free,
        None if crate::controller_discovery::loopback_accepting(port) => PortState::MaybeController(None),
        None => PortState::HeldByOtherProgram(None),
    }
}

fn classify_listener(owner: PortOwner) -> PortState {
    match owner.name.as_deref() {
        Some(name) if !is_controller_runtime(name) => PortState::HeldByOtherProgram(Some(owner)),
        _ => PortState::MaybeController(Some(owner)),
    }
}

/// Executables a PanoOne controller can run as: the bundled runtime or Node.
fn is_controller_runtime(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    let stem = name.strip_suffix(".exe").unwrap_or(&name);
    stem == "node" || stem.starts_with("panoon-service-runtime")
}

/// Picks the desktop controller's port: `requested`, unless another program
/// holds it and no PanoOne controller answers there.
pub(crate) async fn choose_controller_port(requested: u16) -> Result<PortChoice, String> {
    let state = port_state(requested);
    let same = PortChoice { port: requested, fallback: None };
    if state == PortState::Free {
        return Ok(same);
    }
    if super::service_supervisor::controller_health_ok(&format!("http://127.0.0.1:{requested}")).await {
        return Ok(same);
    }
    match state {
        PortState::HeldByOtherProgram(owner) => {
            // An earlier start already moved the controller off `requested`.
            // Join it: a second controller would split the job queue.
            if let Some(port) = crate::controller_discovery::moved_from(requested) {
                if super::service_supervisor::controller_health_ok(&format!("http://127.0.0.1:{port}")).await {
                    return Ok(PortChoice {
                        port,
                        fallback: Some(ControllerPortFallback { requested_port: requested, port, owner }),
                    });
                }
            }
            move_from(requested, owner)
        }
        // Let the normal start path decide: it joins a controller that
        // recovers, and otherwise reports the port as taken.
        _ => Ok(same),
    }
}

pub(crate) fn move_from(requested: u16, owner: Option<PortOwner>) -> Result<PortChoice, String> {
    let port = fallback_candidates(requested)
        .find(|port| port_state(*port) == PortState::Free)
        .ok_or_else(|| format!(
            "端口 {requested} 被{}占用，并且 {}–{} 之间也没有可用端口，后台服务无法启动。",
            describe_owner(owner.as_ref()), FALLBACK_PORTS.start(), FALLBACK_PORTS.end(),
        ))?;
    Ok(PortChoice { port, fallback: Some(ControllerPortFallback { requested_port: requested, port, owner }) })
}

fn fallback_candidates(requested: u16) -> impl Iterator<Item = u16> {
    PREFERRED_FALLBACK_PORTS.into_iter().chain(FALLBACK_PORTS).filter(move |port| {
        *port != requested
            && !crate::mcp_launcher::MCP_FALLBACK_PORTS.contains(port)
            && *port != crate::lan_pairing::DISCOVERY_PORT
    })
}

/// Explains a listen failure on `port` after the controller already exited.
pub(crate) fn held_port_message(port: u16) -> String {
    let owner = match port_state(port) {
        PortState::HeldByOtherProgram(owner) | PortState::MaybeController(owner) => owner,
        PortState::Free => None,
    };
    format!("端口 {port} 被{}占用，后台服务无法在这个端口启动。", describe_owner(owner.as_ref()))
}

fn describe_owner(owner: Option<&PortOwner>) -> String {
    match owner {
        Some(PortOwner { pid, name: Some(name), .. }) => format!(" {name}（PID {pid}）"),
        Some(PortOwner { pid, name: None, .. }) => format!(" PID {pid} 的程序"),
        None => "其他程序".to_string(),
    }
}

/// Every process with a TCP socket on `port`, or `None` where the owner
/// table is unavailable.
#[cfg(windows)]
fn tcp_port_owners(port: u16) -> Option<Vec<PortOwner>> {
    use windows::Win32::NetworkManagement::IpHelper::{
        MIB_TCP6ROW_OWNER_PID, MIB_TCPROW_OWNER_PID, MIB_TCP_STATE_LISTEN,
    };
    const AF_INET: u32 = 2;
    const AF_INET6: u32 = 23;
    let listen = MIB_TCP_STATE_LISTEN.0 as u32;
    // Rows hold the port in network byte order in the low 16 bits.
    let local_port = |value: u32| u16::from_be((value & 0xffff) as u16);
    let mut sockets: Vec<(u32, bool)> = Vec::new();
    for row in table_rows::<MIB_TCPROW_OWNER_PID>(AF_INET)? {
        if local_port(row.dwLocalPort) == port { sockets.push((row.dwOwningPid, row.dwState == listen)); }
    }
    for row in table_rows::<MIB_TCP6ROW_OWNER_PID>(AF_INET6)? {
        if local_port(row.dwLocalPort) == port { sockets.push((row.dwOwningPid, row.dwState == listen)); }
    }
    // PID 0 owns closed connections (TIME_WAIT); nothing holds them.
    sockets.retain(|(pid, _)| *pid != 0);
    sockets.sort_by_key(|(_, listening)| !listening);
    sockets.dedup();
    let names = process_names(&sockets.iter().map(|(pid, _)| *pid).collect::<Vec<_>>());
    Some(sockets.into_iter()
        .map(|(pid, listening)| PortOwner { pid, name: names.get(&pid).cloned(), listening })
        .collect())
}

#[cfg(not(windows))]
fn tcp_port_owners(_port: u16) -> Option<Vec<PortOwner>> {
    None
}

/// Reads one `GetExtendedTcpTable` (owner PID, all states) for `family`.
#[cfg(windows)]
fn table_rows<Row: Copy>(family: u32) -> Option<Vec<Row>> {
    use windows::Win32::NetworkManagement::IpHelper::{GetExtendedTcpTable, TCP_TABLE_OWNER_PID_ALL};
    const NO_ERROR: u32 = 0;
    const ERROR_INSUFFICIENT_BUFFER: u32 = 122;
    let mut size = 0u32;
    let mut result = unsafe { GetExtendedTcpTable(None, &mut size, false, family, TCP_TABLE_OWNER_PID_ALL, 0) };
    // Connections can open between the size query and the read.
    for _ in 0..4 {
        if result != ERROR_INSUFFICIENT_BUFFER { break; }
        // u32 storage keeps the table's 4-byte alignment.
        let mut buffer = vec![0u32; (size as usize).div_ceil(4) + 1];
        let mut capacity = (buffer.len() * 4) as u32;
        result = unsafe {
            GetExtendedTcpTable(Some(buffer.as_mut_ptr().cast()), &mut capacity, false, family, TCP_TABLE_OWNER_PID_ALL, 0)
        };
        if result == NO_ERROR {
            // Layout: a u32 entry count, then the rows (4-byte aligned).
            let count = buffer[0] as usize;
            let row_size = std::mem::size_of::<Row>();
            if 4 + count.checked_mul(row_size)? > capacity as usize { return None; }
            let rows = unsafe {
                std::slice::from_raw_parts(buffer.as_ptr().add(1).cast::<Row>(), count)
            };
            return Some(rows.to_vec());
        }
        size = capacity;
    }
    None
}

#[cfg(windows)]
fn process_names(pids: &[u32]) -> std::collections::HashMap<u32, String> {
    use std::os::windows::io::{FromRawHandle, OwnedHandle};
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS,
    };
    let mut names = std::collections::HashMap::new();
    if pids.is_empty() { return names; }
    let Ok(raw) = (unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else { return names };
    let snapshot = unsafe { OwnedHandle::from_raw_handle(raw.0) };
    let handle = windows::Win32::Foundation::HANDLE(std::os::windows::io::AsRawHandle::as_raw_handle(&snapshot));
    let mut entry = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
    if unsafe { Process32FirstW(handle, &mut entry) }.is_err() { return names; }
    loop {
        if pids.contains(&entry.th32ProcessID) {
            let length = entry.szExeFile.iter().position(|value| *value == 0).unwrap_or(entry.szExeFile.len());
            names.insert(entry.th32ProcessID, String::from_utf16_lossy(&entry.szExeFile[..length]));
        }
        if unsafe { Process32NextW(handle, &mut entry) }.is_err() { break; }
    }
    names
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fallback_ports_skip_the_requested_mcp_and_discovery_ports() {
        let candidates: Vec<u16> = fallback_candidates(28787).take(20_000).collect();
        assert_eq!(candidates[0], 38787, "the preferred ports come first");
        assert!(!candidates.contains(&28787));
        assert!(!candidates.contains(&crate::lan_pairing::DISCOVERY_PORT));
        assert!(candidates.iter().all(|port| FALLBACK_PORTS.contains(port)));
        assert!(candidates.iter().all(|port| !crate::mcp_launcher::MCP_FALLBACK_PORTS.contains(port)));
    }

    #[test]
    fn only_the_controller_runtimes_count_as_possible_controllers() {
        for name in ["node.exe", "NODE.EXE", "node", "panoon-service-runtime.exe", "panoon-service-runtime-x86_64-pc-windows-msvc.exe"] {
            assert!(is_controller_runtime(name), "{name}");
        }
        for name in ["iCloudDrive.exe", "nodejs-helper.exe", "panoon.exe", "python.exe"] {
            assert!(!is_controller_runtime(name), "{name}");
        }
    }

    #[test]
    fn a_free_port_stays_and_a_listener_of_another_program_moves_the_controller() {
        let listener = TcpListener::bind(("0.0.0.0", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let state = port_state(port);
        if cfg!(windows) {
            let PortState::HeldByOtherProgram(Some(owner)) = state else { panic!("unexpected {state:?}") };
            assert_eq!(owner.pid, std::process::id());
            assert!(owner.listening);
        } else {
            assert_ne!(state, PortState::Free);
        }
        drop(listener);
        assert_eq!(port_state(port), PortState::Free);
    }

    // The case seen on 2026-11-27: iCloudDrive.exe held 8787 as the local
    // port of an outgoing connection. Nobody listened, yet the controller's
    // wildcard listen failed.
    #[cfg(windows)]
    #[tokio::test]
    async fn the_local_port_of_an_outgoing_connection_moves_the_controller() {
        let server = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let client = std::net::TcpStream::connect(server.local_addr().unwrap()).unwrap();
        let _accepted = server.accept().unwrap();
        let held = client.local_addr().unwrap().port();
        let PortState::HeldByOtherProgram(Some(owner)) = port_state(held) else {
            panic!("an outgoing connection's port must count as held: {:?}", port_state(held));
        };
        assert_eq!(owner.pid, std::process::id());
        assert!(!owner.listening);
        assert!(owner.name.as_deref().is_some_and(|name| name.to_ascii_lowercase().ends_with(".exe")));

        let choice = choose_controller_port(held).await.unwrap();
        assert_ne!(choice.port, held);
        assert!(FALLBACK_PORTS.contains(&choice.port));
        assert!(TcpListener::bind(("0.0.0.0", choice.port)).is_ok(), "the new port must be free");
        let fallback = choice.fallback.expect("a move must be reported");
        assert_eq!(fallback.requested_port, held);
        assert_eq!(fallback.port, choice.port);
        assert_eq!(fallback.owner, Some(owner));
        let message = held_port_message(held);
        assert!(message.contains(&held.to_string()) && message.contains(&format!("PID {}", std::process::id())), "{message}");
    }

    #[tokio::test]
    async fn a_free_requested_port_is_kept() {
        let port = TcpListener::bind(("0.0.0.0", 0)).unwrap().local_addr().unwrap().port();
        let choice = choose_controller_port(port).await.unwrap();
        assert_eq!(choice.port, port);
        assert!(choice.fallback.is_none());
    }
}
