# Installed-product tests must only run on a disposable, hosted Windows runner.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Use a GitHub-hosted runner for installation and uninstall.'
}
$setup = (Get-Item "$PSScriptRoot\..\.build\CodexWallpaper-1.1.0-x64.exe").FullName
$target = Join-Path $env:RUNNER_TEMP ('Wallpaper ' + [char]0x58C1 + [char]0x7EB8)
$entry = "$target\launcher\CodexWallpaper.exe"
$startup = Join-Path ([Environment]::GetFolderPath('Startup')) 'Codex Wallpaper.lnk'
$menu = Join-Path ([Environment]::GetFolderPath('Programs')) 'Codex Wallpaper.lnk'
$desktop = Join-Path ([Environment]::GetFolderPath('DesktopDirectory')) 'Codex Wallpaper.lnk'
$shell = New-Object -ComObject WScript.Shell
function Invoke-Setup($exe, $options) {
    $process = Start-Process -FilePath $exe -WindowStyle Hidden -ArgumentList "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART $options" -PassThru -Wait
    if ($process.ExitCode) { throw "$exe failed: $($process.ExitCode)" }
}
foreach ($path in $target,$startup,$menu,$desktop) {
    if (Test-Path -LiteralPath $path) { throw "Unexpected existing entry: $path" }
}
Invoke-Setup $setup "/DIR=""$target"" /LANG=chinese"
if (Test-Path -LiteralPath $startup) { throw 'Login startup must be opt-in.' }
foreach ($path in $menu,$desktop) {
    if ($shell.CreateShortcut($path).TargetPath -ne $entry) { throw "Broken shortcut: $path" }
}
& "$PSScriptRoot\verify-runtime.ps1" -Launcher "$target\launcher"
Invoke-Setup $setup '/LANG=japanese /TASKS=desktop,menu,startup'
Invoke-Setup $setup '/LANG=english'
if ($shell.CreateShortcut($startup).TargetPath -ne $entry) { throw 'Upgrade lost startup preference.' }
Invoke-Setup "$target\unins000.exe" ''
foreach ($path in $entry,$startup,$menu,$desktop) {
    if (Test-Path -LiteralPath $path) { throw "Uninstall left $path" }
}
