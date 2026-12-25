//! The app's way into the Kernel API v2 (design §5.5). The Plugins page calls
//! `/v2` through this command, so the desktop principal's token stays in the
//! shell and never reaches the webview. The browser UI, served by the web
//! launcher, goes through the same command.

use serde_json::{json, Value};

use crate::app_state::AppState;
use crate::kernel_api::KernelClient;

/// The routes the UI may call. Issuing tokens, requesting approvals,
/// reloading the policy and calling plugin tools are left to their own channels.
fn route_allowed(method: &str, path: &str) -> bool {
    let (route, query) = path.split_once('?').unwrap_or((path, ""));
    let safe_route = route.starts_with("/v2/")
        && !route.contains("..")
        && !route.contains("//")
        && route.chars().all(|c| c.is_ascii_alphanumeric() || "/-._".contains(c));
    let safe_query = query.chars().all(|c| c.is_ascii_alphanumeric() || "=&-._+%".contains(c));
    if !safe_route || !safe_query {
        return false;
    }
    let under = |prefix: &str| route == prefix || route.starts_with(&format!("{prefix}/"));
    let segments: Vec<&str> = route.split('/').collect();
    let valid_source = |name: &str| crate::kernel_api::source_namespace(name).is_ok();
    let source_detail = matches!(segments.as_slice(), ["", "v2", "sources", name] if valid_source(name));
    let source_action = matches!(segments.as_slice(), ["", "v2", "sources", name, "estimate" | "discover" | "parse-ids"] if valid_source(name));
    let valid_job = |id: &str| id.len() == 36 && uuid::Uuid::parse_str(id).is_ok();
    let discovery_job = matches!(segments.as_slice(), ["", "v2", "discovery", "jobs", id] if valid_job(id));
    let cancel_discovery = matches!(segments.as_slice(), ["", "v2", "discovery", "jobs", id, "cancel"] if valid_job(id));
    let acquisition = matches!(segments.as_slice(), ["", "v2", "projects", _, "acquisitions"]);
    let standalone_acquisition = matches!(route, "/v2/acquisitions" | "/v2/acquisitions/find");
    let credential_check = matches!(segments.as_slice(), ["", "v2", "credentials", namespace, id, "check"]
        if !namespace.is_empty() && !id.is_empty());
    let credential_status = matches!(segments.as_slice(), ["", "v2", "credentials", namespace, id]
        if !namespace.is_empty() && !id.is_empty());
    let task = matches!(segments.as_slice(), ["", "v2", "tasks", _]);
    let task_control = matches!(segments.as_slice(), ["", "v2", "tasks", _, "pause" | "resume" | "retry" | "cancel"]);
    let node_control = matches!(segments.as_slice(), ["", "v2", "nodes", "executors", id, "pause" | "resume" | "drain" | "stop"]
        if (1..=128).contains(&id.len()) && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_'));
    let decision = |prefix: &str| {
        route.starts_with(&format!("{prefix}/")) && (route.ends_with("/approve") || route.ends_with("/deny") || route.ends_with("/accept") || route.ends_with("/reject"))
    };
    let plugin_control = matches!(segments.as_slice(), ["", "v2", "plugins", id, "enable" | "disable" | "settings"]
        if !id.is_empty() && *id != "installs");
    // `/v2/approvals/recorded/{action}/{sha256}`: withdrawing a recorded approval.
    let withdraw = || {
        let segments: Vec<&str> = route.split('/').collect();
        matches!(segments.as_slice(), ["", "v2", "approvals", "recorded", action, sha256]
            if !action.is_empty() && sha256.len() == 64 && sha256.chars().all(|c| c.is_ascii_hexdigit()))
    };
    match method {
        "GET" => route == "/v2/status" || route == "/v2/policy" || route == "/v2/sources" || source_detail || discovery_job || under("/v2/plugins") || under("/v2/approvals") || task || credential_status
            || matches!(route, "/v2/nodes/pairing" | "/v2/nodes/executors" | "/v2/postprocessors"),
        "POST" => route == "/v2/plugins/installs" || decision("/v2/plugins/installs") || decision("/v2/approvals") || plugin_control || acquisition || standalone_acquisition || task_control || credential_check
            || matches!(route, "/v2/nodes/pairing/open" | "/v2/nodes/pairing/close") || node_control || source_action || cancel_discovery,
        "DELETE" => (under("/v2/plugins") && !under("/v2/plugins/installs") && route != "/v2/plugins") || withdraw(),
        _ => false,
    }
}

/// The desktop token of the service this app started on `controller_port`,
/// or else the CLI token that service wrote, for one started by the MCP host.
pub(crate) fn client_for(state: &AppState, controller_port: u16) -> Result<KernelClient, String> {
    let base = format!("http://127.0.0.1:{controller_port}");
    let token = {
        let runtime = state.node_runtime.lock().map_err(|_| "The service state is unavailable.".to_string())?;
        runtime
            .controller
            .as_ref()
            .filter(|controller| controller.port == controller_port)
            .and_then(|controller| controller.kernel_token.clone())
    };
    match token {
        Some(token) => KernelClient::new(&base, &token),
        None => KernelClient::for_cli(&base),
    }
}

/// Calls a `/v2` route and returns `{status, body}` whatever the status, so
/// the UI can show error codes and install problems.
pub(crate) async fn kernel_request_inner(
    state: &AppState,
    controller_port: u16,
    method: &str,
    path: &str,
    body: Option<Value>,
) -> Result<Value, String> {
    let method = method.to_ascii_uppercase();
    if !route_allowed(&method, path) {
        return Err(format!("{method} {path} is not available to the app."));
    }
    let client = client_for(state, controller_port)?;
    let (status, body) = client.request(&method, path, body.as_ref()).await?;
    Ok(json!({ "status": status, "body": body }))
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn kernel_request(
    state: tauri::State<'_, AppState>,
    controller_port: u16,
    method: String,
    path: String,
    body: Option<Value>,
) -> Result<Value, String> {
    kernel_request_inner(&state, controller_port, &method, &path, body).await
}

#[cfg(test)]
mod tests {
    use super::route_allowed;

    #[test]
    fn the_app_reaches_only_its_kernel_routes() {
        for (method, path) in [
            ("GET", "/v2/status"),
            ("GET", "/v2/plugins"),
            ("GET", "/v2/plugins/test.fake-source/settings"),
            ("GET", "/v2/sources"),
            ("GET", "/v2/sources/street-view"),
            ("POST", "/v2/sources/street-view/discover"),
            ("POST", "/v2/sources/street-view/estimate"),
            ("POST", "/v2/sources/street-view/parse-ids"),
            ("GET", "/v2/discovery/jobs/2b1c5f0e-0f7a-4a53-9a43-1c2d3e4f5a6b"),
            ("POST", "/v2/discovery/jobs/2b1c5f0e-0f7a-4a53-9a43-1c2d3e4f5a6b/cancel"),
            ("GET", "/v2/postprocessors"),
            ("POST", "/v2/sources/gsv/estimate"),
            ("POST", "/v2/credentials/example/token/check"),
            ("GET", "/v2/plugins/installs?state=pending"),
            ("GET", "/v2/approvals?state=pending"),
            ("POST", "/v2/projects/project-1/acquisitions"),
            ("POST", "/v2/acquisitions"),
            ("POST", "/v2/acquisitions/find"),
            ("GET", "/v2/credentials/example/token"),
            ("GET", "/v2/tasks/task-1"),
            ("POST", "/v2/tasks/task-1/pause"),
            ("POST", "/v2/tasks/task-1/resume"),
            ("POST", "/v2/tasks/task-1/retry"),
            ("POST", "/v2/tasks/task-1/cancel"),
            ("GET", "/v2/nodes/pairing"),
            ("POST", "/v2/nodes/pairing/open"),
            ("POST", "/v2/nodes/pairing/close"),
            ("GET", "/v2/nodes/executors"),
            ("POST", "/v2/nodes/executors/native_worker-1/pause"),
            ("POST", "/v2/nodes/executors/native_worker-1/resume"),
            ("POST", "/v2/nodes/executors/native_worker-1/drain"),
            ("POST", "/v2/nodes/executors/native_worker-1/stop"),
            ("POST", "/v2/plugins/installs"),
            ("POST", "/v2/plugins/installs/2b1c5f0e-0f7a-4a53-9a43-1c2d3e4f5a6b/accept"),
            ("POST", "/v2/plugins/installs/2b1c5f0e-0f7a-4a53-9a43-1c2d3e4f5a6b/reject"),
            ("POST", "/v2/approvals/2b1c5f0e-0f7a-4a53-9a43-1c2d3e4f5a6b/approve"),
            ("POST", "/v2/approvals/2b1c5f0e-0f7a-4a53-9a43-1c2d3e4f5a6b/deny"),
            ("DELETE", "/v2/plugins/test.fake-source?version=0.1.0"),
            ("POST", "/v2/plugins/test.fake-source/enable"),
            ("POST", "/v2/plugins/test.fake-source/disable"),
            ("POST", "/v2/plugins/test.fake-source/settings"),
            ("GET", "/v2/approvals/recorded"),
            ("DELETE", "/v2/approvals/recorded/module.load/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"),
        ] {
            assert!(route_allowed(method, path), "{method} {path}");
        }
        for (method, path) in [
            ("POST", "/v2/tokens"),
            ("PUT", "/v2/credentials/example/token"),
            ("POST", "/v2/sources/example/lookup"),
            ("POST", "/v2/sources/example.other/discover"),
            ("POST", "/v2/sources/1source/estimate"),
            ("GET", "/v2/sources/street-view/discover"),
            ("GET", "/v2/discovery/jobs/invalid"),
            ("POST", "/v2/discovery/jobs/2b1c5f0e-0f7a-4a53-9a43-1c2d3e4f5a6b/retry"),
            ("POST", "/v2/approvals"),
            ("POST", "/v2/tasks/task-1/delete"),
            ("GET", "/v2/tasks/task-1/pause"),
            ("GET", "/v2/nodes/pairing/open"),
            ("POST", "/v2/nodes/pairing"),
            ("POST", "/v2/nodes/executors/register"),
            ("POST", "/v2/nodes/executors/node-1/heartbeat"),
            ("POST", "/v2/nodes/executors/node.1/stop"),
            ("POST", "/v2/policy/reload"),
            ("GET", "/v1/jobs"),
            ("GET", "/v2/events"),
            ("DELETE", "/v2/plugins"),
            ("DELETE", "/v2/plugins/installs/x"),
            ("GET", "/v2/plugins/../tokens"),
            ("GET", "/v2/plugins?state=<x>"),
            ("PUT", "/v2/plugins"),
            ("GET", "http://example.com/v2/plugins"),
            ("POST", "/v2/plugins/installs/enable"),
            ("POST", "/v2/plugins//disable"),
            ("POST", "/v2/plugins/a/b/disable"),
            ("POST", "/v2/plugins/installs/settings"),
            ("POST", "/v2/tools/fake.echo/call"),
            ("DELETE", "/v2/approvals/recorded"),
            ("DELETE", "/v2/approvals/recorded/module.load/abc"),
            ("DELETE", "/v2/approvals/2b1c5f0e-0f7a-4a53-9a43-1c2d3e4f5a6b"),
        ] {
            assert!(!route_allowed(method, path), "{method} {path}");
        }
    }
}
