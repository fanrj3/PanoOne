param(
    [Parameter(Mandatory=$true)][string]$Directory,
    [Parameter(Mandatory=$true)][ValidateSet('deny-write','deny-list','restore')][string]$Action
)
$ErrorActionPreference='Stop'
$repository=[System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$allowed=[System.IO.Path]::GetFullPath((Join-Path $repository '.integration/runtime-logging'))+[System.IO.Path]::DirectorySeparatorChar
$target=[System.IO.Path]::GetFullPath($Directory)
if (-not $target.StartsWith($allowed, [System.StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $target -PathType Container)) {
    throw '测试目录范围无效'
}
$identity=[System.Security.Principal.WindowsIdentity]::GetCurrent().User
$acl=New-Object System.Security.AccessControl.DirectorySecurity
$acl.SetAccessRuleProtection($true,$false)
$inherit=[System.Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'
$propagation=[System.Security.AccessControl.PropagationFlags]::None
foreach ($principal in @($identity, [System.Security.Principal.SecurityIdentifier]'S-1-5-18')) {
    $rule=New-Object System.Security.AccessControl.FileSystemAccessRule($principal,'FullControl',$inherit,$propagation,'Allow')
    $acl.AddAccessRule($rule)
}
if ($Action -eq 'deny-write' -or $Action -eq 'deny-list') {
    $rights=if ($Action -eq 'deny-write') { [System.Security.AccessControl.FileSystemRights]'Write,Delete,DeleteSubdirectoriesAndFiles' }
        else { [System.Security.AccessControl.FileSystemRights]::ListDirectory }
    $rule=New-Object System.Security.AccessControl.FileSystemAccessRule($identity,$rights,$inherit,$propagation,'Deny')
    $acl.AddAccessRule($rule)
}
if ($Action -eq 'deny-list') {
    [System.IO.Directory]::SetAccessControl($target,$acl)
    return
}
if ($Action -eq 'restore') {
    [System.IO.Directory]::SetAccessControl($target,$acl)
}
$directories=@($target)+@(Get-ChildItem -LiteralPath $target -Directory -Recurse -Force | ForEach-Object {
    if (($_.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0 -or -not $_.FullName.StartsWith($target+[System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw '测试子目录范围无效'
    }
    $_.FullName
})
foreach ($directory in $directories) {
    $directoryAcl=New-Object System.Security.AccessControl.DirectorySecurity
    $directoryAcl.SetSecurityDescriptorSddlForm($acl.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::Access),[System.Security.AccessControl.AccessControlSections]::Access)
    [System.IO.Directory]::SetAccessControl($directory,$directoryAcl)
    if ($Action -eq 'deny-write') {
        try {
            $probe=[System.IO.File]::Open((Join-Path $directory 'permission-probe.tmp'),[System.IO.FileMode]::CreateNew,[System.IO.FileAccess]::Write)
            $probe.Dispose()
            throw '测试目录仍然允许创建文件'
        } catch [System.UnauthorizedAccessException] {}
    }
}
