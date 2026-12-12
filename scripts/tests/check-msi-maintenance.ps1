param([Parameter(Mandatory = $true)][string]$Msi)
$ErrorActionPreference = 'Stop'
$packagePath = (Resolve-Path -LiteralPath $Msi).Path
$installer = New-Object -ComObject WindowsInstaller.Installer
$database = $installer.OpenDatabase($packagePath, 0)

function Read-MsiTable([string]$Query, [string[]]$Columns) {
    $view = $database.OpenView($Query)
    [void]$view.Execute()
    try {
        while ($record = $view.Fetch()) {
            $row = [ordered]@{}
            for ($index = 0; $index -lt $Columns.Length; $index++) {
                $row[$Columns[$index]] = $record.StringData($index + 1)
            }
            [pscustomobject]$row
        }
    } finally { [void]$view.Close() }
}

$actions = @(Read-MsiTable 'SELECT `Action`, `Type`, `Source`, `Target` FROM `CustomAction`' @('Action', 'Type', 'Source', 'Target'))
$sequence = @(Read-MsiTable 'SELECT `Action`, `Condition`, `Sequence` FROM `InstallExecuteSequence` ORDER BY `Sequence`' @('Action', 'Condition', 'Sequence'))
$expected = [ordered]@{ PanoonPrepareMaintenance = 3074; PanoonRollbackMaintenance = 3330; PanoonFinishMaintenance = 3586 }
foreach ($name in $expected.Keys) {
    $action = @($actions | Where-Object Action -eq $name)
    if ($action.Count -ne 1 -or [int]$action[0].Type -ne $expected[$name]) { throw "维护操作类型不符合要求：$name" }
    if ($action[0].Source -ne 'PanoonMaintenanceBinary') { throw "维护操作没有使用内嵌程序：$name" }
    $command = if ($name -eq 'PanoonPrepareMaintenance') { 'prepare' } else { 'finish' }
    if ($action[0].Target -ne ('--install-dir "[INSTALLDIR]." ' + $command)) { throw "维护操作参数不符合要求：$name" }
    $scheduled = @($sequence | Where-Object Action -eq $name)
    if ($scheduled.Count -ne 1 -or $scheduled[0].Condition -ne 'NOT UPGRADINGPRODUCTCODE') { throw "维护操作升级条件不符合要求：$name" }
}
$orderedActions = @('InstallInitialize', 'PanoonRequireRollback', 'PanoonRollbackMaintenance', 'PanoonPrepareMaintenance', 'PanoonFinishMaintenance', 'InstallExecute', 'RemoveExistingProducts', 'ProcessComponents', 'InstallFinalize')
$previous = 0
foreach ($name in $orderedActions) {
    $scheduled = @($sequence | Where-Object Action -eq $name)
    if ($scheduled.Count -ne 1 -or [int]$scheduled[0].Sequence -le $previous) { throw "安装执行顺序不符合要求：$name" }
    $previous = [int]$scheduled[0].Sequence
}
$rollbackCheck = @($sequence | Where-Object Action -eq 'PanoonRequireRollback')[0]
if ($rollbackCheck.Condition -ne 'RollbackDisabled AND NOT UPGRADINGPRODUCTCODE') { throw '安装程序没有检查 rollback 是否启用' }
[ordered]@{
    status = 'passed'
    package = $packagePath
    actions = @($actions | Where-Object { $expected.Contains($_.Action) })
    sequence = @($sequence | Where-Object { $_.Action -in $orderedActions })
} | ConvertTo-Json -Depth 5
