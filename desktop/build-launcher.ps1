param([string]$OutputRoot)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
if (-not $OutputRoot) { $OutputRoot = $projectRoot }
$outputDesktop = Join-Path $OutputRoot 'desktop'
[void](New-Item -ItemType Directory -Path $outputDesktop -Force)
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$source = Join-Path $PSScriptRoot 'Launcher.cs'
$output = Join-Path $OutputRoot 'Subwake.exe'
$icon = Join-Path $PSScriptRoot 'assets\codey.ico'

$coordinatorSource = Join-Path $PSScriptRoot 'CoordinatorService.cs'
$accountSource = Join-Path $PSScriptRoot 'LocalAccount.cs'
$workspaceSource = Join-Path $PSScriptRoot 'LocalWorkspace.cs'
& $compiler /nologo /codepage:65001 /target:winexe /platform:x64 /optimize+ /reference:System.Drawing.dll /reference:System.Windows.Forms.dll /reference:System.Web.Extensions.dll "/win32icon:$icon" "/out:$output" $source $coordinatorSource $accountSource $workspaceSource
if ($LASTEXITCODE -ne 0) {
    throw 'Subwake launcher compilation failed.'
}
$backendSource = Join-Path $PSScriptRoot 'Backend.cs'
$backendOutput = Join-Path $outputDesktop 'CodeYBackend.exe'
& $compiler /nologo /target:exe /platform:x64 /optimize+ "/win32icon:$icon" "/out:$backendOutput" $backendSource
if ($LASTEXITCODE -ne 0) { throw 'Subwake backend bridge compilation failed.' }
