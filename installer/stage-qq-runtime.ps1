param(
    [Parameter(Mandatory)][string]$Destination,
    [Parameter(Mandatory)][string]$NodeRoot,
    [string]$SdkRoot
)

$ErrorActionPreference = 'Stop'
$nativeSources = Join-Path (Split-Path -Parent $PSScriptRoot) 'backend/src/qq_bridge/native'
$runtime = Get-Content -Raw -LiteralPath (Join-Path $nativeSources 'runtime.json') | ConvertFrom-Json
$dependencies = Get-Content -Raw -LiteralPath (Join-Path $nativeSources 'dependencies.json') | ConvertFrom-Json
if (-not $SdkRoot) {
    $SdkRoot = Join-Path $env:ProgramFiles "Tencent/QQNT/versions/$($runtime.qq_version)"
}

$sdkFiles = @([pscustomobject]@{
    name = 'wrapper.node'
    relative = 'resources/app/wrapper.node'
    sha256 = $runtime.wrapper_sha256
}) + @($dependencies)

function Copy-VerifiedRuntimeFile([string]$Source, [string]$Name, [string]$ExpectedHash) {
    if (-not (Test-Path -LiteralPath $Source -PathType Leaf)) {
        throw "Missing QQ runtime build input: $Source"
    }
    $output = Join-Path $Destination $Name
    Copy-Item -LiteralPath $Source -Destination $output
    if ((Get-FileHash -LiteralPath $output -Algorithm SHA256).Hash -ne $ExpectedHash) {
        throw "QQ runtime file does not match the pinned build: $Name"
    }
}

$nodeLicense = Join-Path $NodeRoot 'LICENSE'
if (-not (Test-Path -LiteralPath $nodeLicense -PathType Leaf)) {
    throw "Pass the extracted official Windows x64 Node.js $($runtime.node_version) archive as -QqNodeRoot (node.exe and LICENSE)."
}
[void](New-Item -ItemType Directory -Path $Destination)
foreach ($file in $sdkFiles) {
    Copy-VerifiedRuntimeFile (Join-Path $SdkRoot $file.relative) $file.name $file.sha256
}
Copy-VerifiedRuntimeFile (Join-Path $NodeRoot 'node.exe') 'node.exe' $runtime.node_sha256
Copy-Item -LiteralPath $nodeLicense -Destination (Join-Path $Destination 'NODE-LICENSE.txt')
