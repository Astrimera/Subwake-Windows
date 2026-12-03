param([string]$OutputRoot)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
if (-not $OutputRoot) { $OutputRoot = $projectRoot }
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$source = Join-Path $PSScriptRoot 'Launcher.cs'
$output = Join-Path $OutputRoot 'Subwake.exe'
$icon = Join-Path $PSScriptRoot 'assets\subwake.ico'
$coordinatorSource = Join-Path $PSScriptRoot 'CoordinatorService.cs'

& $compiler /nologo /codepage:65001 /target:winexe /platform:x64 /optimize+ `
    /reference:System.Drawing.dll `
    /reference:System.Windows.Forms.dll `
    /reference:System.Web.Extensions.dll `
    "/win32icon:$icon" `
    "/out:$output" `
    $source $coordinatorSource (Join-Path $PSScriptRoot 'AgentRestart.cs') `
    (Join-Path $PSScriptRoot 'RestartPipe.cs') (Join-Path $PSScriptRoot 'RestartCandidate.cs')
if ($LASTEXITCODE -ne 0) {
    throw 'Subwake launcher compilation failed.'
}
