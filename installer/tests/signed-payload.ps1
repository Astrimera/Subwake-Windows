#Requires -Version 7.2
# Exercise a real PE certificate table without installing a root certificate,
# accessing a release key or modifying the input installer.
param([Parameter(Mandatory=$true)][string]$SetupPath)
$ErrorActionPreference = 'Stop'
$source = (Resolve-Path -LiteralPath $SetupPath).Path
$dest = Join-Path ([IO.Path]::GetTempPath()) ('Subwake-sign-test-' + [Guid]::NewGuid().ToString('N') + '.exe')
$rsa = [Security.Cryptography.RSA]::Create(2048)
try {
    [IO.File]::Copy($source, $dest, $false)
    $req = [Security.Cryptography.X509Certificates.CertificateRequest]::new(
        'CN=Disposable Packaging Fixture', $rsa, [Security.Cryptography.HashAlgorithmName]::SHA256,
        [Security.Cryptography.RSASignaturePadding]::Pkcs1)
    $uses = [Security.Cryptography.OidCollection]::new()
    [void]$uses.Add([Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.3'))
    $req.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($uses,$true))
    $temp = $req.CreateSelfSigned([DateTimeOffset]::Now.AddMinutes(-5), [DateTimeOffset]::Now.AddHours(1))
    # WinTrust needs a named key container. The import is temporary and not added to My or Root.
    $cert = [Security.Cryptography.X509Certificates.X509Certificate2]::new($temp.Export('Pfx'))
    $result = Set-AuthenticodeSignature -FilePath $dest -Certificate $cert -HashAlgorithm SHA256
    $signature = Get-AuthenticodeSignature -LiteralPath $dest
    if ($signature.SignerCertificate.Thumbprint -ne $cert.Thumbprint -or $signature.Status -eq 'HashMismatch') {
        throw "Failed to sign the test copy. $($result.StatusMessage)"
    }
    # The disposable issuer is deliberately untrusted. Only test extraction here.
    powershell.exe -STA -NoProfile -File (Join-Path $PSScriptRoot 'bundled-tools.ps1') -SetupPath $dest
    if ($LASTEXITCODE -ne 0) { throw 'Signed installer extraction failed.' }
    Write-Output 'PASS payload extraction after Authenticode signing with a disposable test certificate'
} finally {
    if ($cert) { $cert.Dispose() }
    if ($temp) { $temp.Dispose() }
    $rsa.Dispose()
    if ([IO.File]::Exists($dest)) { [IO.File]::Delete($dest) }
}
