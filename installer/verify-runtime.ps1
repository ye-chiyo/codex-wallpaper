param([Parameter(Mandatory)][string]$Launcher)
$ErrorActionPreference = 'Stop'
$originalPath = $env:Path
$originalLocal = $env:LOCALAPPDATA
$originalTemp = $env:TEMP
$originalTmp = $env:TMP
$folder = Join-Path $originalTemp ('wallpaper-check-' + [guid]::NewGuid().ToString('N'))
$cache = Join-Path $folder 'CodexWallpaper\P0b'
[void][IO.Directory]::CreateDirectory($cache)
try {
    $env:LOCALAPPDATA = $env:TEMP = $env:TMP = $folder
    Copy-Item -LiteralPath "$env:SystemRoot\System32\where.exe" -Destination "$folder\node.exe"
    $runtime = Join-Path $Launcher 'node.exe'
    $maintenance = Join-Path $Launcher 'maintenance.mjs'
    if ((Get-FileHash $runtime).Hash -ne 'B3094D0B49F9AD602262A9921551737BB97637C05DD357A06AE98188D7290AA3') { throw 'Wrong runtime' }
    foreach ($prefix in '',"$folder;") {
        $env:Path = "$prefix$env:SystemRoot\System32;$env:SystemRoot"
        $check = Start-Process -FilePath "$Launcher\CodexWallpaper.exe" -ArgumentList '--verify' -WindowStyle Hidden -PassThru -Wait
        if ($check.ExitCode) { throw 'Desktop entry could not load the bundled runtime' }
        & $runtime --no-use-env-proxy $maintenance idle
        if ($LASTEXITCODE) { throw 'Unexpected host' }
    }
    $lock = Join-Path $folder 'codex-wallpaper-host-62344.lock'
    @{version=1;port=62344;pid=$PID;createdAt=(Get-Process -Id $PID).StartTime.ToUniversalTime().ToString('o')} |
        ConvertTo-Json | Set-Content -LiteralPath $lock -Encoding ASCII
    Set-Content -LiteralPath "$cache\startup-preview.json","$cache\keep.png" -Value 'fixture'
    & $runtime --no-use-env-proxy $maintenance clear-cache
    if ($LASTEXITCODE -ne 2 -or !(Test-Path "$cache\startup-preview.json")) { throw 'Live host was not protected' }
    Remove-Item -LiteralPath $lock
    & $runtime --no-use-env-proxy $maintenance clear-cache
    if ($LASTEXITCODE -or (Test-Path "$cache\startup-preview.json") -or !(Test-Path "$cache\keep.png")) { throw 'Cache cleanup failed' }
} finally {
    $env:Path = $originalPath
    $env:LOCALAPPDATA = $originalLocal
    $env:TEMP = $originalTemp
    $env:TMP = $originalTmp
    if ((Split-Path -Parent (Resolve-Path -LiteralPath $folder).Path) -eq $originalTemp.TrimEnd('\')) {
        Remove-Item -LiteralPath $folder -Recurse -Force
    }
}
