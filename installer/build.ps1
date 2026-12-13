$ErrorActionPreference = 'Stop'
$version = (Get-Content "$PSScriptRoot\..\package.json" -Raw | ConvertFrom-Json).version
$root = Split-Path -Parent $PSScriptRoot
$build = Join-Path $root '.build'
[void][IO.Directory]::CreateDirectory($build)

function Get-VerifiedFile($name, $url, $hash) {
    $file = Join-Path $build $name
    if (!(Test-Path -LiteralPath $file)) {
        Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $file
    }
    if ((Get-FileHash -LiteralPath $file).Hash -ne $hash) { throw "Invalid SHA-256: $name" }
    return $file
}

$archive = Get-VerifiedFile 'inno.zip' 'https://api.nuget.org/v3-flatcontainer/tools.innosetup/6.4.3/tools.innosetup.6.4.3.nupkg' '9D67A2B1155CA5BC825475CEB907AA357C5FEB42E474CFD5347EDDEEF5AD92A5'
$chinese = Get-VerifiedFile 'ChineseSimplified.isl' 'https://raw.githubusercontent.com/jrsoftware/issrc/is-6_4_3/Files/Languages/Unofficial/ChineseSimplified.isl' 'DCECA9FEA16EA057A64012AC8744A1ECA7DC6CE3187D0C8991ACCBB539F2D4A0'
$license = Get-VerifiedFile 'node-LICENSE' 'https://raw.githubusercontent.com/nodejs/node/v24.16.0/LICENSE' '4573185D56580DA2B890BA34A85A409257640F1C5632EADE4300137266194D18'
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
if ((Get-FileHash $node).Hash -ne 'B3094D0B49F9AD602262A9921551737BB97637C05DD357A06AE98188D7290AA3') {
    throw 'Use the official Node 24.16.0 windows-x64 build.'
}

# A fresh payload prevents tests, caches and files from previous builds leaking into Setup.
$stage = Join-Path $build ([guid]::NewGuid().ToString('N'))
$payload = Join-Path $stage 'payload'
$launcher = Join-Path $payload 'launcher'
$modules = Join-Path $payload 'node_modules'
[void][IO.Directory]::CreateDirectory($launcher)
[void][IO.Directory]::CreateDirectory($modules)
Expand-Archive -LiteralPath $archive -DestinationPath "$stage\inno"
$tools = "$stage\inno\tools"
Copy-Item -LiteralPath "$tools\license.txt" -Destination "$payload\Inno-LICENSE.txt"
Copy-Item -LiteralPath $node,$license -Destination $launcher
Copy-Item -LiteralPath "$PSScriptRoot\wallpaper.ico" -Destination $launcher
Copy-Item -LiteralPath "$root\package.json" -Destination $payload
Copy-Item -LiteralPath "$root\launcher\vendor" -Destination $launcher -Recurse
Copy-Item -LiteralPath "$root\launcher\Start-CodexWallpaper.ps1","$PSScriptRoot\maintenance.mjs" -Destination $launcher
Get-ChildItem "$root\launcher" -File -Filter '*.mjs' |
    Where-Object Name -NotMatch '(\.test|^run-full-tests)\.mjs$' | Copy-Item -Destination $launcher
$web = (Get-Item "$root\node_modules\webwallgl").FullName
if ((Get-Content "$web\package.json" -Raw | ConvertFrom-Json).version -ne '3.0.0') { throw 'Install locked webwallgl first.' }
$renderer = "$modules\webwallgl"
[void][IO.Directory]::CreateDirectory($renderer)
foreach ($item in 'webwallgl.global.min.js','LICENSE','package.json','imgs') {
    Copy-Item -LiteralPath "$web\$item" -Destination $renderer -Recurse
}

$compiler = "$env:SystemRoot\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
& $compiler /nologo /define:INSTALLED /target:winexe /optimize+ /reference:System.Drawing.dll /reference:System.Windows.Forms.dll /reference:System.Web.Extensions.dll "/win32icon:$launcher\wallpaper.ico" "/out:$launcher\CodexWallpaper.exe" "$root\launcher\CodexWallpaperDesktop.cs"
if ($LASTEXITCODE) { throw 'Desktop compilation failed.' }
& "$launcher\node.exe" --no-use-env-proxy "$launcher\maintenance.mjs" verify
if ($LASTEXITCODE) { throw 'Invalid runtime payload.' }
& "$tools\ISCC.exe" /Q "/DVersion=$version" "/DPayload=$payload" "/DChinese=$chinese" "/O$build" "$PSScriptRoot\setup.iss"
if ($LASTEXITCODE) { throw 'Setup compilation failed.' }
$exe = Get-Item "$build\CodexWallpaper-$version-x64.exe"
$hash = (Get-FileHash $exe.FullName).Hash
"$hash  $($exe.Name)" | Set-Content -LiteralPath "$($exe.FullName).sha256" -Encoding ASCII
Write-Host "Built $($exe.FullName) $hash"
Write-Host "Staged $payload"
