# Windows PowerShell. Extracts only into a new private fixture, without installing.
param([Parameter(Mandatory=$true)][string]$SetupPath)
$ErrorActionPreference = 'Stop'
$setup = (Resolve-Path -LiteralPath $SetupPath).Path
$base = [IO.Path]::GetTempPath().TrimEnd('\')
$name = 'subwake-tools-test-' + [Guid]::NewGuid().ToString('N')
$root = Join-Path $base $name
$zip = $null
[void][IO.Directory]::CreateDirectory($root)
try {
    $bad = Join-Path $root 'invalid.zip'
    [IO.File]::WriteAllBytes($bad, [byte[]](1,2,3))
    $target = Join-Path $root 'untrusted'
    try {
        & (Join-Path $PSScriptRoot '..\stage-ripgrep.ps1') -Archive $bad -Destination $target
        throw 'Invalid archive accepted.'
    } catch {
        if ($_.Exception.Message -notlike '*pinned ripgrep*') { throw }
    }
    if (Test-Path -LiteralPath $target) { throw 'Unexpected extraction of invalid archive.' }

    $engine = [Reflection.Assembly]::LoadFrom($setup).GetType('InstallEngine', $true)
    $flags = [Reflection.BindingFlags]'Static,NonPublic'
    $progress = [Action[int,string]]{ param($pct,$step) }
    $zip = $engine.GetMethod('ExtractEmbeddedPayloadToTemp', $flags).Invoke($null, [object[]]@([string]$setup, $progress))
    $extract = $engine.GetMethod('ExtractZipSafely', $flags)
    $install = Join-Path $root 'Install with spaces'
    $dir = Join-Path $install 'backend\tools\ripgrep'
    [void][IO.Directory]::CreateDirectory($dir)
    $sentinel = Join-Path $install 'user-file.txt'
    [IO.File]::WriteAllText($sentinel, 'preserve')
    $exe = Join-Path $dir 'rg.exe'
    [IO.File]::WriteAllText($exe, 'old tool')
    [void]$extract.Invoke($null, [object[]]@([string]$zip, [string]$install, $progress))

    if ([IO.File]::ReadAllText($sentinel) -ne 'preserve') { throw 'Unowned file altered.' }
    foreach ($file in 'COPYING','LICENSE-MIT','UNLICENSE') {
        if ((Get-Item -LiteralPath (Join-Path $dir $file)).Length -lt 1) { throw "Missing $file" }
    }
    $hash = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash
    $runtime = Get-Content -LiteralPath (Join-Path $PSScriptRoot '..\..\backend\src\process\ripgrep.rs') -Raw
    if ($runtime -notmatch ('const SHA256: &str = "' + $hash + '"')) { throw 'Runtime and installer digests differ.' }
    $result = & $exe -n preserve -- $sentinel
    if ($LASTEXITCODE -ne 0 -or $result -ne '1:preserve') { throw 'Installed rg failed to search fixture.' }
    Write-Output 'PASS invalid archive rejection, embedded payload upgrade, tool digest, licenses and search'
} finally {
    if ($zip -and (Test-Path -LiteralPath $zip)) {
        $archive = Get-Item -LiteralPath $zip -Force
        if ($archive.DirectoryName -ne $base -or $archive.Name -notmatch '^subwake-setup-[a-f0-9]{32}\.zip$') {
            throw 'Unexpected embedded payload path'
        }
        Remove-Item -LiteralPath $archive.FullName -Force
    }
    $created = Get-Item -LiteralPath $root -Force
    if ($created.Parent.FullName -ne $base -or $created.Name -ne $name -or
        ($created.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unexpected test path' }
    Remove-Item -LiteralPath $created.FullName -Recurse -Force
}
