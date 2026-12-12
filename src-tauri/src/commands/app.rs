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

#[cfg(all(test, feature = "desktop"))]
mod tests {
    use super::*;

    #[test]
    fn app_version_info_uses_cargo_package_version() {
        let info = app_version_info();
        assert_eq!(info.name, "PanoOne");
        assert_eq!(info.version, env!("CARGO_PKG_VERSION"));
    }
}
