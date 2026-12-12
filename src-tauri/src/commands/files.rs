use crate::observability::io as fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use serde::Serialize;
use serde_json::Value;

use crate::core;
use crate::core::{verify_output_manifest, VerificationReport};
use crate::runtime::sidecars::configure_background_process;

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn open_path(path: String) -> Result<(), String> {
    let raw_path = path.trim();
    if raw_path.is_empty() {
        return Err("Path is empty.".to_string());
    }
    let path = PathBuf::from(raw_path);
    let target = if path.is_file() {
        path.parent()
            .map(PathBuf::from)
            .ok_or_else(|| "File has no parent directory.".to_string())?
    } else {
        path
    };
    if !target.exists() {
        return Err(format!("Path does not exist: {}", target.display()));
    }

    #[cfg(target_os = "windows")]
    let mut command = {
        let mut command = Command::new("explorer");
        command.arg(&target);
        command
    };

    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = Command::new("open");
        command.arg(&target);
        command
    };

    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = {
        let mut command = Command::new("xdg-open");
        command.arg(&target);
        command
    };

    command.spawn().map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn open_external_url(url: String) -> Result<(), String> {
    external_url_command(&url)?.spawn().map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(feature = "desktop")]
fn external_url_command(raw: &str) -> Result<Command, String> {
    if raw.chars().any(char::is_control) {
        return Err("Only http(s) links can be opened.".to_string());
    }
    let url = reqwest::Url::parse(raw.trim()).map_err(|_| "Invalid external link.".to_string())?;
    if !matches!(url.scheme(), "https" | "http") || url.host_str().is_none() {
        return Err("Only http(s) links can be opened.".to_string());
    }

    #[cfg(target_os = "windows")]
    let mut command = {
        let system = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
        let mut command = Command::new(PathBuf::from(system).join("System32/rundll32.exe"));
        // Model-authored links are arguments, never command-shell syntax.
        command.args(["url.dll,FileProtocolHandler", url.as_str()]);
        command
    };

    #[cfg(target_os = "macos")]
    let mut command = {
        let mut command = Command::new("open");
        command.arg(url.as_str());
        command
    };

    #[cfg(all(unix, not(target_os = "macos")))]
    let mut command = {
        let mut command = Command::new("xdg-open");
        command.arg(url.as_str());
        command
    };

    configure_background_process(&mut command);
    Ok(command)
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn read_text_file(path: String) -> Result<String, String> {
    let raw_path = path.trim();
    if raw_path.is_empty() {
        return Err("Path is empty.".to_string());
    }
    fs::read_to_string(raw_path).map_err(|error| error.to_string())
}

#[allow(dead_code)]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectDirectoryEntry {
    pub(crate) name: String,
    pub(crate) path: String,
    pub(crate) kind: String,
    pub(crate) size: u64,
    pub(crate) modified_ms: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProjectDirectoryPage {
    pub(crate) entries: Vec<ProjectDirectoryEntry>,
    pub(crate) total: usize,
    pub(crate) page: usize,
    pub(crate) page_size: usize,
}

pub(crate) fn read_project_directory_page(path: &str, page: usize, page_size: usize) -> Result<ProjectDirectoryPage, String> {
    if !(1..=200).contains(&page_size) {
        return Err("目录每页数量必须为 1 至 200".to_string());
    }
    let directory = PathBuf::from(path.trim());
    if path.trim().is_empty() || !directory.is_dir() {
        return Err(format!("目录不存在：{}", directory.display()));
    }
    let mut names = Vec::new();
    for entry in fs::read_dir(&directory).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') { continue; }
        let is_directory = entry.file_type().map_err(|error| error.to_string())?.is_dir();
        names.push((!is_directory, name.to_lowercase(), name, entry));
    }
    names.sort_unstable_by(|left, right| (&left.0, &left.1, &left.2).cmp(&(&right.0, &right.1, &right.2)));
    let total = names.len();
    let page = page.min(total.saturating_sub(1) / page_size);
    let mut entries = Vec::with_capacity(page_size.min(total));
    for (is_file, _, name, entry) in names.into_iter().skip(page * page_size).take(page_size) {
        let metadata = entry.metadata().map_err(|error| format!("无法读取文件属性 {}：{error}", entry.path().display()))?;
        let modified = metadata.modified().map_err(|error| error.to_string())?
            .duration_since(std::time::UNIX_EPOCH).map_err(|error| error.to_string())?;
        entries.push(ProjectDirectoryEntry {
            name, path: entry.path().to_string_lossy().into_owned(),
            kind: if is_file { "file" } else { "directory" }.to_string(),
            size: metadata.len(), modified_ms: Some(modified.as_millis() as u64),
        });
    }
    Ok(ProjectDirectoryPage { entries, total, page, page_size })
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) async fn list_project_directory_page(path: String, page: Option<usize>, page_size: Option<usize>) -> Result<ProjectDirectoryPage, String> {
    tauri::async_runtime::spawn_blocking(move || read_project_directory_page(&path, page.unwrap_or(0), page_size.unwrap_or(200)))
        .await.map_err(|error| format!("目录读取线程异常结束：{error}"))?
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn list_project_directory(path: String) -> Result<Vec<ProjectDirectoryEntry>, String> {
    let raw_path = path.trim();
    if raw_path.is_empty() {
        return Err("Path is empty.".to_string());
    }
    let directory = PathBuf::from(raw_path);
    if !directory.is_dir() {
        return Err(format!("Directory does not exist: {}", directory.display()));
    }
    let mut entries = Vec::new();
    for entry in fs::read_dir(&directory).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let file_type = entry.file_type().map_err(|error| error.to_string())?;
        let metadata = entry.metadata().ok();
        entries.push(ProjectDirectoryEntry {
            name: entry.file_name().to_string_lossy().to_string(),
            path: entry.path().to_string_lossy().to_string(),
            kind: if file_type.is_dir() { "directory".to_string() } else { "file".to_string() },
            size: metadata.as_ref().map(|value| value.len()).unwrap_or(0),
            modified_ms: metadata
                .as_ref()
                .and_then(|value| value.modified().ok())
                .and_then(|value| value.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|value| value.as_millis() as u64),
        });
    }
    Ok(entries)
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn get_image_projection(path: String) -> Result<String, String> {
    if let Some(projection) = core::mapillary::image_projection(Path::new(&path)).map_err(|error| format!("{error:#}"))? {
        return Ok(projection);
    }
    let sidecar = PathBuf::from(format!("{path}.metadata.json"));
    if !sidecar.is_file() { return Ok("panorama".to_string()); }
    let raw: Value = serde_json::from_slice(&fs::read(sidecar).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    match raw.get("is_pano").and_then(Value::as_bool) {
        Some(true) => Ok("panorama".to_string()),
        Some(false) => Ok("perspective".to_string()),
        None => Err("影像元信息缺少 is_pano".to_string()),
    }
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn write_text_file(path: String, contents: String) -> Result<(), String> {
    let raw_path = path.trim();
    if raw_path.is_empty() {
        return Err("Path is empty.".to_string());
    }
    let output_path = PathBuf::from(raw_path);
    let parent = output_path
        .parent()
        .ok_or_else(|| "Output path has no parent directory.".to_string())?;
    if !parent.is_dir() {
        return Err(format!(
            "Output directory does not exist: {}",
            parent.display()
        ));
    }
    fs::write(&output_path, contents).map_err(|error| error.to_string())
}

#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn verify_output(manifest_path: String) -> Result<VerificationReport, String> {
    let raw_path = manifest_path.trim();
    if raw_path.is_empty() {
        return Err("Manifest path is empty.".to_string());
    }
    verify_output_manifest(&PathBuf::from(raw_path), true).map_err(|error| error.to_string())
}

#[allow(dead_code)]
#[cfg(feature = "desktop")]
#[tauri::command]
pub(crate) fn read_preview_image(path: String) -> Result<String, String> {
    let path = PathBuf::from(path);
    let extension = path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mime = match extension.as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        _ => return Err("Preview only supports JPG and PNG files.".to_string()),
    };
    let bytes = fs::read(&path).map_err(|error| error.to_string())?;
    if bytes.len() > 25 * 1024 * 1024 {
        return Err("Preview image is too large (maximum 25 MiB).".to_string());
    }
    Ok(format!("data:{};base64,{}", mime, encode_base64(&bytes)))
}

#[allow(dead_code)]
pub(crate) fn encode_base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0];
        let b1 = *chunk.get(1).unwrap_or(&0);
        let b2 = *chunk.get(2).unwrap_or(&0);
        output.push(TABLE[(b0 >> 2) as usize] as char);
        output.push(TABLE[(((b0 & 0b0000_0011) << 4) | (b1 >> 4)) as usize] as char);
        if chunk.len() > 1 {
            output.push(TABLE[(((b1 & 0b0000_1111) << 2) | (b2 >> 6)) as usize] as char);
        } else {
            output.push('=');
        }
        if chunk.len() > 2 {
            output.push(TABLE[(b2 & 0b0011_1111) as usize] as char);
        } else {
            output.push('=');
        }
    }
    output
}

#[cfg(test)]
mod directory_page_tests {
    use super::read_project_directory_page;
    use std::collections::BTreeSet;

    #[test]
    #[ignore = "需要通过 PANOON_DIRECTORY_PAGE_TEST_DIR 指定真实目录"]
    fn real_directory_pages_are_complete_and_bounded() {
        let directory = std::env::var("PANOON_DIRECTORY_PAGE_TEST_DIR").expect("请指定真实目录");
        let expected: BTreeSet<String> = std::fs::read_dir(&directory).unwrap().map(|entry| {
            entry.unwrap().file_name().to_string_lossy().into_owned()
        }).filter(|name| !name.starts_with('.')).collect();
        assert!(expected.len() > 7, "真实目录需要至少八个可见项目");
        let first = read_project_directory_page(&directory, 0, 7).unwrap();
        assert_eq!(first.total, expected.len());
        let mut observed = BTreeSet::new();
        for page in 0..first.total.div_ceil(7) {
            let response = read_project_directory_page(&directory, page, 7).unwrap();
            assert_eq!(response.page, page);
            assert!(response.entries.len() <= 7);
            for entry in response.entries {
                assert!(observed.insert(entry.name), "分页返回了重复文件");
                let metadata = std::fs::symlink_metadata(&entry.path).unwrap();
                if metadata.is_file() { assert_eq!(entry.size, metadata.len()); }
                if metadata.is_dir() { assert_eq!(entry.kind, "directory"); }
                assert!(entry.modified_ms.is_some());
            }
        }
        assert_eq!(observed, expected);
        assert!(read_project_directory_page(&directory, 0, 0).is_err());
        assert!(read_project_directory_page(&directory, 0, 201).is_err());
        let end = read_project_directory_page(&directory, usize::MAX, 7).unwrap();
        assert_eq!(end.page, first.total.div_ceil(7) - 1);
    }
}

#[cfg(all(test, feature = "desktop"))]
mod preview_image_tests {
    use super::{external_url_command, read_preview_image};

    #[test]
    fn external_links_only_accept_explicit_http_origins() {
        for value in ["javascript:alert(1)", "file:///C:/Windows", "data:text/html,hello", "//example.com", "example.com", "https://example.com/\nopen", "https://example.com/\0"] {
            assert!(external_url_command(value).is_err(), "accepted {value:?}");
        }
        assert!(external_url_command("http://127.0.0.1:8787/").is_ok());
    }

    #[test]
    fn external_links_remain_one_argument_without_a_command_shell() {
        let link = "https://example.com/report?q=one&next=%22%26calc.exe&lang=zh#details";
        let command = external_url_command(link).unwrap();
        let args: Vec<_> = command.get_args().map(|arg| arg.to_string_lossy().into_owned()).collect();
        assert_eq!(args.last().map(String::as_str), Some(link));
        #[cfg(target_os = "windows")]
        {
            assert_eq!(args, ["url.dll,FileProtocolHandler", link]);
            assert!(std::path::PathBuf::from(command.get_program()).ends_with("System32/rundll32.exe"));
        }
    }

    struct ImageFixture(std::path::PathBuf);

    impl ImageFixture {
        fn new() -> Self {
            Self(std::env::temp_dir().join(format!("panoone-影像预览-{}.PNG", uuid::Uuid::new_v4())))
        }

        fn path(&self) -> String {
            self.0.to_string_lossy().into_owned()
        }
    }

    impl Drop for ImageFixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }

    #[test]
    fn native_preview_reads_unicode_paths_as_data_urls() {
        let image = ImageFixture::new();
        std::fs::write(&image.0, [0x89, b'P', b'N', b'G']).unwrap();
        assert_eq!(read_preview_image(image.path()).unwrap(), "data:image/png;base64,iVBORw==");
    }

    #[test]
    fn native_preview_reports_its_size_limit() {
        let image = ImageFixture::new();
        let file = std::fs::File::create(&image.0).unwrap();
        file.set_len(25 * 1024 * 1024 + 1).unwrap();
        drop(file);
        assert_eq!(read_preview_image(image.path()).unwrap_err(), "Preview image is too large (maximum 25 MiB).");
    }
}
