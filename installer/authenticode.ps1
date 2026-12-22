# Authenticode signs the Windows executables. The release feed's detached
# signature must be generated separately, after the final setup has been signed.
function Get-SubwakeSignTool {
    param([string]$Path)
    if ($Path) { return (Resolve-Path -LiteralPath $Path -ErrorAction Stop).Path }
    $tool = Get-Command signtool.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($tool) { return $tool.Source }
    $kit = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
    $tool = Get-ChildItem -Path "$kit\*\x64\signtool.exe" -File -ErrorAction SilentlyContinue |
        Sort-Object { [version]$_.Directory.Parent.Name } -Descending | Select-Object -First 1
    if (!$tool) { throw 'Install Windows SDK Signing Tools or provide -SignToolPath.' }
    return $tool.FullName
}

function Invoke-SubwakeSign {
    param([string]$File, [hashtable]$Options)
    if (!$Options) { return }
    $tool = $Options.Tool
    $store = @()
    if ($Options.Machine) { $store += '/sm' }
    & $tool sign /fd SHA256 /tr $Options.Timestamp /td SHA256 /s My @store /sha1 $Options.Thumbprint $File
    if ($LASTEXITCODE -ne 0) { throw "Authenticode signing or timestamping failed for $File." }
    & $tool verify /pa /all /tw $File
    if ($LASTEXITCODE -ne 0) { throw "Authenticode verification failed for $File." }
    $signature = Get-AuthenticodeSignature -LiteralPath $File
    if ($signature.Status -ne 'Valid' -or !$signature.TimeStamperCertificate -or
        $signature.SignerCertificate.Thumbprint -ne $Options.Thumbprint) {
        throw "Unexpected publisher, invalid signature or missing timestamp on $File."
    }
}
