# Windows PowerShell x64. Exercise the real updater with disposable processes
# and a temporary installation. Never launch the installed desktop or backend.
param([Parameter(Mandatory=$true)][string]$SetupPath)
$ErrorActionPreference = 'Stop'
$setup = (Get-Item -LiteralPath $SetupPath).FullName
$version = [Diagnostics.FileVersionInfo]::GetVersionInfo($setup).ProductVersion
$base = (Get-Item -LiteralPath ([IO.Path]::GetTempPath())).FullName.TrimEnd('\')
$name = 'subwake-update-test-' + [guid]::NewGuid().ToString('N')
$root = Join-Path $base $name
$install = Join-Path $root 'install'
$data = Join-Path $root 'data'
$desktop = Join-Path $install 'app\SubwakeApp.exe'
$ready = Join-Path $root 'update.ready'
$config = Join-Path $install 'install-config.json'
$log = Join-Path $root 'update.log'

function Start-TestUpdate {
    $arguments = @('--silent', '--no-launch', '--apply-update', $primary.Id,
        '--install-dir', ('"' + $install + '"'), '--data-dir', ('"' + $data + '"'),
        '--update-version', $version, '--update-ready', ('"' + $ready + '"'),
        '--log', ('"' + $log + '"'))
    Start-Process -FilePath $setup -ArgumentList $arguments -WorkingDirectory $root -WindowStyle Hidden -PassThru
}

try {
    [void](New-Item -ItemType Directory -Path $root)
    [void](New-Item -ItemType Directory -Path "$install\app", $data)
    # A hidden process with a same-executable child models the main and renderer
    # pair without reading any actual Electron profile or making network calls.
    Add-Type -OutputType WindowsApplication -OutputAssembly "$root\SubwakeApp.exe" -TypeDefinition @'
using System.Diagnostics;
using System.IO;
using System.Threading;
class UpdateTestDesktop {
    static void Main(string[] args) {
        Process child = null;
        if (args[0] == "primary")
            child = Process.Start(Process.GetCurrentProcess().MainModule.FileName, "renderer");
        File.WriteAllText(args[0] + ".started", "");
        string stop = args[0] == "renderer" ? "primary.stop" : args[0] + ".stop";
        for (int i = 0; i < 2400 && !File.Exists(stop); i++) Thread.Sleep(50);
        if (child != null) child.WaitForExit(5000);
    }
}
'@
    Copy-Item -LiteralPath "$root\SubwakeApp.exe" -Destination $desktop
    [IO.File]::WriteAllText("$install\Subwake.exe", 'old')
    [IO.File]::WriteAllText("$data\.subwake-owned-data", 'preserve')
    $settings = @{app='Subwake'; version='0.0.1'; language='en-US'; data_dir=$data; coordinator_name='Test'}
    [IO.File]::WriteAllText($config, ($settings | ConvertTo-Json))
    $primary = Start-Process -FilePath $desktop -ArgumentList primary -WorkingDirectory $root -WindowStyle Hidden -PassThru
    $other = Start-Process -FilePath $desktop -ArgumentList other -WorkingDirectory $root -WindowStyle Hidden -PassThru
    $deadline = [DateTime]::UtcNow.AddSeconds(10)
    while (!(Test-Path "$root\renderer.started") -or !(Test-Path "$root\other.started")) {
        if ([DateTime]::UtcNow -gt $deadline) { throw 'Test desktops did not start' }
        Start-Sleep -Milliseconds 100
    }
    $update = Start-TestUpdate
    if (!$update.WaitForExit(30000) -or $update.ExitCode -ne 32 -or
        $primary.HasExited -or $other.HasExited -or (Test-Path $ready)) {
        throw 'The extra desktop must block the update before shutdown'
    }
    [IO.File]::WriteAllText("$root\other.stop", '')
    if (!$other.WaitForExit(5000)) { throw 'Extra desktop did not exit' }
    $update = Start-TestUpdate
    $deadline = [DateTime]::UtcNow.AddSeconds(60)
    while (!(Test-Path $ready)) {
        if ($update.HasExited -or [DateTime]::UtcNow -gt $deadline) { throw 'Retry did not reach handoff' }
        Start-Sleep -Milliseconds 100
    }
    [IO.File]::WriteAllText("$root\primary.stop", '')
    if (!$update.WaitForExit(30000) -or $update.ExitCode -ne 0) { throw 'Retry failed' }
    $saved = Get-Content -LiteralPath $config -Raw | ConvertFrom-Json
    if ($saved.version -ne $version -or $saved.data_dir -ne $data -or $saved.coordinator_name -ne 'Test' -or
        [IO.File]::ReadAllText("$data\.subwake-owned-data") -ne 'preserve' -or !(Test-Path "$install\app\resources\app\electron\main.cjs")) {
        throw 'Upgrade did not install the payload and preserve settings and data'
    }
    Write-Output "PASS blocked duplicate desktop, accepted renderer and upgraded to $version on retry"
} catch {
    if (Test-Path -LiteralPath $log) { Get-Content -LiteralPath $log -Tail 4 }
    throw
} finally {
    if (Test-Path -LiteralPath $root) {
        $created = Get-Item -LiteralPath $root -Force
        if ($created.Parent.FullName.TrimEnd('\') -ne $base -or $created.Name -ne $name -or
            ($created.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unexpected test path' }
        foreach ($signal in @('update.ready.cancel','other.stop','primary.stop')) {
            [IO.File]::WriteAllText((Join-Path $root $signal), '')
        }
        foreach ($child in @($update,$other,$primary)) {
            if ($child -and !$child.WaitForExit(10000)) { throw 'Test process still running' }
        }
        Remove-Item -LiteralPath $created.FullName -Recurse -Force
    }
}
