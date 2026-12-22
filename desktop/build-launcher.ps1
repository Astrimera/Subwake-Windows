param([string]$OutputRoot, [string]$Version, [string]$CompanyName = 'Subwake')

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
if (-not $OutputRoot) { $OutputRoot = $projectRoot }
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$source = Join-Path $PSScriptRoot 'Launcher.cs'
$output = Join-Path $OutputRoot 'Subwake.exe'
$icon = Join-Path $PSScriptRoot 'assets\subwake.ico'
$coordinatorSource = Join-Path $PSScriptRoot 'CoordinatorService.cs'

. (Join-Path $projectRoot 'installer/assembly-info.ps1')
if (-not $Version) {
    $line = Select-String -LiteralPath (Join-Path $projectRoot 'backend/Cargo.toml') -Pattern '^version\s*=\s*"([^"]+)"' | Select-Object -First 1
    $Version = $line.Matches[0].Groups[1].Value
}
$info = Join-Path ([IO.Path]::GetTempPath()) ('Subwake-' + [Guid]::NewGuid().ToString('N') + '.cs')
try {
    Write-SubwakeAssemblyInfo $info $Version $CompanyName 'Subwake'
    & $compiler /nologo /codepage:65001 /target:winexe /platform:x64 /optimize+ `
        /reference:System.Drawing.dll `
        /reference:System.Windows.Forms.dll `
        /reference:System.Web.Extensions.dll `
        "/win32icon:$icon" `
        "/out:$output" `
        $info $source $coordinatorSource (Join-Path $PSScriptRoot 'AgentRestart.cs') `
        (Join-Path $PSScriptRoot 'RestartPipe.cs') (Join-Path $PSScriptRoot 'RestartCandidate.cs')
    if ($LASTEXITCODE -ne 0) {
        throw 'Subwake launcher compilation failed.'
    }
} finally {
    Remove-Item -LiteralPath $info -Force -ErrorAction SilentlyContinue
}
