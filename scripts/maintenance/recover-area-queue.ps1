param(
    [Parameter(Mandatory = $true)][string]$StateFile,
    [switch]$ConfirmServiceStopped
)

$ErrorActionPreference = 'Stop'
if (-not $ConfirmServiceStopped) {
    throw '请关闭应用和本地服务，再使用 -ConfirmServiceStopped 执行队列恢复。'
}
$queuePath = (Resolve-Path -LiteralPath $StateFile).ProviderPath
if (-not (Test-Path -LiteralPath $queuePath -PathType Leaf)) {
    throw '状态文件路径需要指向一个文件。'
}
$backupPath = $queuePath + '.backup-' + [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ') + '-' + [Guid]::NewGuid().ToString('N')
Move-Item -LiteralPath $queuePath -Destination $backupPath
Write-Output ('队列已备份到：' + $backupPath)
Write-Output '重新启动服务后将建立新队列。已有采集结果和 journal 保存在原目录中。'
