use serde::Serialize;

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AppVersionInfo {
    name: String,
    version: String,
    build_id: String,
}

pub(crate) fn app_version_info() -> AppVersionInfo {
    AppVersionInfo {
        name: "PanoOne".to_string(),
        version: env!("CARGO_PKG_VERSION").to_string(),
        build_id: option_env!("PANOON_BUILD_ID").unwrap_or("").to_string(),
    }
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn get_app_version() -> AppVersionInfo {
    app_version_info()
}

#[cfg(feature = "desktop")]
fn no_stable_release(body: &[u8]) -> bool {
    #[derive(serde::Deserialize)]
    struct Release {
        draft: bool,
        prerelease: bool,
    }
    serde_json::from_slice::<Vec<Release>>(body).is_ok_and(|releases| {
        releases.len() < 100 && releases.iter().all(|release| release.draft || release.prerelease)
    })
}

// The updater reports the same error for a missing manifest and for non-2xx
// responses. Only a complete public release list can confirm a first release is pending.
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn github_has_no_stable_release() -> bool {
    let Ok(client) = reqwest::Client::builder()
        .user_agent(concat!("PanoOne/", env!("CARGO_PKG_VERSION")))
        .timeout(std::time::Duration::from_secs(8))
        .redirect(reqwest::redirect::Policy::none())
        .build()
    else {
        return false;
    };
    let Ok(response) = client
        .get("https://api.github.com/repos/fanrj3/PanoOne/releases?per_page=100")
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .send()
        .await
    else {
        return false;
    };
    if response.status() != reqwest::StatusCode::OK || response.headers().contains_key(reqwest::header::LINK) {
        return false;
    }
    response.bytes().await.is_ok_and(|body| no_stable_release(&body))
}

#[cfg(feature = "desktop")]
const CATALOG_MAX_BYTES: usize = 512 * 1024;

#[cfg(feature = "desktop")]
fn append_catalog_chunk(body: &mut Vec<u8>, chunk: &[u8]) -> Result<(), String> {
    if chunk.len() > CATALOG_MAX_BYTES.saturating_sub(body.len()) {
        return Err("Plugin catalog exceeds 512 KiB".to_string());
    }
    body.extend_from_slice(chunk);
    Ok(())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn fetch_plugin_catalog(config: Option<crate::network::NetworkConfig>) -> Result<serde_json::Value, String> {
    let proxy = crate::network::resolve_proxy(&config.unwrap_or_default()).map_err(|error| error.to_string())?;
    let mut response = crate::core::download_client_builder(12, 1, proxy.as_deref(), None)
        .map_err(|error| error.to_string())?
        .user_agent(concat!("PanoOne/", env!("CARGO_PKG_VERSION")))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|error| error.to_string())?
        .get("https://raw.githubusercontent.com/the-bluespace/panoone-plugin-index/main/index.json")
        .send()
        .await
        .map_err(|error| error.to_string())?;
    if response.status() != reqwest::StatusCode::OK {
        return Err(format!("Plugin catalog returned HTTP {}", response.status()));
    }
    if response.content_length().is_some_and(|size| size > CATALOG_MAX_BYTES as u64) {
        return Err("Plugin catalog exceeds 512 KiB".to_string());
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| error.to_string())? {
        append_catalog_chunk(&mut body, &chunk)?;
    }
    serde_json::from_slice(&body).map_err(|error| format!("Invalid plugin catalog JSON: {error}"))
}

#[cfg(all(test, feature = "desktop"))]
mod tests {
    use super::*;

    #[test]
    fn catalog_limit_applies_across_chunks_without_content_length() {
        let mut body = Vec::new();
        assert!(append_catalog_chunk(&mut body, &vec![0; CATALOG_MAX_BYTES + 1]).is_err());
        assert!(body.is_empty());
        append_catalog_chunk(&mut body, &vec![0; CATALOG_MAX_BYTES - 1]).unwrap();
        append_catalog_chunk(&mut body, &[1]).unwrap();
        assert!(append_catalog_chunk(&mut body, &[2]).is_err());
        assert_eq!(body.len(), CATALOG_MAX_BYTES);
        assert_eq!(body.last(), Some(&1));
    }

    #[test]
    fn only_complete_release_lists_without_stable_builds_are_conclusive() {
        assert!(no_stable_release(b"[]"));
        assert!(no_stable_release(br#"[{"draft":false,"prerelease":true},{"draft":true,"prerelease":false}]"#));
        assert!(!no_stable_release(br#"[{"draft":false,"prerelease":true},{"draft":false,"prerelease":false}]"#));
        assert!(!no_stable_release(br#"[{"prerelease":true}]"#));
        assert!(!no_stable_release(br#"{"message":"Not Found"}"#));
        assert!(!no_stable_release(b"not JSON"));
        let full_page = vec![serde_json::json!({"draft":false,"prerelease":true}); 100];
        assert!(!no_stable_release(&serde_json::to_vec(&full_page).unwrap()));
    }

    #[test]
    fn app_version_info_uses_cargo_package_version() {
        let info = app_version_info();
        assert_eq!(info.name, "PanoOne");
        assert_eq!(info.version, env!("CARGO_PKG_VERSION"));
    }
}
