param(
    [switch]$SkipBackendBuild,
    [switch]$SkipFrontendBuild,
    [string]$OutputDir,
    [string]$Version,
    [string]$UpdateRepository = 'Astrimera/Subwake-Windows',
    [string]$UpdatePublicKeyFile,
    [string]$BackendBinary,
    [string]$FrontendDist,
    [string]$RipgrepArchive,
    [string]$QqNodeRoot,
    [string]$QqSdkRoot,
    [string]$CompanyName = 'Subwake',
    [string]$SigningThumbprint,
    [string]$SignToolPath,
    [string]$TimestampUrl = 'http://timestamp.digicert.com',
    [switch]$MachineCertificate,
    [switch]$RequireSigning
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'assembly-info.ps1')
. (Join-Path $PSScriptRoot 'authenticode.ps1')
$signing = $null
if ($SigningThumbprint) {
    $SigningThumbprint = $SigningThumbprint -replace '\s', ''
    if ($SigningThumbprint -notmatch '\A[0-9a-f]{40}\z' -or
        $TimestampUrl -notmatch '^https?://' -or ![Uri]::IsWellFormedUriString($TimestampUrl, [UriKind]::Absolute)) {
        throw 'Supply a certificate thumbprint and an HTTP(S) RFC 3161 timestamp URL.'
    }
    $store = if ($MachineCertificate) { 'LocalMachine' } else { 'CurrentUser' }
    $cert = Get-Item -LiteralPath "Cert:\$store\My\$SigningThumbprint" -ErrorAction Stop
    if (!$cert.HasPrivateKey -or $cert.NotBefore -gt (Get-Date) -or $cert.NotAfter -le (Get-Date)) {
        throw 'The signing certificate must be current and have a private key.'
    }
    $signing = @{ Tool = Get-SubwakeSignTool $SignToolPath; Thumbprint = $SigningThumbprint
                  Timestamp = $TimestampUrl; Machine = $MachineCertificate }
} elseif ($RequireSigning -or $MachineCertificate -or $SignToolPath -or $PSBoundParameters.ContainsKey('TimestampUrl')) {
    throw 'Authenticode signing requires -SigningThumbprint.'
} else {
    Write-Warning 'Unsigned Windows build. For public releases use -RequireSigning and -SigningThumbprint.'
}
if ($QqSdkRoot -and -not $QqNodeRoot) {
    throw 'Pass -QqNodeRoot with -QqSdkRoot to build an installer with the native QQ runtime.'
}

$repoRoot = Split-Path -Parent $PSScriptRoot
if (-not $OutputDir) {
    $OutputDir = Join-Path $repoRoot 'dist-installer'
}
if (-not $Version) {
    $versionLine = Select-String -LiteralPath (Join-Path $repoRoot 'backend/Cargo.toml') -Pattern '^version\s*=\s*"([^"]+)"' | Select-Object -First 1
    $Version = $versionLine.Matches[0].Groups[1].Value
}
$Version = $Version -replace '^v', ''
$versionPattern = '\A(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?\z'
if ($Version.Length -gt 99 -or $Version -notmatch $versionPattern -or
    ($Matches[4] -split '\.' | Where-Object { $_ -match '^0\d+$' })) {
    throw 'Use a semantic release version such as 0.5.0 or 0.5.0-beta.1.'
}
if ($UpdateRepository -notmatch '\A[A-Za-z0-9-]+/[A-Za-z0-9_.-]+\z' -or ($UpdateRepository -split '/')[1] -in '.', '..') {
    throw 'UpdateRepository must be a GitHub owner/repository.'
}

$updatePublicKeyPem = $null
if ($UpdatePublicKeyFile) {
    $keyPath = (Resolve-Path -LiteralPath $UpdatePublicKeyFile).Path
    $validator = Join-Path $repoRoot 'desktop/electron-app/electron/updateSignature.cjs'
    $canonicalKey = & node -e "const fs=require('node:fs'); const key=require(process.argv[1]).releasePublicKey(fs.readFileSync(process.argv[2], 'utf8')); process.stdout.write(key.export({type:'spki',format:'pem'}))" $validator $keyPath
    if ($LASTEXITCODE -ne 0) { throw 'Invalid update publisher public key.' }
    $updatePublicKeyPem = $canonicalKey -join "`n"
    try {
        $releases = Invoke-RestMethod -Uri "https://api.github.com/repos/$UpdateRepository/releases?per_page=100" -Headers @{ 'User-Agent' = 'Subwake-Release-Preflight' } -TimeoutSec 10 -ErrorAction Stop
        $readyRelease = $releases | Where-Object {
            $assets = $_.assets | Where-Object state -eq 'uploaded'
            $installerAsset = $assets | Where-Object name -ceq 'Subwake-Setup.exe'
            !$_.draft -and $installerAsset.digest -match '^sha256:[0-9a-f]{64}$' -and
                $assets.name -ccontains 'Subwake-Setup.exe.sig'
        } | Select-Object -First 1
        if (!$readyRelease) {
            Write-Warning 'The release feed has no published installer with a SHA-256 digest and signature sidecar. Publish both assets to enable update delivery.'
        }
    } catch {
        Write-Warning "Anonymous access to the release feed at $UpdateRepository could not be verified. Check the public distribution repository before publishing this installer."
    }
} else {
    Write-Warning 'This build has automatic updates disabled. Supply -UpdatePublicKeyFile with the publisher public key to enable verified updates.'
}

$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$wpfDir = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\WPF'
if (-not (Test-Path $csc)) {
    throw "Missing .NET Framework 4.x compiler: $csc"
}
$refPresFramework = Join-Path $wpfDir 'PresentationFramework.dll'
$refPresCore = Join-Path $wpfDir 'PresentationCore.dll'
$refWinBase = Join-Path $wpfDir 'WindowsBase.dll'

$iconPath = Join-Path $repoRoot 'desktop\assets\subwake.ico'
if (-not (Test-Path $iconPath)) {
    throw "Missing icon file: $iconPath"
}

Write-Host '[1/6] Checking frontend build...' -ForegroundColor Cyan
$electronAppDir = Join-Path $repoRoot 'desktop\electron-app'
if (-not $SkipFrontendBuild -and -not $FrontendDist) {
    npm --prefix $electronAppDir run build
    if ($LASTEXITCODE -ne 0) { throw 'Frontend Vite build failed.' }
}
$distDir = if ($FrontendDist) { (Resolve-Path -LiteralPath $FrontendDist).Path } else { Join-Path $electronAppDir 'dist' }
foreach ($artifact in 'index.html', 'configToml.mjs', 'confbox-LICENSE.txt') {
    if (-not (Test-Path -LiteralPath (Join-Path $distDir $artifact) -PathType Leaf)) {
        throw "Missing frontend artifact $artifact in $distDir. Rebuild the frontend before packaging."
    }
}

Write-Host '[2/6] Checking release Rust backend binary...' -ForegroundColor Cyan
$backendExe = if ($BackendBinary) { (Resolve-Path -LiteralPath $BackendBinary).Path } else { Join-Path $repoRoot 'backend\target\release\subwake-backend.exe' }
if (-not $SkipBackendBuild -and -not $BackendBinary) {
    $running = Get-Process -Name 'subwake-backend' -ErrorAction SilentlyContinue
    if ($running) {
        throw 'subwake-backend.exe is currently running. Please exit Subwake first or pass -SkipBackendBuild.'
    }
    Push-Location (Join-Path $repoRoot 'backend')
    try {
        $localCargoRunner = 'F:\cytools\run-cargo.ps1'
        if (Get-Command cargo -ErrorAction SilentlyContinue) {
            cargo build --release --locked
        } elseif (Test-Path -LiteralPath $localCargoRunner) {
            & $localCargoRunner -CargoArguments @('build', '--release', '--locked')
        } else {
            throw 'Cargo is required. Open a Rust developer shell or supply -BackendBinary.'
        }
        if ($LASTEXITCODE -ne 0) { throw 'Rust backend release build failed.' }
    } finally {
        Pop-Location
    }
}
if (-not (Test-Path $backendExe)) {
    throw "Missing release backend executable: $backendExe"
}

Write-Host '[3/6] Building Subwake.exe launcher and Uninstall-Subwake.exe...' -ForegroundColor Cyan
[void](New-Item -ItemType Directory -Path $OutputDir -Force)
$OutputDir = (Get-Item -LiteralPath $OutputDir -Force).FullName
$buildWork = Join-Path $OutputDir ('_subwake-build-' + [Guid]::NewGuid().ToString('N'))
[void](New-Item -ItemType Directory -Path $buildWork)
$stagingRoot = Join-Path $buildWork 'payload'
[void](New-Item -ItemType Directory -Path $stagingRoot)
& (Join-Path $repoRoot 'desktop\build-launcher.ps1') -OutputRoot $buildWork -Version $Version -CompanyName $CompanyName
if ($LASTEXITCODE -ne 0) { throw 'Launcher build failed.' }

$launcherExe = Join-Path $buildWork 'Subwake.exe'
if (-not (Test-Path $launcherExe)) {
    throw "Missing built launcher: $launcherExe"
}

$i18nSrc = Join-Path $PSScriptRoot 'SubwakeLocalization.cs'
Write-Host '[4/6] Staging standalone Electron runtime + app bundle + backend...' -ForegroundColor Cyan
$electronDist = Join-Path $electronAppDir 'node_modules\electron\dist'
if (-not (Test-Path (Join-Path $electronDist 'electron.exe'))) {
    throw "Missing Electron runtime distribution: $electronDist"
}

$stagedAppDir = Join-Path $stagingRoot 'app'
Copy-Item -Path $electronDist -Destination $stagedAppDir -Recurse -Force

# Rename electron.exe -> SubwakeApp.exe and remove stock default_app.asar
Rename-Item -Path (Join-Path $stagedAppDir 'electron.exe') -NewName 'SubwakeApp.exe'
$iconEditor = Join-Path $buildWork 'SubwakeApp.exe'
$info = Join-Path $buildWork 'AssemblyInfo.cs'
Write-SubwakeAssemblyInfo $info $Version $CompanyName 'Subwake'
$iconEditorSource = Join-Path $PSScriptRoot 'ExecutableIcon.cs'
& $csc /nologo /target:exe /optimize+ "/out:$iconEditor" $iconEditorSource $info
if ($LASTEXITCODE -ne 0) { throw 'Application icon editor compilation failed.' }
& $iconEditor (Join-Path $stagedAppDir 'SubwakeApp.exe') $iconPath
if ($LASTEXITCODE -ne 0) { throw 'Failed to embed the Subwake icon and version in the Electron executable.' }
$appInfo = [Diagnostics.FileVersionInfo]::GetVersionInfo((Join-Path $stagedAppDir 'SubwakeApp.exe'))
if ($appInfo.ProductName -cne 'Subwake' -or $appInfo.FileDescription -cne 'Subwake' -or
    $appInfo.CompanyName -cne $CompanyName -or $appInfo.OriginalFilename -cne 'SubwakeApp.exe' -or
    $appInfo.FileVersion -cne $Version -or $appInfo.ProductVersion -cne $Version) {
    throw 'The packaged Electron executable does not have the requested Windows identity.'
}
$defaultAsar = Join-Path $stagedAppDir 'resources\default_app.asar'
if (Test-Path $defaultAsar) {
    Remove-Item -Path $defaultAsar -Force
}

# Populate app/resources/app with package.json, electron/*.cjs, dist/*, and assets/*
$resourcesAppDir = Join-Path $stagedAppDir 'resources\app'
[void](New-Item -ItemType Directory -Path $resourcesAppDir -Force)
$package = Get-Content -LiteralPath (Join-Path $electronAppDir 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$package.version = $Version
$package | Add-Member -NotePropertyName productName -NotePropertyValue 'Subwake' -Force
[IO.File]::WriteAllText((Join-Path $resourcesAppDir 'package.json'), ($package | ConvertTo-Json -Depth 20))
Copy-Item -Path (Join-Path $electronAppDir 'electron') -Destination (Join-Path $resourcesAppDir 'electron') -Recurse -Force
Copy-Item -LiteralPath $distDir -Destination (Join-Path $resourcesAppDir 'dist') -Recurse -Force
# Check the exact module loaded by the packaged main process, without dev dependencies.
@'
import { pathToFileURL } from 'node:url';
const { parseConfigToml } = await import(pathToFileURL(process.argv[2]).href);
if (parseConfigToml('probe = true').probe !== true) throw new Error('TOML parser smoke test failed');
'@ | & node --input-type=module - (Join-Path $resourcesAppDir 'dist\configToml.mjs')
if ($LASTEXITCODE -ne 0) { throw 'The bundled config.toml parser failed to load or parse the probe.' }
$feedConfig = @{ repository = $UpdateRepository; publicKeyPem = $updatePublicKeyPem } | ConvertTo-Json -Compress
[IO.File]::WriteAllText((Join-Path $resourcesAppDir 'update-feed.json'), $feedConfig)

# Copy desktop assets (icons, tray icons) into both resources/app/assets and root assets/
$desktopAssets = Join-Path $repoRoot 'desktop\assets'
$stagedAppAssets = Join-Path $resourcesAppDir 'assets'
$stagedRootAssets = Join-Path $stagingRoot 'assets'
[void](New-Item -ItemType Directory -Path $stagedAppAssets -Force)
[void](New-Item -ItemType Directory -Path $stagedRootAssets -Force)
Get-ChildItem -Path $desktopAssets -File | ForEach-Object {
    Copy-Item -Path $_.FullName -Destination $stagedAppAssets -Force
    Copy-Item -Path $_.FullName -Destination $stagedRootAssets -Force
}

# Stage backend binary and top-level launcher
$stagedBackendDir = Join-Path $stagingRoot 'backend'
[void](New-Item -ItemType Directory -Path $stagedBackendDir -Force)
Copy-Item -Path $backendExe -Destination (Join-Path $stagedBackendDir 'subwake-backend.exe') -Force
& (Join-Path $PSScriptRoot 'stage-ripgrep.ps1') -Destination (Join-Path $stagedBackendDir 'tools\ripgrep') -Archive $RipgrepArchive
Copy-Item -Path $launcherExe -Destination (Join-Path $stagingRoot 'Subwake.exe') -Force
if ($QqNodeRoot) {
    Write-Host 'Staging pinned native QQ and Node.js runtime...' -ForegroundColor Cyan
    & (Join-Path $PSScriptRoot 'stage-qq-runtime.ps1') `
        -Destination (Join-Path $stagedBackendDir 'qq-runtime') `
        -NodeRoot $QqNodeRoot -SdkRoot $QqSdkRoot
}

$ownedFiles = Join-Path $buildWork 'installed-files.txt'
$ownedPaths = @(Get-ChildItem -LiteralPath $stagingRoot -Recurse -Force -File | ForEach-Object {
    $_.FullName.Substring($stagingRoot.Length + 1)
}) + @('install-config.json', '.subwake-update.lock')
[IO.File]::WriteAllLines($ownedFiles, [string[]]$ownedPaths, [Text.UTF8Encoding]::new($false))
$uninstallFilesSrc = Join-Path $PSScriptRoot 'SubwakeUninstallFiles.cs'
$uninstallerSrc = Join-Path $PSScriptRoot 'SubwakeUninstaller.cs'
$uninstallerExe = Join-Path $stagingRoot 'Uninstall-Subwake.exe'
$shortcutSrc = Join-Path $PSScriptRoot 'SubwakeShortcut.cs'
Write-SubwakeAssemblyInfo $info $Version $CompanyName 'Uninstall Subwake'
& $csc /nologo /codepage:65001 /target:winexe /platform:x64 /optimize+ `
    "/reference:$refPresFramework" `
    "/reference:$refPresCore" `
    "/reference:$refWinBase" `
    /reference:System.Xaml.dll `
    /reference:System.Web.Extensions.dll `
    "/win32icon:$iconPath" `
    "/resource:$ownedFiles,Subwake.InstalledFiles" `
    "/out:$uninstallerExe" `
    $uninstallerSrc $uninstallFilesSrc $i18nSrc $info $shortcutSrc
if ($LASTEXITCODE -ne 0) { throw 'Uninstaller compilation failed.' }

foreach ($file in 'Subwake.exe', 'app\SubwakeApp.exe', 'backend\subwake-backend.exe', 'Uninstall-Subwake.exe') {
    Invoke-SubwakeSign (Join-Path $stagingRoot $file) $signing
}

Write-Host '[5/6] Compressing installer payload...' -ForegroundColor Cyan
$payloadZip = Join-Path $buildWork 'payload.zip'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory(
    $stagingRoot,
    $payloadZip,
    [System.IO.Compression.CompressionLevel]::Optimal,
    $false
)

Write-Host '[6/6] Compiling Subwake-Setup.exe and embedding payload...' -ForegroundColor Cyan
$setupSrc = Join-Path $PSScriptRoot 'SubwakeSetup.cs'
$updateSrc = Join-Path $PSScriptRoot 'SubwakeUpdate.cs'
Write-SubwakeAssemblyInfo $info $Version $CompanyName 'Subwake Setup'
$stagedSetup = Join-Path $buildWork 'Subwake-Setup.exe'
$finalSetup = Join-Path $OutputDir 'Subwake-Setup.exe'

& $csc /nologo /codepage:65001 /target:winexe /platform:x64 /optimize+ `
    "/reference:$refPresFramework" `
    "/reference:$refPresCore" `
    "/reference:$refWinBase" `
    /reference:System.Xaml.dll `
    /reference:System.Drawing.dll `
    /reference:System.Windows.Forms.dll `
    /reference:System.Web.Extensions.dll `
    /reference:System.IO.Compression.dll `
    /reference:System.IO.Compression.FileSystem.dll `
    "/win32icon:$iconPath" `
    "/resource:$payloadZip,Subwake.Payload.zip" `
    "/out:$stagedSetup" `
    $setupSrc $updateSrc $uninstallFilesSrc $i18nSrc $info $shortcutSrc (Join-Path $PSScriptRoot 'SubwakeStorage.cs') (Join-Path $PSScriptRoot 'SubwakePinnedPath.cs')
if ($LASTEXITCODE -ne 0) { throw 'SubwakeSetup.cs compilation failed.' }

Invoke-SubwakeSign $stagedSetup $signing

if (Test-Path -LiteralPath $finalSetup) {
    [IO.File]::Replace($stagedSetup, $finalSetup, (Join-Path $buildWork 'previous-setup.exe'))
} else {
    [IO.File]::Move($stagedSetup, $finalSetup)
}
# A scanner or Explorer can hold a staged executable briefly after the build.
for ($attempt = 0; $attempt -lt 6; $attempt++) {
    if (!(Test-Path -LiteralPath $buildWork)) { break }
    $resolvedWork = Get-Item -LiteralPath $buildWork
    if ($resolvedWork.Parent.FullName -ne $OutputDir -or ($resolvedWork.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Unexpected installer build directory.'
    }
    try {
        Remove-Item -LiteralPath $resolvedWork.FullName -Recurse -Force -ErrorAction Stop
        break
    } catch {
        if ($attempt -eq 5) { throw }
        Start-Sleep -Milliseconds 500
    }
}

$finalInfo = Get-Item $finalSetup
$sizeMb = [Math]::Round($finalInfo.Length / 1MB, 2)
Write-Host "Built installer successfully: $finalSetup ($sizeMb MB)" -ForegroundColor Green
