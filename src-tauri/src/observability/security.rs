use std::path::Path;
#[cfg(windows)]
use anyhow::Context;
use anyhow::Result;

#[cfg(windows)]
#[derive(Debug, PartialEq)]
enum DirectorySecurity { Reused, Hardened }

#[cfg(windows)]
fn secure_windows_directory(path: &Path) -> Result<DirectorySecurity> {
    use std::os::windows::process::CommandExt;
    let script = r#"
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false)
$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$principals=@('S-1-5-18',$sid | Select-Object -Unique)
$sections=[System.Security.AccessControl.AccessControlSections]::Access
function Test-PrivateDirectoryAcl($acl) {
    if (-not $acl.AreAccessRulesProtected) { return $false }
    $rules=@($acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]))
    if ($rules.Count -ne $principals.Count) { return $false }
    foreach ($principal in $principals) {
        $matching=@($rules | Where-Object { $_.IdentityReference.Value -eq $principal })
        if ($matching.Count -ne 1) { return $false }
        $rule=$matching[0]
        if ($rule.IsInherited -or $rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow -or
            $rule.FileSystemRights -ne [System.Security.AccessControl.FileSystemRights]::FullControl -or
            $rule.InheritanceFlags -ne ([System.Security.AccessControl.InheritanceFlags]::ObjectInherit -bor [System.Security.AccessControl.InheritanceFlags]::ContainerInherit) -or
            $rule.PropagationFlags -ne [System.Security.AccessControl.PropagationFlags]::None) { return $false }
    }
    return $true
}
$existing=[System.IO.Directory]::GetAccessControl($env:PANOON_ACL_DIRECTORY,$sections)
if (Test-PrivateDirectoryAcl $existing) { Write-Output 'reused'; exit 0 }
$acl=New-Object System.Security.AccessControl.DirectorySecurity
$sddl='D:P'+(($principals | ForEach-Object { '(A;OICI;FA;;;'+$_+')' }) -join '')
$acl.SetSecurityDescriptorSddlForm($sddl,$sections)
[System.IO.Directory]::SetAccessControl($env:PANOON_ACL_DIRECTORY,$acl)
$secured=[System.IO.Directory]::GetAccessControl($env:PANOON_ACL_DIRECTORY,$sections)
if (-not (Test-PrivateDirectoryAcl $secured)) { throw 'Diagnostic directory ACL verification failed' }
Write-Output 'hardened'
"#;
    let powershell = std::path::PathBuf::from(std::env::var_os("SystemRoot").context("Windows 缺少 SystemRoot")?)
        .join("System32/WindowsPowerShell/v1.0/powershell.exe");
    let output = std::process::Command::new(powershell).creation_flags(0x08000000)
        .args(["-NoProfile", "-NonInteractive", "-Command", script]).env("PANOON_ACL_DIRECTORY", path)
        .output().with_context(|| format!("无法验证 Windows 诊断目录权限：{}", path.display()))?;
    anyhow::ensure!(output.status.success(), "设置 Windows 诊断目录权限失败（{}）：{}", path.display(), String::from_utf8_lossy(&output.stderr));
    match String::from_utf8_lossy(&output.stdout).trim() {
        "reused" => Ok(DirectorySecurity::Reused),
        "hardened" => Ok(DirectorySecurity::Hardened),
        value => anyhow::bail!("Windows 诊断目录权限检查结果无效（{}）：{value}", path.display()),
    }
}

#[cfg(windows)]
fn verify_windows_directory(path: &Path) -> Result<()> {
    use std::os::windows::process::CommandExt;
    let script = r#"
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=New-Object System.Text.UTF8Encoding($false)
$sid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$principals=@('S-1-5-18',$sid | Select-Object -Unique)
$sections=[System.Security.AccessControl.AccessControlSections]::Access
function Test-PrivateDirectoryAcl($acl) {
    if (-not $acl.AreAccessRulesProtected) { return $false }
    $rules=@($acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]))
    if ($rules.Count -ne $principals.Count) { return $false }
    foreach ($principal in $principals) {
        $matching=@($rules | Where-Object { $_.IdentityReference.Value -eq $principal })
        if ($matching.Count -ne 1) { return $false }
        $rule=$matching[0]
        if ($rule.IsInherited -or $rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow -or
            $rule.FileSystemRights -ne [System.Security.AccessControl.FileSystemRights]::FullControl -or
            $rule.InheritanceFlags -ne ([System.Security.AccessControl.InheritanceFlags]::ObjectInherit -bor [System.Security.AccessControl.InheritanceFlags]::ContainerInherit) -or
            $rule.PropagationFlags -ne [System.Security.AccessControl.PropagationFlags]::None) { return $false }
    }
    return $true
}
$acl=[System.IO.Directory]::GetAccessControl($env:PANOON_ACL_DIRECTORY,$sections)
if (-not (Test-PrivateDirectoryAcl $acl)) { throw 'Diagnostic directory ACL is not private' }
Write-Output 'private'
"#;
    let powershell = std::path::PathBuf::from(std::env::var_os("SystemRoot").context("Windows 缺少 SystemRoot")?)
        .join("System32/WindowsPowerShell/v1.0/powershell.exe");
    let output = std::process::Command::new(powershell).creation_flags(0x08000000)
        .args(["-NoProfile", "-NonInteractive", "-Command", script]).env("PANOON_ACL_DIRECTORY", path)
        .output().with_context(|| format!("无法验证 Windows 诊断目录权限：{}", path.display()))?;
    anyhow::ensure!(output.status.success(), "诊断目录权限无效（{}）：{}", path.display(), String::from_utf8_lossy(&output.stderr));
    anyhow::ensure!(String::from_utf8_lossy(&output.stdout).trim() == "private",
        "Windows 诊断目录权限检查结果无效（{}）", path.display());
    Ok(())
}

pub fn verify_directory(path: &Path) -> Result<()> {
    anyhow::ensure!(path.is_dir(), "诊断目录不存在");
    #[cfg(windows)]
    verify_windows_directory(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let metadata = std::fs::metadata(path)?;
        anyhow::ensure!(metadata.permissions().mode() & 0o077 == 0, "诊断目录权限必须为 0700 或更严格");
    }
    Ok(())
}

pub fn secure_directory(path: &Path) -> Result<()> {
    #[cfg(unix)] {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(windows)] {
        secure_windows_directory(path)?;
    }
    Ok(())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn private_windows_diagnostic_directory_is_reused_without_rewriting_its_acl() {
        let directory = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../.integration/windows-log-security")
            .join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(&directory).unwrap();
        assert_eq!(secure_windows_directory(&directory).unwrap(), DirectorySecurity::Hardened);
        let marker = directory.join("existing-log.txt");
        std::fs::write(&marker, "retain existing diagnostic data").unwrap();
        assert_eq!(secure_windows_directory(&directory).unwrap(), DirectorySecurity::Reused);
        assert_eq!(std::fs::read_to_string(marker).unwrap(), "retain existing diagnostic data");
    }
}

pub fn process_running(pid: u32) -> Result<bool> {
    #[cfg(windows)] {
        use windows::Win32::{Foundation::{CloseHandle, ERROR_INVALID_PARAMETER}, System::Threading::{OpenProcess, GetExitCodeProcess, PROCESS_QUERY_LIMITED_INFORMATION}};
        let handle = match unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) } {
            Ok(handle) => handle,
            Err(error) if error.code() == ERROR_INVALID_PARAMETER.to_hresult() => return Ok(false),
            Err(_) => return Ok(true),
        };
        let mut code = 0;
        let result = unsafe { GetExitCodeProcess(handle, &mut code) };
        unsafe { CloseHandle(handle)?; }
        result?;
        Ok(code == 259)
    }
    #[cfg(unix)] {
        let result = unsafe { libc::kill(pid as i32, 0) };
        Ok(result == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH))
    }
}
