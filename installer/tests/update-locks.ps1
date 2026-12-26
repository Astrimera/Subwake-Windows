# Exercise the actual component swap without launching an installer or touching the registry.
param([Parameter(Mandatory=$true)][string]$SetupPath)
$ErrorActionPreference = 'Stop'
$assembly = [Reflection.Assembly]::LoadFrom((Resolve-Path -LiteralPath $SetupPath).Path)
$replace = $assembly.GetType('SubwakeUpdate', $true).GetMethod('ReplaceComponents',
    [Reflection.BindingFlags]'Static,NonPublic')
$base = (Get-Item -LiteralPath ([IO.Path]::GetTempPath())).FullName.TrimEnd('\')
$name = 'subwake-swap-test-' + [guid]::NewGuid().ToString('N')
$root = Join-Path $base $name
$files = 'app\resources\index.html','backend\core.exe','assets\logo.png',
    'Subwake.exe','Uninstall-Subwake.exe','install-config.json'
Add-Type -TypeDefinition @'
using System.IO;
using System.Threading;
public static class SwapLock {
    public static Thread Hold(string path, int milliseconds) {
        FileStream file = File.OpenRead(path);
        var thread = new Thread(() => { using (file) Thread.Sleep(milliseconds); });
        thread.IsBackground = true;
        thread.Start();
        return thread;
    }
}
'@

function Test-ComponentSwap([string]$case, [string]$relativePath, [bool]$permanent) {
    $install = Join-Path $root $case
    $incoming = Join-Path $install '.subwake-update-test\incoming'
    $previous = Join-Path $install '.subwake-update-test\previous'
    [void][IO.Directory]::CreateDirectory($previous)
    foreach ($file in $files) {
        foreach ($dir in $install, $incoming) {
            $path = Join-Path $dir $file
            [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
            [IO.File]::WriteAllText($path, $dir)
        }
    }
    $argsForSwap = [object[]]@([string]$install, [string]$incoming, [string]$previous, $false)
    $lockPath = Join-Path $install $relativePath
    $lock = $null
    $thread = $null
    try {
        if ($permanent) { $lock = [IO.File]::OpenRead($lockPath) }
        else { $thread = [SwapLock]::Hold($lockPath, 850) }
        $timer = [Diagnostics.Stopwatch]::StartNew()
        $failure = $null
        try { $replace.Invoke($null, $argsForSwap) }
        catch { $failure = $_.Exception.GetBaseException() }
        $timer.Stop()
        if ($argsForSwap[3]) { throw "$case required a manual rollback" }
        if ($permanent) {
            if (!$failure -or (($failure.HResult -band 65535) -notin 5,32,33)) {
                throw "Expected a sharing failure but got $failure"
            }
            if ($timer.Elapsed.TotalSeconds -gt 12) { throw 'Unbounded retry' }
        } elseif ($failure) {
            Write-Output "$case HResult $($failure.HResult) Win32 $($failure.HResult -band 65535)"
            throw $failure
        }
        elseif ($timer.ElapsedMilliseconds -lt 700) { throw "Test did not block $case" }
        foreach ($file in $files) {
            $expected = if ($permanent) { $install } else { $incoming }
            if ([IO.File]::ReadAllText((Join-Path $install $file)) -ne $expected) {
                throw "$case left a mixed installation for $file"
            }
            $other = if ($permanent) { $incoming } else { $previous }
            $content = if ($permanent) { $incoming } else { $install }
            if ([IO.File]::ReadAllText((Join-Path $other $file)) -ne $content) {
                throw "$case lost staged or original component $file"
            }
        }
        Write-Output "PASS $case after $($timer.ElapsedMilliseconds) ms"
    } finally {
        if ($lock) { $lock.Dispose() }
        if ($thread) { $thread.Join() }
    }
}

function Test-ManualInstall([bool]$permanent) {
    $target = Join-Path $root "manual $permanent"
    [void][IO.Directory]::CreateDirectory($target)
    $zip = [IO.MemoryStream]::new()
    $lock = $null
    $thread = $null
    try {
        $archive = [IO.Compression.ZipArchive]::new($zip, [IO.Compression.ZipArchiveMode]::Create, $true)
        try {
            foreach ($name in 'first.txt','last.txt') {
                [IO.File]::WriteAllText((Join-Path $target $name), 'old')
                $writer = [IO.StreamWriter]::new($archive.CreateEntry($name).Open())
                try { $writer.Write('new') } finally { $writer.Dispose() }
            }
        } finally { $archive.Dispose() }
        $zip.Position = 0
        $extract = $assembly.GetType('InstallEngine', $true).GetMethod('ExtractZipSafely',
            [Reflection.BindingFlags]'Static,NonPublic')
        $progress = [Action[int,string]]{ param($pct,$step) }
        $lockPath = Join-Path $target 'last.txt'
        if ($permanent) { $lock = [IO.File]::OpenRead($lockPath) }
        else { $thread = [SwapLock]::Hold($lockPath, 850) }
        $failure = $null
        try { [void]$extract.Invoke($null, [object[]]@($zip, [string]$target, $progress)) }
        catch { $failure = $_.Exception.GetBaseException() }
        if (!$permanent -and $failure) { throw $failure }
        if ($permanent -and (!$failure -or (($failure.HResult -band 65535) -notin 5,32,33))) {
            throw "Manual upgrade did not surface a lock failure: $failure"
        }
        $expected = if ($permanent) { 'old' } else { 'new' }
        foreach ($name in 'first.txt','last.txt') {
            if ([IO.File]::ReadAllText((Join-Path $target $name)) -ne $expected) {
                throw "Manual install left inconsistent $name"
            }
        }
        Write-Output "PASS manual installer retained $expected files"
    } finally {
        if ($lock) { $lock.Dispose() }
        if ($thread) { $thread.Join() }
        $zip.Dispose()
    }
}

try {
    [void](New-Item -ItemType Directory -Path $root)
    Test-ComponentSwap 'incoming-directory' '.subwake-update-test\incoming\app\resources\index.html' $false
    Test-ComponentSwap 'installed-directory' 'backend\core.exe' $false
    Test-ComponentSwap 'incoming-file' '.subwake-update-test\incoming\Subwake.exe' $false
    Test-ComponentSwap 'busy-rollback' '.subwake-update-test\incoming\install-config.json' $true
    Add-Type -AssemblyName System.IO.Compression
    Test-ManualInstall $false
    Test-ManualInstall $true
} finally {
    if (Test-Path -LiteralPath $root) {
        $created = Get-Item -LiteralPath $root -Force
        if ($created.Parent.FullName.TrimEnd('\') -ne $base -or $created.Name -ne $name -or
            ($created.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unexpected test path' }
        Remove-Item -LiteralPath $created.FullName -Recurse -Force
    }
}
