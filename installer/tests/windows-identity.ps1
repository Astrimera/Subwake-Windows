# Windows PowerShell -STA. Use the actual setup and uninstall code against private
# folders and a disposable registry subtree. Never start the installed application.
param([Parameter(Mandatory=$true)][string]$SetupPath)
$ErrorActionPreference = 'Stop'
if ([Threading.Thread]::CurrentThread.ApartmentState -ne 'STA') { throw 'Use powershell.exe -STA' }
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, System.IO.Compression
$setup = (Resolve-Path -LiteralPath $SetupPath).Path
$base = (Get-Item -LiteralPath ([IO.Path]::GetTempPath())).FullName.TrimEnd('\')
$name = 'subwake-identity-' + [Guid]::NewGuid().ToString('N')
$root = Join-Path $base $name
$regPath = 'Software\' + $name
$flags = [Reflection.BindingFlags]'Static,NonPublic'
function Assert-Identity ($Actual, $Expected, [string]$Label) {
    if ($Actual -cne $Expected) { throw "$Label expected '$Expected', got '$Actual'" }
}
function Test-ExecutableInfo ($Path, $Title) {
    $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($Path)
    Assert-Identity $info.ProductName 'Subwake' "$Title product"
    Assert-Identity $info.FileDescription $Title "$Title description"
    Assert-Identity $info.OriginalFilename ([IO.Path]::GetFileName($Path)) "$Title filename"
    Assert-Identity $info.CompanyName $publisher "$Title company"
    Assert-Identity $info.FileVersion $version "$Title file version"
    Assert-Identity "$($info.FileMajorPart).$($info.FileMinorPart).$($info.FileBuildPart)" $numeric "$Title numeric version"
    Assert-Identity $info.ProductVersion $version "$Title product version"
}
[string]$install = Join-Path $root 'Install with spaces'
[string]$desktop = Join-Path $root 'Desktop'
[string]$programs = Join-Path $root 'Programs'
$menu = Join-Path $programs 'Subwake'
$launcher = Join-Path $install 'Subwake.exe'
$uninstall = Join-Path $install 'Uninstall-Subwake.exe'
$user = $null
try {
    foreach ($dir in $install,$desktop,$programs) { [void][IO.Directory]::CreateDirectory($dir) }
    $assembly = [Reflection.Assembly]::LoadFrom($setup)
    $engine = $assembly.GetType('InstallEngine', $true)
    $program = $assembly.GetType('SubwakeSetupProgram', $true)
    $version = $program.GetField('AppVersion', $flags).GetValue($null)
    $publisher = $program.GetField('Publisher', $flags).GetValue($null)
    $numeric = ($version -split '[-+]',2)[0]
    if (!$publisher -or !$numeric) { throw 'Missing release identity' }
    $progress = [Action[int,string]]{ param($pct,$step) }
    $zip = $engine.GetMethod('OpenEmbeddedPayload', $flags).Invoke($null, $null)
    try {
        $size = $engine.GetMethod('ExtractZipSafely', $flags).Invoke($null, [object[]]@($zip,$install,$progress))
    } finally { $zip.Dispose() }
    Test-ExecutableInfo $setup 'Subwake Setup'
    Test-ExecutableInfo $launcher 'Subwake'
    Test-ExecutableInfo (Join-Path $install 'app\SubwakeApp.exe') 'Subwake'
    Test-ExecutableInfo $uninstall 'Uninstall Subwake'
    $pkg = Get-Content -Raw -LiteralPath (Join-Path $install 'app\resources\app\package.json') | ConvertFrom-Json
    Assert-Identity $pkg.version $version 'Electron version'
    Assert-Identity $pkg.productName 'Subwake' 'Electron product'
    $ico = [IO.File]::ReadAllBytes((Join-Path $install 'assets\subwake.ico'))
    $sizes = @{}
    for ($i = 0; $i -lt [BitConverter]::ToUInt16($ico,4); $i++) {
        $at = 6 + $i * 16
        $width = if ($ico[$at]) { [int]$ico[$at] } else { 256 }
        $sizes[$width] = [BitConverter]::ToInt32($ico,$at+12)
    }
    foreach ($width in 16,24,32,48,64,128,256) {
        if (!$sizes.ContainsKey($width)) { throw "Missing $width px icon" }
    }
    Assert-Identity ([BitConverter]::ToString($ico,$sizes[256],8)) '89-50-4E-47-0D-0A-1A-0A' 'PNG icon'
    Write-Output "PASS $version metadata, publisher, filenames, Electron package and icon layers"

    $options = [Activator]::CreateInstance($assembly.GetType('InstallOptions', $true))
    $options.CreateDesktopShortcut = $true
    $options.CreateStartMenuShortcut = $true
    $engine.GetMethod('CreateShortcuts', $flags).Invoke($null, [object[]]@($options,$install,'QA',$desktop,$programs))
    $shell = New-Object -ComObject Shell.Application
    foreach ($dir in $desktop,$menu) {
        $folder = $shell.Namespace($dir)
        $item = $folder.ParseName('Subwake.lnk')
        Assert-Identity $item.ExtendedProperty('System.AppUserModel.ID') 'Subwake.Desktop' 'AppUserModelID before first launch'
        $link = $item.GetLink
        Assert-Identity $link.Path $launcher 'Shortcut target'
        Assert-Identity $link.WorkingDirectory $install 'Working directory'
    }
    $user = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($regPath)
    $runPath = $program.GetField('RunRegKey', $flags).GetValue($null)
    $run = $user.CreateSubKey($runPath)
    try {
        $otherLauncher = '"' + $root + '\Other\Subwake.exe"'
        $run.SetValue('Subwake',$otherLauncher)
        $apply = $engine.GetMethod('ApplyStartupPreference',$flags)
        $options.LaunchAtStartup = $false
        $apply.Invoke($null,[object[]]@($options,$install,$user))
        Assert-Identity $run.GetValue('Subwake') $otherLauncher 'Unrelated startup remains'
        $options.LaunchAtStartup = $true
        $apply.Invoke($null,[object[]]@($options,$install,$user))
        Assert-Identity $run.GetValue('Subwake') $otherLauncher 'Implicit upgrade retains other registration'
        $options.StartupExplicit = $true
        $apply.Invoke($null,[object[]]@($options,$install,$user))
        Assert-Identity $run.GetValue('Subwake') ('"'+$launcher+'"') 'Explicit opt in'
        $options.LaunchAtStartup = $false
        $apply.Invoke($null,[object[]]@($options,$install,$user))
        if ($null -ne $run.GetValue('Subwake')) { throw 'Own startup is still enabled' }
    } finally { $run.Dispose() }
    Write-Output 'PASS startup selection only modifies the chosen installation'

    $keyName = $program.GetField('UninstallRegKey', $flags).GetValue($null)
    $engine.GetMethod('RegisterWindowsUninstaller', $flags).Invoke($null, [object[]]@($user,$install,'QA',$size))
    $registration = $user.OpenSubKey($keyName)
    try {
        Assert-Identity $registration.GetValue('DisplayName') 'Subwake' 'Display name'
        Assert-Identity $registration.GetValue('DisplayVersion') $version 'Display version'
        Assert-Identity $registration.GetValue('DisplayIcon') "$launcher,0" 'Display icon'
        Assert-Identity $registration.GetValue('Publisher') $publisher 'Publisher'
        Assert-Identity $registration.GetValue('EstimatedSize') ([int][Math]::Floor($size / 1024)) 'Estimated size'
    } finally { $registration.Dispose() }
    Write-Output 'PASS desktop, Start menu, pre-launch AppUserModelID and installed apps registration'

    $shortcuts = $assembly.GetType('SubwakeShortcut')
    $shortcuts.GetMethod('Create', $flags).Invoke($null,
        [object[]]@("$desktop\Subwake.lnk",[string]$launcher,$install,$null,'Legacy'))
    $shortcuts.GetMethod('UpgradeExisting', $flags).Invoke($null,[object[]]@($desktop,[string]$launcher))
    $updated = $shell.Namespace($desktop).ParseName('Subwake.lnk')
    Assert-Identity $updated.ExtendedProperty('System.AppUserModel.ID') 'Subwake.Desktop' 'Upgrade AppUserModelID'
    Write-Output 'PASS upgrade of an existing legacy desktop shortcut'

    [string]$other = Join-Path $menu 'other.lnk'
    $assembly.GetType('SubwakeShortcut').GetMethod('Create', $flags).Invoke($null,
        [object[]]@($other,"$env:WINDIR\System32\notepad.exe",$env:WINDIR,$null,'Other'))
    $remover = [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($uninstall))
    $files = $remover.GetType('SubwakeUninstallFiles',$true)
    $removeData = $files.GetMethod('RemoveData',$flags)
    $prepare = $files.GetMethod('PrepareDataDirectory',$flags)
    foreach ($owned in @($true,$false)) {
        [string]$data = Join-Path $root "data-$owned"
        if (!$owned) { [void][IO.Directory]::CreateDirectory($data) }
        $prepare.Invoke($null,[object[]]@($data))
        $snapshots = Join-Path $data 'snapshots'
        $logDir = Join-Path $data ('tool_outputs\' + [Guid]::NewGuid().ToString('N'))
        [void][IO.Directory]::CreateDirectory($snapshots)
        [void][IO.Directory]::CreateDirectory($logDir)
        $contents = [Text.Encoding]::UTF8.GetBytes('synthetic snapshot')
        $hash = [Security.Cryptography.SHA256]::Create()
        try { $id = [BitConverter]::ToString($hash.ComputeHash($contents)).Replace('-','').ToLowerInvariant() }
        finally { $hash.Dispose() }
        $blob = Join-Path $snapshots $id
        $log = Join-Path $logDir ([Guid]::NewGuid().ToString('N') + '.log')
        $terminal = Join-Path $logDir ('term-' + [Guid]::NewGuid().ToString('N') + '.log')
        $different = Join-Path $snapshots ('f' * 64)
        $personal = Join-Path $logDir 'personal.log'
        foreach ($entry in @($blob,$log,$terminal,$different,$personal)) { [IO.File]::WriteAllBytes($entry,$contents) }
        $retained = $removeData.Invoke($null,[object[]]@($data,$install))
        Assert-Identity $retained $true 'Report retained files'
        foreach ($entry in @($blob,$log,$terminal)) {
            Assert-Identity ([IO.File]::Exists($entry)) (!$owned) 'Only remove owned history files'
        }
        foreach ($entry in @($different,$personal)) {
            Assert-Identity ([IO.File]::Exists($entry)) $true 'Keep user files'
        }
    }
    Write-Output 'PASS owned snapshots and tool logs, unknown files and mixed directories'

    $manifest = $files.GetMethod('Manifest',$flags).Invoke($null,$null)
    $files.GetMethod('RemovePayload',$flags).Invoke($null,[object[]]@($install,"$root\data",$manifest))
    $remover.GetType('SubwakeUninstallerProgram',$true).GetMethod('RemoveShortcutsAndRegistry',$flags).Invoke(
        $null,[object[]]@($install,$user,$desktop,$programs))
    if ((Test-Path -LiteralPath $launcher) -or $user.OpenSubKey($keyName) -or
        (Test-Path -LiteralPath (Join-Path $desktop 'Subwake.lnk')) -or
        !(Test-Path -LiteralPath $other) -or @(Get-ChildItem -LiteralPath $menu -File).Count -ne 1) {
        throw 'Uninstall failed to clean only owned entries'
    }
    Write-Output 'PASS removal of installed files, registry and owned links, preservation of unrelated links'
} finally {
    if ($user) {
        $user.Dispose()
        [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($regPath,$false)
    }
    $created = Get-Item -LiteralPath $root -Force
    if ($created.Parent.FullName -ne $base -or $created.Name -ne $name -or
        ($created.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unexpected test path' }
    Remove-Item -LiteralPath $created.FullName -Recurse -Force
}
