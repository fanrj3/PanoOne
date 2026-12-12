param([string]$Installer)
$ErrorActionPreference = 'Stop'
$repository = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
if (-not $Installer) {
    $appVersion = (Get-Content -LiteralPath (Join-Path $repository 'package.json') -Raw | ConvertFrom-Json).version
    $Installer = 'src-tauri/target/release/bundle/nsis/PanoOne_{0}_x64-setup.exe' -f $appVersion
}
$packagePath = (Resolve-Path (Join-Path $repository $Installer)).Path
$registryPaths = @(
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\PanoOne',
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\PanoOn',
    'HKCU:\Software\panoon\PanoOne',
    'HKCU:\Software\panoon\PanoOn',
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\PanoOne',
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\PanoOn'
)
foreach ($registryPath in $registryPaths) {
    if (Test-Path -LiteralPath $registryPath) { throw "检测到已有安装记录，停止验证：$registryPath" }
}
if (@(Get-Process | Where-Object ProcessName -eq 'panoon').Count -ne 0) { throw '检测到正在运行的 PanoOn，停止验证' }
$runDirectory = Join-Path $repository ('.integration/installer-clock-' + [guid]::NewGuid().ToString('N'))
$installDirectory = Join-Path $runDirectory 'installation'
$historyDirectory = Join-Path $runDirectory 'diagnostics-history'
$recoveryDirectory = Join-Path $runDirectory 'diagnostics-recovery'
$finalDirectory = Join-Path $runDirectory 'diagnostics-final'
$runtimeDirectory = Join-Path $runDirectory 'runtime-state'
$oldDiagnostics = $env:PANOON_DIAGNOSTICS_DIR
$oldRuntime = $env:PANOON_RUNTIME_STATE_DIR
New-Item -ItemType Directory -Path $runDirectory -Force | Out-Null
$env:PANOON_RUNTIME_STATE_DIR = $runtimeDirectory
$report = [ordered]@{
    status = 'running'
    package = $packagePath
    packageSha256 = (Get-FileHash -LiteralPath $packagePath -Algorithm SHA256).Hash
    installation = $installDirectory
    startedAt = [DateTime]::UtcNow.ToString('o')
    checks = @()
}

function Save-Report {
    $report | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath (Join-Path $runDirectory 'verification.json') -Encoding utf8
}

function Invoke-Package([string]$Executable, [string]$Arguments, [string]$Diagnostics) {
    $env:PANOON_DIAGNOSTICS_DIR = $Diagnostics
    $process = Start-Process -FilePath $Executable -ArgumentList $Arguments -WindowStyle Hidden -PassThru
    if (!$process.WaitForExit(180000)) {
        $process.Kill($true)
        $process.WaitForExit()
        throw "安装维护进程运行超过 180 秒：$Executable"
    }
    return $process.ExitCode
}

function Assert-OwnedInstallation {
    $record = Get-ItemProperty -LiteralPath $registryPaths[0]
    if ($record.InstallLocation.Trim('"') -ne $installDirectory) { throw '安装记录指向其他目录，停止验证' }
    if (!(Test-Path -LiteralPath (Join-Path $installDirectory 'uninstall.exe'))) { throw '安装目录缺少卸载程序' }
}

function Remove-TestRegistration {
    foreach ($registryPath in $registryPaths[0..3]) {
        if (Test-Path -LiteralPath $registryPath) {
            $key = Get-Item -LiteralPath $registryPath
            if ($registryPath -eq $registryPaths[0] -or $registryPath -eq $registryPaths[1]) { throw "验证结束后仍有卸载记录：$registryPath" }
            if ($key.GetValue('') -ne $installDirectory -or $key.SubKeyCount -ne 0) { throw "安装记录无法确认属于本次验证：$registryPath" }
            Remove-Item -LiteralPath $registryPath
        }
    }
}

try {
    Save-Report
    $code = Invoke-Package $packagePath ('/S /NS /D=' + $installDirectory) $historyDirectory
    if ($code -ne 0) { throw "原版安装程序失败，退出码：$code" }
    Assert-OwnedInstallation
    $report.checks += [ordered]@{ name = 'original_installation'; exitCode = $code; status = 'passed' }
    Save-Report

    $events = @(Get-ChildItem -LiteralPath (Join-Path $historyDirectory 'runs') -Recurse -File -Filter 'events.jsonl')
    if ($events.Count -eq 0) { throw '原版安装程序没有生成诊断事件文件' }
    $future = [DateTime]::UtcNow.AddDays(2)
    $historicalFiles = @()
    foreach ($event in $events) {
        $event.LastWriteTimeUtc = $future
        $historicalFiles += [ordered]@{ path = $event.FullName; sha256 = (Get-FileHash -LiteralPath $event.FullName -Algorithm SHA256).Hash; modifiedAt = $future.ToString('o') }
    }
    $uninstaller = Join-Path $installDirectory 'uninstall.exe'
    $uninstallArguments = '/S _?=' + $installDirectory
    $code = Invoke-Package $uninstaller $uninstallArguments $historyDirectory
    if ($code -eq 0) { throw '未来文件时间条件下，原版卸载程序未复现失败' }
    Assert-OwnedInstallation
    $matchingErrors = @(Get-ChildItem -LiteralPath $historyDirectory -Recurse -File -Filter '*.jsonl' |
        Select-String -SimpleMatch 'second time provided was later than self' |
        Select-Object Path, LineNumber, Line)
    if ($matchingErrors.Count -eq 0) { throw '卸载失败记录中没有预期的 SystemTime 错误' }
    $report.checks += [ordered]@{ name = 'original_uninstaller_future_timestamp'; exitCode = $code; status = 'passed'; errors = $matchingErrors }
    $report.historicalFiles = $historicalFiles
    Save-Report

    $code = Invoke-Package $uninstaller $uninstallArguments $recoveryDirectory
    if ($code -ne 0) { throw "全新诊断目录中的原版卸载程序失败，退出码：$code" }
    if (Test-Path -LiteralPath (Join-Path $installDirectory 'panoon.exe')) { throw '原版卸载程序没有移除应用程序' }
    foreach ($historicalFile in $historicalFiles) {
        if ((Get-FileHash -LiteralPath $historicalFile.path -Algorithm SHA256).Hash -ne $historicalFile.sha256) { throw '历史诊断事件内容发生变化' }
    }
    $recoveryRuns = @(Get-ChildItem -LiteralPath (Join-Path $recoveryDirectory 'runs') -Recurse -File -Filter 'run.json')
    if ($recoveryRuns.Count -eq 0) { throw '原版卸载程序没有使用全新诊断目录' }
    $report.checks += [ordered]@{ name = 'original_uninstaller_new_diagnostics'; exitCode = $code; status = 'passed'; runFiles = @($recoveryRuns.FullName); historicalEventsPreserved = $true }
    Remove-TestRegistration
    Save-Report

    $code = Invoke-Package $packagePath ('/S /NS /D=' + $installDirectory) $finalDirectory
    if ($code -ne 0) { throw "全新诊断目录中的原版安装程序失败，退出码：$code" }
    Assert-OwnedInstallation
    $report.checks += [ordered]@{ name = 'original_reinstallation_new_diagnostics'; exitCode = $code; status = 'passed' }
    Save-Report
    $code = Invoke-Package $uninstaller $uninstallArguments $finalDirectory
    if ($code -ne 0) { throw "验证安装卸载失败，退出码：$code" }
    if (Test-Path -LiteralPath (Join-Path $installDirectory 'panoon.exe')) { throw '验证安装的应用程序没有移除' }
    Remove-TestRegistration
    $report.checks += [ordered]@{ name = 'final_uninstallation'; exitCode = $code; status = 'passed' }
    $report.status = 'passed'
    $report.completedAt = [DateTime]::UtcNow.ToString('o')
    Save-Report
    $report | ConvertTo-Json -Depth 12
} catch {
    $report.status = 'failed'
    $report.error = $_.Exception.Message
    Save-Report
    throw
} finally {
    $env:PANOON_DIAGNOSTICS_DIR = $oldDiagnostics
    $env:PANOON_RUNTIME_STATE_DIR = $oldRuntime
}
