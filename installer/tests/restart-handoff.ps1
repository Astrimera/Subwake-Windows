# Windows PowerShell, x64. No desktop launch or access to a Subwake profile.
param([Parameter(Mandatory=$true)][string]$LauncherPath)
$ErrorActionPreference = 'Stop'
$launcher = (Get-Item -LiteralPath $LauncherPath).FullName
$helper = [Reflection.Assembly]::LoadFrom($launcher).GetType('AgentRestart', $true)
$flags = [Reflection.BindingFlags]'Static,NonPublic'
$open = $helper.GetMethod('OpenExpectedProcess', $flags)
$write = $helper.GetMethod('WriteReceipt', $flags)
$hostPath = (Get-Process -Id $PID).Path
$match = $open.Invoke($null, [object[]]@([int]$PID, [string]$hostPath))
try {
    if ($match.Id -ne $PID -or $match.HasExited) { throw 'Current process not recognized' }
} finally { $match.Dispose() }

$rejected = $false
try {
    $wrong = $open.Invoke($null, [object[]]@([int]$PID, [string]$launcher))
    $wrong.Dispose()
} catch {
    if ($_.Exception.GetBaseException() -isnot [IO.IOException]) { throw }
    $rejected = $true
}
if (!$rejected) { throw 'Accepted an unrelated executable path' }

$id = [Guid]::NewGuid().ToString('N')
$receipt = Join-Path ([IO.Path]::GetTempPath()) "subwake-restart-test-$id.json"
if (Test-Path -LiteralPath $receipt) { throw 'Expected a fresh receipt' }
function Publish-TestReceipt([string]$Result, [bool]$Ready) {
    $write.Invoke($null, [object[]]@([string]$receipt, [string]$id, [string]$Result, [bool]$Ready, $false))
}
try {
    Publish-TestReceipt 'starting' $false
    $worker = [PowerShell]::Create()
    $armed = [Threading.ManualResetEventSlim]::new()
    $reader = [IO.File]::Open($receipt, 'Open', 'Read', 'ReadWrite')
    try {
        # Hold a read handle without delete sharing across the first publication attempt.
        [void]$worker.AddScript({
            param($handle, $signal)
            $signal.Set()
            Start-Sleep -Milliseconds 240
            $handle.Dispose()
        }).AddArgument($reader).AddArgument($armed)
        $task = $worker.BeginInvoke()
        if (!$armed.Wait(5000)) { throw 'Reader did not start' }
        Publish-TestReceipt 'restarted' $true
        [void]$worker.EndInvoke($task)
        if ($worker.HadErrors) { throw 'Concurrent reader failed' }
    } finally {
        $reader.Dispose()
        $worker.Dispose()
        $armed.Dispose()
    }
    $final = Get-Content -Raw -LiteralPath $receipt | ConvertFrom-Json
    if ($final.request_id -ne $id -or $final.result -ne 'restarted' -or
        !$final.desktop_ready -or $final.forced_backend_exit) { throw 'Missing or incomplete final receipt' }
    $files = Get-ChildItem -LiteralPath (Split-Path -Parent $receipt) -Filter "subwake-restart-test-$id*"
    if ($files | Where-Object { $_.FullName -ne $receipt }) {
        throw 'Temporary receipts were left behind'
    }
    Write-Output 'PASS exact process identity and final restart receipt under concurrent reads'
} finally {
    if (Test-Path -LiteralPath $receipt -PathType Leaf) { Remove-Item -LiteralPath $receipt -Force }
}
