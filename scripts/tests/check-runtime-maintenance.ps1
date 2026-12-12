param([string]$Helper = 'src-tauri/target/release/panoon-maintenance.exe')
$ErrorActionPreference = 'Stop'
$repository = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$runDirectory = Join-Path $repository ('.integration/runtime-maintenance-' + [guid]::NewGuid().ToString('N'))
$installDirectory = Join-Path $runDirectory 'installation'
$env:PANOON_RUNTIME_STATE_DIR = Join-Path $runDirectory 'runtime-state'
New-Item -ItemType Directory -Path $installDirectory -Force | Out-Null
$nodePath = (Get-Command node).Source
$fixturePath = Join-Path $PSScriptRoot 'runtime-process-fixture.mjs'
$ownedNode = Join-Path $installDirectory 'panoon-service-runtime.exe'
$pidFile = Join-Path $runDirectory 'processes.json'
Copy-Item -LiteralPath $nodePath -Destination $ownedNode
$helperPath = (Resolve-Path (Join-Path $repository $Helper)).Path
function Invoke-Maintenance([string]$Action) {
    $arguments = '--install-dir "' + $installDirectory + '" ' + $Action
    $execution = Start-Process -FilePath $helperPath -ArgumentList $arguments -WindowStyle Hidden -Wait -PassThru
    return $execution.ExitCode
}
$ownedProcess = $null
$externalProcess = $null
try {
    $externalProcess = Start-Process -FilePath $nodePath -ArgumentList @('"' + $fixturePath + '"', 'child') -WindowStyle Hidden -PassThru
    $ownedProcess = Start-Process -FilePath $ownedNode -ArgumentList @('"' + $fixturePath + '"', '"' + $pidFile + '"') -WindowStyle Hidden -PassThru
    $deadline = [DateTime]::UtcNow.AddSeconds(10)
    while (!(Test-Path -LiteralPath $pidFile) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 50 }
    $identity = Get-Content -LiteralPath $pidFile -Raw | ConvertFrom-Json
    if (!$identity.childPid) { throw '子进程没有返回 PID' }
    if ((Invoke-Maintenance 'check') -eq 0) { throw 'check 未识别仍在运行的进程' }
    if ((Invoke-Maintenance 'prepare') -ne 0) { throw 'prepare 执行失败' }
    if (!$ownedProcess.WaitForExit(10000)) { throw '安装目录内父进程没有退出' }
    if (Get-Process -Id $identity.childPid -ErrorAction SilentlyContinue) { throw '安装目录内子进程没有退出' }
    $externalProcess.Refresh()
    if ($externalProcess.HasExited) { throw '独立 Node 进程被终止' }
    if (!(Test-Path -LiteralPath (Join-Path $installDirectory '.panoon-maintenance'))) { throw '维护标记没有保存' }
    if ((Invoke-Maintenance 'check') -ne 0) { throw '结束全部进程后 check 未通过' }
    if ((Invoke-Maintenance 'finish') -ne 0) { throw 'finish 执行失败' }
    if (Test-Path -LiteralPath (Join-Path $installDirectory '.panoon-maintenance')) { throw '维护标记没有清理' }
    $installDirectory = Join-Path $runDirectory 'new-installation'
    if ((Invoke-Maintenance 'prepare') -ne 0) { throw '首次安装的 prepare 执行失败' }
    if (!(Test-Path -LiteralPath (Join-Path $installDirectory '.panoon-maintenance'))) { throw '首次安装的维护标记没有保存' }
    if ((Invoke-Maintenance 'finish') -ne 0) { throw '首次安装的 finish 执行失败' }
    if (Test-Path -LiteralPath $installDirectory) { throw '空的安装目录没有清理' }
    $report = [ordered]@{ status = 'passed'; installation = $installDirectory; ownedPid = $ownedProcess.Id; childPid = $identity.childPid; externalPid = $externalProcess.Id; externalStillRunning = $true }
    $report | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $runDirectory 'verification.json') -Encoding utf8
    $report | ConvertTo-Json
} finally {
    foreach ($process in @($ownedProcess, $externalProcess)) {
        if ($null -ne $process) {
            $process.Refresh()
            if (!$process.HasExited) { $process.Kill($true); $process.WaitForExit() }
        }
    }
}
