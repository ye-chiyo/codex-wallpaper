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
$shell = New-Object -ComObject Shell.Application
function Assert-Shortcut($path) {
    if (!(Test-Path -LiteralPath $path)) { throw "Missing shortcut: $path" }
    $folder = $shell.NameSpace((Split-Path -Parent $path))
    $actual = $folder.ParseName((Split-Path -Leaf $path)).GetLink.Path
    Write-Host "Shortcut $path -> $actual"
    if (!$actual -or !(Test-Path -LiteralPath $actual)) { throw "Broken shortcut: $path" }
    # Windows can expose an 8.3 path for a non-ASCII target on an English desktop.
    & node.exe -e "const real=require('node:fs').realpathSync.native; if(real(process.argv[1]).toLowerCase()!==real(process.argv[2]).toLowerCase())process.exit(1)" $actual $entry
    if ($LASTEXITCODE) { throw "Expected target: $entry" }
}
function Invoke-Setup($exe, $options) {
    $log = Join-Path $env:RUNNER_TEMP 'setup.log'
    $process = Start-Process -FilePath $exe -WindowStyle Hidden -ArgumentList "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /LOG=""$log"" $options" -PassThru -Wait
    Select-String -LiteralPath $log -Pattern 'shortcut|\.lnk|error:|Exception message' | ForEach-Object { Write-Host $_.Line }
    if ($process.ExitCode) { throw "$exe failed: $($process.ExitCode)" }
}
foreach ($path in $target,$startup,$menu,$desktop) {
    if (Test-Path -LiteralPath $path) { throw "Unexpected existing entry: $path" }
}
Invoke-Setup $setup "/DIR=""$target"" /LANG=chinese"
if (Test-Path -LiteralPath $startup) { throw 'Login startup must be opt-in.' }
Assert-Shortcut $menu
Assert-Shortcut $desktop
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
Assert-Shortcut $startup
Invoke-Setup "$target\unins000.exe" ''
foreach ($path in $entry,$startup,$menu,$desktop) {
    if (Test-Path -LiteralPath $path) { throw "Uninstall left $path" }
}
