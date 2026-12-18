param(
    [Parameter(Mandatory = $true)][string]$Destination,
    [string]$Archive
)

$ErrorActionPreference = 'Stop'
# Update the exe digest in backend/src/process/ripgrep.rs at the same time.
$version = '16.0.0'
$baseName = "ripgrep-$version-x86_64-pc-windows-msvc"
$zipHash = 'F418AE83E63046A94A7B5F3A44BF3A169F66E689164856ECEE02547131C73931'
$exeHash = 'A140AC0EC5346E6AA59E13BDB09F001237632BAFCEDE54C13B885E08EFCECF64'
if (-not $Archive) {
    $cache = Join-Path (Split-Path -Parent $PSScriptRoot) 'out\tool-cache'
    [void][IO.Directory]::CreateDirectory($cache)
    $Archive = Join-Path $cache "$baseName.zip"
    if (-not (Test-Path -LiteralPath $Archive -PathType Leaf)) {
        $download = Join-Path $cache ([Guid]::NewGuid().ToString('N') + '.download')
        try {
            $uri = "https://github.com/BurntSushi/ripgrep/releases/download/$version/$baseName.zip"
            Invoke-WebRequest -UseBasicParsing -Uri $uri -OutFile $download -TimeoutSec 90
            if ((Get-FileHash -LiteralPath $download -Algorithm SHA256).Hash -ne $zipHash) {
                throw 'ripgrep download checksum mismatch.'
            }
            if (-not (Test-Path -LiteralPath $Archive)) { [IO.File]::Move($download, $Archive) }
        } finally {
            if (Test-Path -LiteralPath $download) { Remove-Item -LiteralPath $download -Force }
        }
    }
}
$source = (Resolve-Path -LiteralPath $Archive).Path
if ((Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash -ne $zipHash) {
    throw 'Expected the pinned ripgrep Windows x64 release archive. Check -RipgrepArchive or the tool cache.'
}
Add-Type -AssemblyName System.IO.Compression.FileSystem
$bundle = [IO.Compression.ZipFile]::OpenRead($source)
try {
    [void][IO.Directory]::CreateDirectory($Destination)
    foreach ($name in @('rg.exe','COPYING','LICENSE-MIT','UNLICENSE')) {
        $entry = $bundle.GetEntry("$baseName/$name")
        if (-not $entry) { throw "Missing $name in ripgrep archive." }
        [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, (Join-Path $Destination $name), $false)
    }
} finally {
    $bundle.Dispose()
}
if ((Get-FileHash -LiteralPath (Join-Path $Destination 'rg.exe') -Algorithm SHA256).Hash -ne $exeHash) {
    throw 'Bundled rg.exe checksum mismatch.'
}
Write-Host "Staged ripgrep $version for Windows x64."
