# Installed-product tests must only run on a disposable, hosted Windows runner.
$ErrorActionPreference = 'Stop'
$version = (Get-Content "$PSScriptRoot\..\package.json" -Raw | ConvertFrom-Json).version
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Use a GitHub-hosted runner for installation and uninstall.'
}
$setup = (Get-Item "$PSScriptRoot\..\.build\CodexWallpaper-$version-x64.exe").FullName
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
# Force a blocked upgrade failure with content distinguishable from the new payload.
$client = "$target\launcher\client-runtime.mjs"
Add-Content -LiteralPath $client -Value '// previous release' -Encoding UTF8
$before = (Get-FileHash $client).Hash
$guard = [IO.File]::Open("$target\node_modules\webwallgl\webwallgl.global.min.js",'Open','Read','None')
try {
    $failed = Start-Process -FilePath $setup -WindowStyle Hidden -ArgumentList '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART' -PassThru -Wait
    if (!$failed.ExitCode) { throw 'An upgrade with a locked payload must stop.' }
} finally { $guard.Dispose() }
if ((Get-FileHash $client).Hash -ne $before) { throw 'Upgrade damaged the previous release.' }
& "$PSScriptRoot\verify-runtime.ps1" -Launcher "$target\launcher"
Invoke-Setup $setup '/LANG=english'
if ($shell.CreateShortcut($startup).TargetPath -ne $entry) { throw 'Upgrade lost startup preference.' }
Invoke-Setup "$target\unins000.exe" ''
foreach ($path in $entry,$startup,$menu,$desktop) {
    if (Test-Path -LiteralPath $path) { throw "Uninstall left $path" }
}
