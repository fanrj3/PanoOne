use std::fs;
use std::path::Path;

pub fn run_maintenance(directory: &Path, action: &str) -> Result<u32, String> {
    if !directory.is_absolute() || directory.parent().is_none() { return Err("安装目录必须是完整的应用目录路径".to_string()); }
    if !["prepare", "finish", "check"].contains(&action) { return Err("维护操作无效".to_string()); }
    let marker = super::process_lifecycle::installation_marker(directory)?;
    if action == "finish" {
        if marker.exists() { fs::remove_file(&marker).map_err(|error| format!("无法结束安装维护：{error}"))?; }
        if directory.exists() && fs::read_dir(directory).map_err(|error| error.to_string())?.next().is_none() {
            fs::remove_dir(directory).map_err(|error| format!("无法清理空的安装目录：{error}"))?;
        }
        return Ok(0);
    }
    if action == "prepare" {
        fs::create_dir_all(marker.parent().ok_or("维护标记目录无效")?).map_err(|error| error.to_string())?;
        fs::write(&marker, format!("{}\n{}\n", std::process::id(), chrono::Utc::now().to_rfc3339()))
            .map_err(|error| format!("无法禁止安装期间的进程启动：{error}"))?;
    }
    let result = if directory.exists() {
        let directory = fs::canonicalize(directory).map_err(|error| error.to_string())?;
        platform::stop_installation_processes(&directory, action == "prepare")
    } else { Ok(0) };
    if result.is_err() && action == "prepare" {
        fs::remove_file(&marker).map_err(|error| format!("维护失败后无法恢复启动许可：{error}"))?;
    }
    result
}

#[cfg(windows)]
mod platform {
    use std::mem::size_of;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::path::{Path, PathBuf};
    use std::time::{Duration, Instant};
    use windows::core::PWSTR;
    use windows::Win32::Foundation::{FILETIME, HANDLE, WAIT_OBJECT_0, ERROR_NO_MORE_FILES, ERROR_INVALID_PARAMETER};
    use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
    use windows::Win32::System::Threading::{GetProcessTimes, OpenProcess, QueryFullProcessImageNameW, TerminateProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE, PROCESS_NAME_WIN32};

    fn owned(handle: HANDLE) -> OwnedHandle { unsafe { OwnedHandle::from_raw_handle(handle.0) } }
    fn handle(value: &OwnedHandle) -> HANDLE { HANDLE(value.as_raw_handle()) }

    fn created_at(process: &OwnedHandle) -> Result<u64, String> {
        let mut created = FILETIME::default();
        let mut exited = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        unsafe { GetProcessTimes(handle(process), &mut created, &mut exited, &mut kernel, &mut user) }.map_err(|error| error.to_string())?;
        Ok((u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime))
    }

    fn installation_processes(directory: &Path) -> Result<Vec<(u32, OwnedHandle, PathBuf)>, String> {
        let snapshot = owned(unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }.map_err(|error| error.to_string())?);
        let mut entry = PROCESSENTRY32W { dwSize: size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
        unsafe { Process32FirstW(handle(&snapshot), &mut entry) }.map_err(|error| error.to_string())?;
        let root = directory.to_string_lossy().to_lowercase();
        let prefix = format!("{}\\", root.trim_end_matches('\\'));
        let mut matches = Vec::new();
        loop {
            let length = entry.szExeFile.iter().position(|value| *value == 0).unwrap_or(entry.szExeFile.len());
            let name = String::from_utf16_lossy(&entry.szExeFile[..length]).to_lowercase();
            if entry.th32ProcessID != std::process::id()
                && ["panoon.exe", "panoon-service-runtime.exe", "panoon-worker.exe", "panoon-mapillary.exe", "node.exe", "python.exe", "python3.exe"].contains(&name.as_str()) {
                match unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE, false, entry.th32ProcessID) } {
                  Ok(raw) => {
                    let process = owned(raw);
                    let mut buffer = vec![0u16; 32_768];
                    let mut length = buffer.len() as u32;
                    unsafe { QueryFullProcessImageNameW(handle(&process), PROCESS_NAME_WIN32, PWSTR(buffer.as_mut_ptr()), &mut length) }
                        .map_err(|error| format!("无法检查进程 {}：{error}", entry.th32ProcessID))?;
                    let path = PathBuf::from(String::from_utf16(&buffer[..length as usize]).map_err(|error| error.to_string())?);
                    let canonical = std::fs::canonicalize(&path).map_err(|error| format!("无法确认进程路径 {}：{error}", path.display()))?;
                    if canonical.to_string_lossy().to_lowercase().starts_with(&prefix)
                        && unsafe { WaitForSingleObject(handle(&process), 0) } != WAIT_OBJECT_0 {
                        let terminated = owned(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, false, entry.th32ProcessID) }
                            .map_err(|error| format!("无法取得安装目录进程 PID={} {} 的终止权限：{error}", entry.th32ProcessID, canonical.display()))?);
                        if created_at(&process)? != created_at(&terminated)? { return Err(format!("PID={} 创建标识发生变化", entry.th32ProcessID)); }
                        matches.push((entry.th32ProcessID, terminated, canonical));
                    }
                  }
                  Err(error) if error.code() == ERROR_INVALID_PARAMETER.to_hresult() => {}
                  Err(error) => return Err(format!("无法读取进程 PID={} {} 的路径：{error}", entry.th32ProcessID, name)),
                }
            }
            match unsafe { Process32NextW(handle(&snapshot), &mut entry) } {
                Ok(()) => {}
                Err(error) if error.code() == ERROR_NO_MORE_FILES.to_hresult() => break,
                Err(error) => return Err(format!("枚举安装目录进程失败：{error}")),
            }
        }
        Ok(matches)
    }

    pub(super) fn stop_installation_processes(directory: &Path, terminate: bool) -> Result<u32, String> {
        let deadline = Instant::now() + Duration::from_secs(30);
        let mut count = 0;
        loop {
            let mut processes = installation_processes(directory)?;
            processes.sort_by_key(|(_, _, path)| path.file_name().is_none_or(|name| name != "panoon.exe"));
            if processes.is_empty() { return Ok(count); }
            if !terminate {
                return Err(format!("安装目录仍被进程占用：{}", processes.iter().map(|(pid, _, path)| format!("PID={pid} {}", path.display())).collect::<Vec<_>>().join("；")));
            }
            for (pid, process, path) in processes {
                unsafe {
                    if WaitForSingleObject(handle(&process), 0) != WAIT_OBJECT_0 {
                        if let Err(error) = TerminateProcess(handle(&process), 1) {
                            if WaitForSingleObject(handle(&process), 10_000) != WAIT_OBJECT_0 {
                                return Err(format!("无法终止 PID={pid} {}：{error}", path.display()));
                            }
                        }
                    }
                    if WaitForSingleObject(handle(&process), 10_000) != WAIT_OBJECT_0 { return Err(format!("等待 PID={pid} {} 退出超时", path.display())); }
                }
                count += 1;
            }
            if Instant::now() >= deadline { return Err("安装目录进程清理超过 30 秒".to_string()); }
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use std::path::Path;
    pub(super) fn stop_installation_processes(_directory: &Path, _terminate: bool) -> Result<u32, String> {
        Err("安装维护程序需要 Windows".to_string())
    }
}
