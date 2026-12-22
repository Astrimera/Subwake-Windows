# Windows stores a numeric file version separately from the semantic product version.
function Write-SubwakeAssemblyInfo {
    param([string]$Path, [string]$Version, [string]$CompanyName, [string]$Title)
    $numeric = ($Version -split '[-+]', 2)[0]
    if ($numeric -notmatch '\A[0-9]+\.[0-9]+\.[0-9]+\z' -or
        ($numeric.Split('.') | Where-Object { [double]$_ -gt 65534 })) {
        throw 'Windows assembly version components must be in the range 0..65534.'
    }
    if ($Version -notmatch '\A[0-9A-Za-z.+-]+\z' -or [string]::IsNullOrWhiteSpace($CompanyName) -or
        $CompanyName -match '[\x00-\x1f]' -or $Title -notmatch '\A[A-Za-z ]+\z') {
        throw 'Invalid Windows version metadata.'
    }
    $company = $CompanyName.Replace('"', '""')
    $source = @"
using System.Reflection;
[assembly: AssemblyTitle("$Title")]
[assembly: AssemblyProduct("Subwake")]
[assembly: AssemblyCompany(@"$company")]
[assembly: AssemblyVersion("$numeric.0")]
[assembly: AssemblyFileVersion("$Version")]
[assembly: AssemblyInformationalVersion("$Version")]
"@
    [IO.File]::WriteAllText($Path, $source, [Text.UTF8Encoding]::new($true))
}
