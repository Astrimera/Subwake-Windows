# Windows PowerShell -STA. Exercises CLI parsing and the WPF wizard without installing,
# registering shortcuts, stopping processes, or changing the user's existing profiles.
param(
    [Parameter(Mandatory=$true)][string]$SetupPath,
    [string]$ProofDirectory
)
$ErrorActionPreference = 'Stop'
if ([Threading.Thread]::CurrentThread.ApartmentState -ne 'STA') { throw 'Use powershell.exe -STA' }
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase
$assembly = [Reflection.Assembly]::LoadFrom((Resolve-Path -LiteralPath $SetupPath).Path)
$program = $assembly.GetType("SubwakeSetupProgram", $true)
$windowType = $assembly.GetType("SetupWizardWindow", $true)
$parser = $program.GetMethod("TryParseArgs", [Reflection.BindingFlags]'Static,NonPublic')
$private = [Reflection.BindingFlags]'Instance,NonPublic'

function Read-SetupOptions ([string[]]$Arguments) {
    $values = [object[]]::new(3)
    $values[0] = $Arguments
    if (-not $parser.Invoke($null, $values)) { throw $values[2] }
    return $values[1]
}

function Assert-SetupValue ($Actual, $Expected, [string]$Field) {
    if ($Actual -ne $Expected) { throw "Incorrect setup value for $Field" }
}

$base = (Get-Item -LiteralPath ([IO.Path]::GetTempPath())).FullName.TrimEnd('\')
$name = 'subwake-wizard-test-' + [Guid]::NewGuid().ToString('N')
$root = Join-Path $base $name
$folder = Join-Path $root 'custom app'
$data = Join-Path $root 'existing data'
$alternate = Join-Path $root 'other'
$wizard = $null
try {
    [void](New-Item -ItemType Directory -Path $folder, $data)
    $config = Join-Path $folder 'install-config.json'
    $profile = Join-Path $data 'coordinator-profile.json'
    $db = Join-Path $data 'subwake.sqlite3'
    $encoding = [Text.UTF8Encoding]::new($false)
    [IO.File]::WriteAllText($config, (@{app='Subwake';version='0.3.0';install_dir=$folder;data_dir=$data;
        language='zh-CN';coordinator_name='Old name';configured_at=100} | ConvertTo-Json), $encoding)
    [IO.File]::WriteAllText($profile, (@{name='Current name';configured_at=200} | ConvertTo-Json), $encoding)
    [IO.File]::WriteAllText($db, "synthetic database marker", $encoding)
    $before = (Get-FileHash -LiteralPath $config,$profile,$db).Hash -join ','
    $opts = Read-SetupOptions @('--install-dir', $folder)
    Assert-SetupValue $opts.InstallDir $folder 'install path'
    Assert-SetupValue $opts.DataDir $data 'database location'
    Assert-SetupValue $opts.Language 'zh-CN' 'language'
    Assert-SetupValue $opts.CoordinatorName 'Current name' 'newer profile name'
    $override = Read-SetupOptions @('--silent', "--install-dir=$folder", '--lang=en-US', '--no-shortcuts',
        '--name', 'Explicit', '--data-dir', $alternate, '--autostart', '--no-launch')
    Assert-SetupValue $override.Language 'en-US' 'explicit language'
    Assert-SetupValue $override.DataDir $alternate 'explicit data'
    Assert-SetupValue $override.CoordinatorName 'Explicit' 'explicit name'
    Assert-SetupValue $override.LaunchAtStartup $true 'explicit autostart'
    Assert-SetupValue $override.CreateDesktopShortcut $false 'shortcut choice'
    Assert-SetupValue $override.CreateStartMenuShortcut $false 'start menu choice'
    Assert-SetupValue $override.LaunchAfterInstall $false 'explicit launch'
    $opts = Read-SetupOptions @('--install-dir', $alternate, '--no-autostart')
    $wizard = [Activator]::CreateInstance($windowType, [object[]]@($opts))
    $windowType.GetMethod('ApplyPickedInstallation', $private).Invoke($wizard, [object[]]@([string]$folder))
    $windowType.GetMethod('SetAdvancedOpen', $private).Invoke($wizard, [object[]]@($true))
    Assert-SetupValue $opts.InstallDir $folder 'nonstandard directory name'
    Assert-SetupValue $opts.LaunchAtStartup $false 'preserved startup choice'
    Assert-SetupValue $wizard.Window.FindName('TxtDataDir').Text $data 'displayed data path'
    Assert-SetupValue $wizard.Window.FindName('TxtCoordName').Text 'Current name' 'displayed name'
    Assert-SetupValue $wizard.Window.FindName('BadgeLegacyData').Visibility 'Visible' 'existing database indicator'
    $button = $wizard.Window.FindName('BtnRestoreData')
    Assert-SetupValue $button.Visibility 'Collapsed' 'initial restore action'
    $opts.DataExplicit = $true
    $opts.DataDir = $alternate
    $windowType.GetMethod('UpdateDataLocation', $private).Invoke($wizard, $null)
    Assert-SetupValue $button.Visibility 'Visible' 'changed data path'
    if ($ProofDirectory) {
        [void](New-Item -ItemType Directory -Path $ProofDirectory -Force)
        $save = $windowType.GetMethod('SaveWindowPng', $private)
        $save.Invoke($wizard, [object[]]@([string](Join-Path $ProofDirectory 'changed.png')))
    }
    $button.RaiseEvent([System.Windows.RoutedEventArgs]::new([System.Windows.Controls.Button]::ClickEvent))
    Assert-SetupValue $opts.DataDir $data 'restored path'
    Assert-SetupValue $button.Visibility 'Collapsed' 'completed restore'
    if ($ProofDirectory) {
        $save.Invoke($wizard, [object[]]@([string](Join-Path $ProofDirectory 'restored.png')))
    }
    $next = $wizard.Window.FindName('BtnInstall')
    $choice = $wizard.Window.FindName('ChkCodex')
    $next.RaiseEvent([System.Windows.RoutedEventArgs]::new([System.Windows.Controls.Button]::ClickEvent))
    Assert-SetupValue $wizard.Window.FindName('PageCodex').Visibility 'Visible' 'consent page'
    Assert-SetupValue $choice.IsChecked $false 'no grant on upgrade'
    if ($ProofDirectory) {
        $save.Invoke($wizard, [object[]]@([string](Join-Path $ProofDirectory 'consent.png')))
    }
    $choice.IsChecked = $true
    $wizard.Window.FindName('BtnConsentBack').RaiseEvent([System.Windows.RoutedEventArgs]::new([System.Windows.Controls.Button]::ClickEvent))
    $next.RaiseEvent([System.Windows.RoutedEventArgs]::new([System.Windows.Controls.Button]::ClickEvent))
    Assert-SetupValue $choice.IsChecked $true 'back and next preserve selection'
    $wizard.Window.Close()
    $wizard = $null
    Assert-SetupValue ((Get-FileHash -LiteralPath $config,$profile,$db).Hash -join ',') $before 'cancel preserves files'
    $writer = $assembly.GetType('InstallEngine', $true).GetMethod('WriteInstallAndCoordinatorConfigs', [Reflection.BindingFlags]'Static,NonPublic')
    $writer.Invoke($null, [object[]]@([string]$folder,[string]$data,'Current name','zh-CN',[long]300,[long]250))
    $silent = @('--silent', '--install-dir', $folder)
    Assert-SetupValue (Read-SetupOptions $silent).CodexConsentAt 250 'same installation remembers grant'
    Assert-SetupValue (Read-SetupOptions ($silent + @('--data-dir', $alternate))).CodexConsentAt 0 'data path change'
    $saved = Get-Content -LiteralPath $config -Raw | ConvertFrom-Json
    $saved.codex_consent_at = 301
    [IO.File]::WriteAllText($config, ($saved | ConvertTo-Json), $encoding)
    Assert-SetupValue (Read-SetupOptions $silent).CodexConsentAt 0 'invalid grant timestamp'
    $saved.codex_consent_at = 250
    $saved.codex_consent = 'unknown-version'
    [IO.File]::WriteAllText($config, ($saved | ConvertTo-Json), $encoding)
    Assert-SetupValue (Read-SetupOptions $silent).CodexConsentAt 0 'unknown grant version'
    $writer.Invoke($null, [object[]]@([string]$folder,[string]$data,'Current name','zh-CN',[long]400,[long]0))
    Assert-SetupValue (Read-SetupOptions $silent).CodexConsentAt 0 'opt out'
    Write-Output 'PASS voluntary session routing, upgrade, cancellation, path change and opt out'
    Write-Output 'PASS setup parsing, custom directory selection, language, name, database detection, restore, overrides and cancel'
} finally {
    if ($null -ne $wizard) { $wizard.Window.Close() }
    if (Test-Path -LiteralPath $root) {
        $created = Get-Item -LiteralPath $root -Force
        if ($created.Parent.FullName.TrimEnd('\') -ne $base -or $created.Name -ne $name -or
            ($created.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unexpected wizard test path' }
        Remove-Item -LiteralPath $created.FullName -Recurse -Force
    }
}
