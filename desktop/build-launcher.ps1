$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$source = Join-Path $PSScriptRoot 'Launcher.cs'
$output = Join-Path $projectRoot 'CodeY.exe'
$icon = Join-Path $PSScriptRoot 'assets\codey.ico'

$coordinatorSource = Join-Path $PSScriptRoot 'CoordinatorService.cs'
$pythonRuntimeSource = Join-Path $PSScriptRoot 'PythonRuntime.cs'
& $compiler /nologo /target:winexe /platform:x64 /optimize+ /reference:System.Windows.Forms.dll /reference:System.Web.Extensions.dll "/win32icon:$icon" "/out:$output" $source $coordinatorSource $pythonRuntimeSource
if ($LASTEXITCODE -ne 0) {
    throw 'CodeY launcher compilation failed.'
}
$backendSource = Join-Path $PSScriptRoot 'Backend.cs'
$backendOutput = Join-Path $PSScriptRoot 'CodeYBackend.exe'
& $compiler /nologo /target:exe /platform:x64 /optimize+ "/win32icon:$icon" "/out:$backendOutput" $backendSource $pythonRuntimeSource
if ($LASTEXITCODE -ne 0) { throw 'CodeY backend bridge compilation failed.' }
