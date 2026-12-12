#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn get_mcp_integration_status(
) -> Result<crate::mcp_launcher::McpIntegrationStatus, String> {
    tauri::async_runtime::spawn_blocking(crate::mcp_launcher::integration_status)
        .await
        .map_err(|error| error.to_string())?
}
