param([Parameter(Mandatory=$true)][string]$Path)
$ErrorActionPreference = 'Stop'
$repository = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$allowed = [System.IO.Path]::GetFullPath((Join-Path $repository '.integration/runtime-logging')) + [System.IO.Path]::DirectorySeparatorChar
$target = [System.IO.Path]::GetFullPath($Path)
if (-not $target.StartsWith($allowed, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw '测试文件范围无效'
}
$stream = [System.IO.File]::Open($target, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
try {
    @{ready=$true} | ConvertTo-Json -Compress | Write-Output
    [Console]::ReadLine() | Out-Null
} finally {
    $stream.Dispose()
}
