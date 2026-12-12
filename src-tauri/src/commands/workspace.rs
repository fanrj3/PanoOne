use crate::observability::io as fs;
use std::path::{Path, PathBuf};

#[cfg(feature = "desktop")]
const DEFAULT_WORKSPACE_NAME: &str = "workspace";
#[cfg(feature = "desktop")]
const WORKSPACE_FOLDERS: [&str; 5] = ["images", "processed", "thumbnails", "metadata", "exports"];
#[cfg(feature = "desktop")]
const DEFAULT_WORKSPACE_FOLDER_NAME: &str = "PanoOn";

/// Documents directory used when the user has not chosen a workspace root yet.
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn default_workspace_root() -> Result<String, String> {
    let base = directories::UserDirs::new()
        .and_then(|directories| directories.document_dir().map(Path::to_path_buf))
        .or_else(|| directories::BaseDirs::new().map(|directories| directories.home_dir().to_path_buf()))
        .ok_or_else(|| "No user directory is available for the default workspace.".to_string())?;
    Ok(base.join(DEFAULT_WORKSPACE_FOLDER_NAME).to_string_lossy().into_owned())
}

/// Folder name for a workspace. Mirrors `workspaceFolderName` in `src/lib/workspace.ts`.
#[cfg(feature = "desktop")]
fn workspace_folder_name(name: &str) -> String {
    let safe_name: String = name
        .trim()
        .chars()
        .map(|character| {
            if "<>:\"/\\|?*".contains(character) {
                '-'
            } else {
                character
            }
        })
        .collect();
    let trimmed = safe_name.trim_end_matches('.');
    if trimmed.is_empty() {
        DEFAULT_WORKSPACE_NAME.to_string()
    } else {
        trimmed.to_string()
    }
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn ensure_workspace(root: String, name: String) -> Result<String, String> {
    let root = root.trim();
    if root.is_empty() {
        return Err("Workspace root is required.".to_string());
    }
    let folder = workspace_folder_name(&name);
    let workspace = PathBuf::from(root).join(&folder);
    for subfolder in WORKSPACE_FOLDERS {
        fs::create_dir_all(workspace.join(subfolder)).map_err(|error| error.to_string())?;
    }
    let descriptor = serde_json::json!({
        "schemaVersion": 1,
        "name": name.trim(),
        "folder": folder,
        "images": "images",
        "processed": "processed",
        "thumbnails": "thumbnails",
        "metadata": "metadata",
        "exports": "exports",
    });
    fs::write(
        workspace.join("workspace.json"),
        serde_json::to_vec_pretty(&descriptor).map_err(|error| error.to_string())?,
    ).map_err(|error| error.to_string())?;
    Ok(workspace.to_string_lossy().into_owned())
}

#[cfg(all(test, feature = "desktop"))]
mod tests {
    use super::*;
    use chrono::Utc;
    use serde_json::Value;
    use std::path::PathBuf;


    fn temp_dir(name: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "panoon-area-output-test-{}-{}",
            name,
            Utc::now().timestamp_nanos_opt().unwrap_or_default()
        ));
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn default_workspace_root_stays_under_the_app_folder() {
        let root = default_workspace_root().expect("the default workspace root must resolve");
        assert!(root.ends_with(DEFAULT_WORKSPACE_FOLDER_NAME), "unexpected default root: {root}");
        assert!(!root.trim().is_empty());
    }

    #[test]
    fn workspace_folder_name_sanitizes_and_falls_back() {        assert_eq!(workspace_folder_name("  Beijing street view  "), "Beijing street view");
        assert_eq!(workspace_folder_name("a/b:c*d?e\"f<g>h|i"), "a-b-c-d-e-f-g-h-i");
        assert_eq!(workspace_folder_name("trailing..."), "trailing");
        assert_eq!(workspace_folder_name(""), DEFAULT_WORKSPACE_NAME);
        assert_eq!(workspace_folder_name("   "), DEFAULT_WORKSPACE_NAME);
        assert_eq!(workspace_folder_name("..."), DEFAULT_WORKSPACE_NAME);
    }

    #[test]
    fn ensure_workspace_creates_the_named_layout_idempotently() {
        let root = temp_dir("ensure-workspace");
        let first = ensure_workspace(
            root.to_string_lossy().into_owned(),
            " Beijing/街景 ".to_string(),
        )
        .unwrap();
        let expected = root.join("Beijing-街景");
        assert_eq!(PathBuf::from(&first), expected);
        for subfolder in WORKSPACE_FOLDERS {
            assert!(expected.join(subfolder).is_dir(), "workspace must create {subfolder}");
        }
        let descriptor: Value =
            serde_json::from_slice(&fs::read(expected.join("workspace.json")).unwrap()).unwrap();
        assert_eq!(descriptor["schemaVersion"], 1);
        assert_eq!(descriptor["name"], "Beijing/街景");
        assert_eq!(descriptor["folder"], "Beijing-街景");
        assert_eq!(descriptor["images"], "images");

        let repeated = ensure_workspace(
            root.to_string_lossy().into_owned(),
            " Beijing/街景 ".to_string(),
        )
        .unwrap();
        assert_eq!(PathBuf::from(repeated), expected);

        let fallback =
            ensure_workspace(root.to_string_lossy().into_owned(), "   ".to_string()).unwrap();
        assert_eq!(PathBuf::from(fallback), root.join(DEFAULT_WORKSPACE_NAME));
        assert!(ensure_workspace("   ".to_string(), "any".to_string()).is_err());

        fs::remove_dir_all(&root).ok();
    }
}
