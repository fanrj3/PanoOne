//! User-selected attachments live beside private conversation history, never diagnostics.
use std::{fs, io::{Read, Write}, path::{Path, PathBuf}};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tauri::Manager;

const MAX_BYTES: usize = 20 * 1024 * 1024;

pub(crate) fn history_directory(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    if let Some(directory) = std::env::var_os("PANOON_AGENT_HISTORY_DIR") {
        let path = PathBuf::from(directory);
        if !path.is_absolute() { return Err("agent_history_directory_must_be_absolute".into()); }
        Ok(path)
    } else { app.path().app_data_dir().map(|path| path.join("agent-conversations")).map_err(|_| "agent_history_unavailable".into()) }
}

fn display_name(raw: &str) -> String {
    let name = raw.rsplit(['/', '\\']).next().unwrap_or("attachment");
    let cleaned: String = name.chars().filter(|ch| !ch.is_control()).take(180).collect();
    if cleaned.trim().is_empty() { "attachment".into() } else { cleaned }
}

fn image_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") { Some("image/png") }
    else if bytes.starts_with(&[0xff, 0xd8, 0xff]) { Some("image/jpeg") }
    else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") { Some("image/gif") }
    else if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" { Some("image/webp") }
    else { None }
}

fn thumbnail(bytes: &[u8], mime: &str) -> Option<String> {
    if !matches!(mime, "image/png" | "image/jpeg") { return None; }
    let mut reader = image::ImageReader::new(std::io::Cursor::new(bytes)).with_guessed_format().ok()?;
    let mut limits = image::Limits::default(); limits.max_image_width = Some(16384); limits.max_image_height = Some(16384); limits.max_alloc = Some(128 * 1024 * 1024); reader.limits(limits);
    let image = reader.decode().ok()?.thumbnail(192, 192);
    let mut output = std::io::Cursor::new(Vec::new()); image.write_to(&mut output, image::ImageFormat::Png).ok()?;
    let encoded = STANDARD.encode(output.into_inner());
    (encoded.len() <= 48 * 1024).then(|| format!("data:image/png;base64,{encoded}"))
}

fn read_bounded(path: &Path, limit: usize) -> Result<Vec<u8>, String> {
    let file = fs::File::open(path).map_err(|_| "agent_attachment_store_unavailable")?;
    let metadata = file.metadata().map_err(|_| "agent_attachment_store_unavailable")?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > limit as u64 { return Err("agent_attachment_integrity_failed".into()); }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take((limit + 1) as u64).read_to_end(&mut bytes).map_err(|_| "agent_attachment_store_unavailable")?;
    if bytes.len() as u64 != metadata.len() || bytes.len() > limit { return Err("agent_attachment_integrity_failed".into()); }
    Ok(bytes)
}

fn inside(root: &Path, target: &Path) -> Result<(), String> {
    let root = fs::canonicalize(root).map_err(|_| "agent_attachment_store_unavailable")?;
    let target = fs::canonicalize(target).map_err(|_| "agent_attachment_store_unavailable")?;
    if target == root || !target.starts_with(root) { return Err("agent_attachment_invalid_path".into()); }
    Ok(())
}

fn private_file(path: &Path) -> std::io::Result<fs::File> {
    let mut options = fs::OpenOptions::new(); options.write(true).create_new(true);
    #[cfg(unix)] { use std::os::unix::fs::OpenOptionsExt; options.mode(0o600); }
    options.open(path)
}

fn import(history: &Path, request: Value) -> Result<Value, String> {
    let path = request.get("path").and_then(Value::as_str);
    let encoded = request.get("dataBase64").and_then(Value::as_str);
    if path.is_some() == encoded.is_some() { return Err("agent_attachment_invalid_source".into()); }
    let (bytes, original_name) = if let Some(path) = path {
        let input = PathBuf::from(path);
        if !input.is_absolute() { return Err("agent_attachment_invalid_path".into()); }
        let metadata = fs::metadata(&input).map_err(|_| "agent_attachment_unreadable")?;
        if !metadata.is_file() { return Err("agent_attachment_invalid_path".into()); }
        if metadata.len() == 0 || metadata.len() > MAX_BYTES as u64 { return Err("agent_attachment_size_limit".into()); }
        let mut bytes = Vec::with_capacity(metadata.len() as usize);
        fs::File::open(&input).map_err(|_| "agent_attachment_unreadable")?.take((MAX_BYTES + 1) as u64).read_to_end(&mut bytes).map_err(|_| "agent_attachment_unreadable")?;
        let name = input.file_name().and_then(|v| v.to_str()).unwrap_or("attachment").to_owned();
        (bytes, name)
    } else {
        let encoded = encoded.unwrap();
        if encoded.len() > (MAX_BYTES + 2) / 3 * 4 + 4 { return Err("agent_attachment_size_limit".into()); }
        let bytes = STANDARD.decode(encoded).map_err(|_| "agent_attachment_invalid_data")?;
        (bytes, request.get("name").and_then(Value::as_str).unwrap_or("attachment").to_owned())
    };
    if bytes.is_empty() || bytes.len() > MAX_BYTES { return Err("agent_attachment_size_limit".into()); }
    let name = display_name(request.get("name").and_then(Value::as_str).unwrap_or(&original_name));
    let mime = image_type(&bytes).unwrap_or("application/octet-stream");
    let hash = format!("{:x}", Sha256::digest(&bytes));
    let attachments = history.join("attachments");
    let directory = attachments.join(&hash);
    fs::create_dir_all(&directory).map_err(|_| "agent_attachment_store_unavailable")?;
    inside(history, &attachments)?; inside(&attachments, &directory)?;
    let blob = directory.join("blob");
    if blob.exists() {
        inside(&directory, &blob)?;
        let existing = read_bounded(&blob, MAX_BYTES)?;
        if existing.len() != bytes.len() || format!("{:x}", Sha256::digest(&existing)) != hash { return Err("agent_attachment_integrity_failed".into()); }
    } else {
        let temporary = directory.join(format!("{}.tmp", uuid::Uuid::new_v4()));
        let result = (|| { let mut file = private_file(&temporary)?; file.write_all(&bytes)?; file.sync_all()?; fs::rename(&temporary, &blob) })();
        if result.is_err() { let _ = fs::remove_file(temporary); if !blob.is_file() { return Err("agent_attachment_store_unavailable".into()); } }
    }
    inside(&directory, &blob)?;
    let persisted = read_bounded(&blob, MAX_BYTES)?;
    if persisted != bytes { return Err("agent_attachment_integrity_failed".into()); }
    let preview = thumbnail(&bytes, mime);
    let metadata_path = directory.join("attachment.json");
    // Metadata comes from bytes and selected display name, never a model path.
    // A duplicate keeps its original label; the content id is stable.
    if !metadata_path.exists() {
        let record = json!({"id":hash,"name":name,"mimeType":mime,"size":bytes.len(),"kind":if mime.starts_with("image/") {"image"} else {"file"},"previewDataUrl":preview});
        let temporary = directory.join(format!("{}.json.tmp", uuid::Uuid::new_v4()));
        let record_bytes = serde_json::to_vec(&record).map_err(|_| "agent_attachment_store_unavailable")?;
        private_file(&temporary).and_then(|mut file| file.write_all(&record_bytes)).map_err(|_| "agent_attachment_store_unavailable")?;
        if fs::rename(&temporary, &metadata_path).is_err() { let _ = fs::remove_file(temporary); if !metadata_path.is_file() { return Err("agent_attachment_store_unavailable".into()); } }
    }
    inside(&directory, &metadata_path)?;
    let record: Value = serde_json::from_slice(&read_bounded(&metadata_path, 96 * 1024)?).map_err(|_| "agent_attachment_integrity_failed")?;
    if record["id"] != hash || record["size"].as_u64() != Some(bytes.len() as u64) { return Err("agent_attachment_integrity_failed".into()); }
    // Return a fresh projection. Existing metadata cannot inject arbitrary paths,
    // MIME types or remote preview URLs into the webview.
    Ok(json!({"id":hash,"name":display_name(record["name"].as_str().unwrap_or(&name)),"mimeType":mime,"size":bytes.len(),"kind":if mime.starts_with("image/") {"image"} else {"file"},"previewDataUrl":preview,"path":blob.to_string_lossy()}))
}

#[tauri::command]
pub(crate) async fn agent_import_attachment(app: tauri::AppHandle, request: Value) -> Result<Value, String> {
    let history = history_directory(&app)?;
    tauri::async_runtime::spawn_blocking(move || import(&history, request)).await.map_err(|_| "agent_attachment_import_failed")?
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn imports_deduplicated_private_bytes_and_rejects_invalid_sources() {
        let root = std::env::temp_dir().join(format!("panoone-attachment-test-{}", uuid::Uuid::new_v4()));
        let bytes = b"selected research ids";
        let first = import(&root, json!({"name":"../研究.txt","dataBase64":STANDARD.encode(bytes)})).unwrap();
        let second = import(&root, json!({"name":"second.txt","dataBase64":STANDARD.encode(bytes)})).unwrap();
        assert_eq!(first["id"], second["id"]); assert_eq!(first["name"], "研究.txt");
        assert_eq!(fs::read(first["path"].as_str().unwrap()).unwrap(), bytes);
        assert!(import(&root,json!({"path":"relative.txt"})).is_err());
        assert!(import(&root,json!({"dataBase64":"invalid?"})).is_err());
        assert!(import(&root,json!({"dataBase64":""})).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn selected_images_have_bounded_previews_and_store_corruption_is_rejected() {
        let root = std::env::temp_dir().join(format!("panoone-attachment-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let source = root.join("用户截图.png");
        let mut bytes = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgba8(4, 4).write_to(&mut bytes, image::ImageFormat::Png).unwrap();
        fs::write(&source, bytes.get_ref()).unwrap();
        let record = import(&root, json!({"path":source})).unwrap();
        assert_eq!(record["kind"], "image"); assert_eq!(record["mimeType"], "image/png");
        assert!(record["previewDataUrl"].as_str().unwrap().starts_with("data:image/png;base64,"));
        let persisted = PathBuf::from(record["path"].as_str().unwrap());
        fs::write(&persisted, b"changed copied bytes").unwrap();
        assert_eq!(import(&root, json!({"path":source})).unwrap_err(), "agent_attachment_integrity_failed");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn rejects_oversized_files_and_projects_trusted_metadata_only() {
        let root = std::env::temp_dir().join(format!("panoone-attachment-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let source = root.join("too-large.txt");
        fs::File::create(&source).unwrap().set_len((MAX_BYTES + 1) as u64).unwrap();
        assert_eq!(import(&root, json!({"path":source})).unwrap_err(), "agent_attachment_size_limit");
        let input = json!({"name":"研究.txt","dataBase64":STANDARD.encode(b"ordinary data")});
        let record = import(&root, input.clone()).unwrap();
        let metadata = PathBuf::from(record["path"].as_str().unwrap()).parent().unwrap().join("attachment.json");
        let mut tampered = record.clone(); tampered["mimeType"] = json!("image/png"); tampered["kind"] = json!("image"); tampered["previewDataUrl"] = json!("https://invalid.example/image"); tampered["path"] = json!("injected");
        fs::write(&metadata, serde_json::to_vec(&tampered).unwrap()).unwrap();
        let projected = import(&root, input).unwrap();
        assert_eq!(projected["kind"], "file"); assert_eq!(projected["mimeType"], "application/octet-stream"); assert!(projected["previewDataUrl"].is_null()); assert_ne!(projected["path"], "injected");
        fs::remove_dir_all(root).unwrap();
    }
}
