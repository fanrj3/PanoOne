use std::{fs, io::{self, Read, Write}, path::{Path, PathBuf}};

use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::Manager;

use crate::observability::writer::DirectoryLock;

const MAX_SETTINGS_BYTES: usize = 2 * 1024 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UserSettingsFile {
    path: String,
    revision: Option<String>,
    document: Option<Value>,
    invalid: bool,
}

fn user_settings_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if cfg!(debug_assertions) {
        if let Some(path) = std::env::var_os("PANOON_USER_SETTINGS_FILE") {
            return Ok(PathBuf::from(path));
        }
    }
    app.path().app_config_dir().map(|dir| dir.join("settings.json")).map_err(|error| error.to_string())
}

fn read_bytes(path: &Path) -> io::Result<Option<Vec<u8>>> {
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let mut bytes = Vec::new();
    file.take((MAX_SETTINGS_BYTES + 1) as u64).read_to_end(&mut bytes)?;
    Ok(Some(bytes))
}

fn revision(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn valid_document(document: &Value) -> bool {
    document["version"].as_u64() == Some(1)
        && ["application", "appearance", "plugins"].iter().all(|key| {
            document.get(key).map_or(true, Value::is_object)
        })
        && document.get("downloadProfiles").map_or(true, Value::is_array)
}

#[tauri::command]
pub(crate) async fn read_user_settings(app: tauri::AppHandle) -> Result<UserSettingsFile, String> {
    let path = user_settings_path(&app)?;
    let bytes = read_bytes(&path).map_err(|error| error.to_string())?;
    let document = bytes.as_deref().filter(|bytes| bytes.len() <= MAX_SETTINGS_BYTES).and_then(|bytes| {
        let json = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes);
        serde_json::from_slice(json).ok().filter(valid_document)
    });
    Ok(UserSettingsFile {
        path: path.to_string_lossy().into_owned(),
        revision: bytes.as_deref().map(revision),
        invalid: bytes.is_some() && document.is_none(),
        document,
    })
}

fn write_settings(path: &Path, document: Value, expected_revision: Option<String>) -> Result<Option<String>, String> {
    if !valid_document(&document) { return Err("invalid_settings".into()); }
    let mut bytes = serde_json::to_vec_pretty(&document).map_err(|error| error.to_string())?;
    bytes.push(b'\n');
    if bytes.len() > MAX_SETTINGS_BYTES { return Err("settings_too_large".into()); }
    let parent = path.parent().ok_or("settings_directory_missing")?;
    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    let target = parent.canonicalize().map_err(|error| error.to_string())?
        .join(path.file_name().ok_or("settings_filename_missing")?);
    let _lock = DirectoryLock::acquire(target.clone()).map_err(|error| error.to_string())?;
    let current = read_bytes(&target).map_err(|error| error.to_string())?;
    if current.as_deref().map(revision) != expected_revision { return Ok(None); }
    let mut last_error = None;
    for attempt in 0..5 {
        match atomicwrites::AtomicFile::new(&target, atomicwrites::AllowOverwrite).write(|file| {
            file.write_all(&bytes)?;
            file.sync_all()
        }) {
            Ok(()) => return Ok(Some(revision(&bytes))),
            Err(error) => {
                let transient = cfg!(windows) && matches!(&error, atomicwrites::Error::Internal(cause)
                    if matches!(cause.raw_os_error(), Some(5 | 32 | 33)));
                last_error = Some(error);
                if !transient || attempt == 4 { break; }
                std::thread::sleep(std::time::Duration::from_millis(20));
                if read_bytes(&target).map_err(|error| error.to_string())?.as_deref().map(revision) != expected_revision {
                    return Ok(None);
                }
            }
        }
    }
    Err(last_error.expect("write was attempted").to_string())
}

#[tauri::command]
pub(crate) async fn write_user_settings(
    app: tauri::AppHandle,
    document: Value,
    expected_revision: Option<String>,
) -> Result<Option<String>, String> {
    let path = user_settings_path(&app)?;
    tokio::task::spawn_blocking(move || write_settings(&path, document, expected_revision))
        .await.map_err(|error| error.to_string())?
}

#[tauri::command]
pub(crate) async fn open_user_settings(app: tauri::AppHandle) -> Result<(), String> {
    let path = user_settings_path(&app)?;
    if !path.is_file() { return Err("settings_file_missing".into()); }
    #[cfg(windows)]
    let mut command = std::process::Command::new("notepad.exe");
    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = std::process::Command::new("open");
        command.arg("-t");
        command
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = std::process::Command::new("xdg-open");
    command.arg(&path).spawn().map(|_| ()).map_err(|error| error.to_string())
}
