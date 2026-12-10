#Requires -Version 5.1
<#
.SYNOPSIS
Builds Roo for Windows x64 and its per-user installer.

.DESCRIPTION
Repackages the prebuilt upstream browser 0.52.1.1 for Windows x64 (Chromium
155.0.8318.26), the same build the macOS package uses, the way
packaging/macos/build-macos.sh does on a Mac. Nothing is compiled from Chromium
source. See README.md for what each step does and why.

Run it from Windows PowerShell 5.1 or PowerShell 7 on Windows 10/11 x64, after
building the server and the extension (README.md, "Build"). Needs python (3.8+)
and node on PATH, the .NET Framework 4 compiler that ships with Windows, and
Inno Setup 6 for the installer. The first run downloads the upstream installer
(135 MB), 7-Zip, rcedit and uv; every download is checked against a pinned
SHA-256.

  .\build-windows.ps1              stage the app and build the installer
  .\build-windows.ps1 -StageOnly   stage the app only (build\stage\Roo)

Output: dist\Roo-<ROO_VERSION>-x64-setup.exe

.PARAMETER UpstreamInstaller
Use this copy of the upstream installer instead of downloading it. It must
still match the pinned SHA-256.

.PARAMETER StageOnly
Stop after staging the app folder; do not build the installer.
#>
[CmdletBinding()]
param(
    [string]$UpstreamInstaller,
    [switch]$StageOnly
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Version 2

$ScriptDir = $PSScriptRoot
$RepoRoot = (Resolve-Path (Join-Path $ScriptDir '..\..')).Path
$Assets = Join-Path $ScriptDir 'assets'
$Tools = Join-Path $ScriptDir 'tools'
$Work = Join-Path $ScriptDir 'build'
$Cache = Join-Path $Work 'cache'
$StageRoot = Join-Path $Work 'stage'
$Stage = Join-Path $StageRoot 'Roo'
$Dist = Join-Path $ScriptDir 'dist'
$MacScript = Join-Path $RepoRoot 'packaging\macos\build-macos.sh'
$MacIcon = Join-Path $RepoRoot 'packaging\macos\assets\roo.ico'

function Fail([string]$Message) { throw "build-windows: $Message" }
function Step([string]$Message) { Write-Host ''; Write-Host "==> $Message" -ForegroundColor Cyan }
function Get-Sha256([string]$Path) { (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLowerInvariant() }

# Runs a program and fails the build on a non-zero exit code.
function Invoke-Tool {
    param([string]$Exe, [string[]]$Arguments, [int[]]$OkCodes = @(0))
    & $Exe @Arguments
    if ($OkCodes -notcontains $LASTEXITCODE) {
        Fail "$(Split-Path $Exe -Leaf) failed with exit code $LASTEXITCODE"
    }
}

# --- Versions and ids: one source of truth, packaging/macos/build-macos.sh --
function Get-MacValue([string]$Name) {
    $m = Select-String -LiteralPath $MacScript -Pattern ('^' + $Name + '="([^"$]*)"') | Select-Object -First 1
    if (-not $m) { Fail "$Name not found in $MacScript" }
    $m.Matches[0].Groups[1].Value
}
$RooVersion = Get-MacValue 'ROO_VERSION'
$ExtensionVersion = Get-MacValue 'EXTENSION_VERSION'
$BrowserVersion = Get-MacValue 'BROWSER_VERSION'
$OldExtensionId = Get-MacValue 'OLD_EXTENSION_ID'
# The id patched into chrome.dll in place of the upstream bundled extension: an
# id nothing installs. Not the macOS NEW_EXTENSION_ID: Roo 0.0.169 and earlier
# on Windows installed Roo's extension as the bundled extension under that id
# (ljjk...), so in an upgraded profile it is a real extension, and the browser
# must not keep giving it the bundled extension's special treatment. Nor Roo's
# own id: the browser blocks its bundled id when it arrives via --load-extension.
$NewExtensionId = 'gjohmeciopdblcfajhhmcimkbclfaefi'
$RooExtensionId = Get-MacValue 'ROO_EXTENSION_ID'
$RooExtensionKey = Get-MacValue 'ROO_EXTENSION_KEY'
if ($RooVersion -notmatch '^\d+\.\d+\.\d+$') { Fail "unexpected ROO_VERSION '$RooVersion'" }
$RooVersionQuad = "$RooVersion.0"

# --- Pins --------------------------------------------------------------------
$ChromiumVersion = '155.0.8318.26'
$UpstreamName = "BrowserOS_neo_v${BrowserVersion}_x64_installer.exe"
$UpstreamUrl = "https://github.com/browseros-ai/BrowserOS/releases/download/browserclaw/v0.52.0/$UpstreamName"
$UpstreamSha256 = 'f9a8493dd8cbcf11b349ff41e434f5d67c301d99613ccc221f418385e361f2cd'

$SevenZrUrl = 'https://github.com/ip7z/7zip/releases/download/26.06/7zr.exe'
$SevenZrSha256 = 'e80db2dad715a6c5adabe292d31ed54e11f4e9b99ca349827b50573b175891bc'
$SevenZipUrl = 'https://github.com/ip7z/7zip/releases/download/26.06/7z2606-x64.exe'
$SevenZipSha256 = '9b697f65ecc2d9b0152f5ee96d72dde522a7827690349d9307935dacf40f42ec'

$RceditUrl = 'https://github.com/electron/rcedit/releases/download/v2.0.0/rcedit-x64.exe'
$RceditSha256 = '3e7801db1a5edbec91b49a24a094aad776cb4515488ea5a4ca2289c400eade2a'

$UvVersion = '0.13.10'
$UvUrl = "https://github.com/astral-sh/uv/releases/download/$UvVersion/uv-x86_64-pc-windows-msvc.zip"
$UvSha256 = '297b3881fe1adfb922becc2c1613202abb41dc83ea5ff43d472aa087ca1f8683'

# Source hashes of every pak in the upstream version folder.
$UpstreamPaksSha256 = 'a1ba076d8ecc2b9b9f7a49608532733e08db6ed28352ea9639e5de39a333fcdb'
# The four rebranded paks in assets\paks (built by tools\make-windows-paks.py
# from the files these source hashes name).
$Paks = @(
    @{ Name = 'resources.pak'; Dest = 'resources.pak';
       Src = '228823f8f55109d80d0d16ee9ed72513512f4948efd1ba1b4949c3266de2fe68';
       Out = '8c3b5f200fcf9316588a7aaabb95328a259887f2ff7f8345dfc5f20a30238e87' },
    @{ Name = 'chrome_100_percent.pak'; Dest = 'chrome_100_percent.pak';
       Src = 'd528422f9000061faa513941d44797bc390a02336728c5331f48bd658bc0ced0';
       Out = 'f17088f98fe8258ea5a6774547406846cb727ae1f097066780ff52c6d1469981' },
    @{ Name = 'chrome_200_percent.pak'; Dest = 'chrome_200_percent.pak';
       Src = '64180917887baf6502e3d2701fff93f5c2df8f1b2a03ac7d16e951fa2ed06810';
       Out = '1e50ce9b0dcef837c886445ea1644ce820e6380e585060e39490c4f6fd431746' },
    @{ Name = 'en-US.pak'; Dest = 'Locales\en-US.pak';
       Src = '92a37c8cacb1d51d934d7a6f3fe34252416a0e8415bccce8e644e6b418a8dfa1';
       Out = 'dc3b84a6eab21292989cab9190a4f957606a84f77e21c2445543790aebf29fc7' }
)

# The native agent server, built from this checkout and copied to assets\
# (README.md, "Build"). Pinned so a stale copy cannot ship: the updater would
# then offer this release forever. Paste the hash the check prints after a
# fresh build.
$ServerZip = Join-Path $Assets 'roo-server-resources-windows-x64.zip'
$ServerZipSha256 = '38980d0e75829b0f035fc7be95108688764d958ffa37f5174f5aa4e7b9216fc2'

# Roo's extension: the production build of apps/app. Override with
# $env:ROO_EXTENSION_BUILD.
$ExtensionBuild = $env:ROO_EXTENSION_BUILD
if (-not $ExtensionBuild) { $ExtensionBuild = Join-Path $RepoRoot 'packages\roo-agent\apps\app\dist\chrome-mv3' }

$Csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'

# --- Preflight -----------------------------------------------------------------
Step "Roo $RooVersion for Windows x64 (browser $BrowserVersion, Chromium $ChromiumVersion)"
foreach ($tool in 'python', 'node') {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { Fail "$tool is not on PATH" }
}
if (-not (Test-Path -LiteralPath $Csc)) { Fail "the .NET Framework 4 compiler is missing: $Csc" }
$Iscc = $null
if (-not $StageOnly) {
    $candidates = @(
        (Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6\ISCC.exe'),
        (Join-Path $env:ProgramFiles 'Inno Setup 6\ISCC.exe')
    )
    $cmd = Get-Command 'ISCC.exe' -ErrorAction SilentlyContinue
    if ($cmd) { $candidates = @($cmd.Source) + $candidates }
    foreach ($c in $candidates) { if ($c -and (Test-Path -LiteralPath $c)) { $Iscc = $c; break } }
    if (-not $Iscc) { Fail 'Inno Setup 6 is not installed (winget install JRSoftware.InnoSetup), or use -StageOnly' }
}
if ($ExtensionVersion -ne $RooVersion) { Fail "EXTENSION_VERSION $ExtensionVersion differs from ROO_VERSION $RooVersion" }
if (-not (Test-Path -LiteralPath (Join-Path $ExtensionBuild 'manifest.json'))) {
    Fail "no extension build at $ExtensionBuild. Run 'bun run build' in packages\roo-agent\apps\app first."
}
if (-not (Test-Path -LiteralPath $ServerZip)) {
    Fail "missing $ServerZip. Build it with 'bun scripts/build/server.ts --target=windows-x64 --ci' in packages\roo-agent and copy dist\prod\server\roo-server-resources-windows-x64.zip there."
}
$serverZipHash = Get-Sha256 $ServerZip
if ($ServerZipSha256 -notmatch '^[0-9a-f]{64}$') {
    Fail "the server artifact is not pinned yet. Found $serverZipHash; check it is a fresh build of this checkout, then set `$ServerZipSha256 to it."
}
if ($serverZipHash -ne $ServerZipSha256) {
    Fail "server artifact mismatch: expected $ServerZipSha256, found $serverZipHash. Rebuild it with 'bun scripts/build/server.ts --target=windows-x64 --ci'."
}
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [IO.Compression.ZipFile]::OpenRead($ServerZip)
try {
    $entry = $zip.GetEntry('artifact-metadata.json')
    if (-not $entry) { Fail 'the server artifact has no artifact-metadata.json' }
    $reader = New-Object IO.StreamReader($entry.Open())
    $serverMeta = $reader.ReadToEnd() | ConvertFrom-Json
    $reader.Dispose()
} finally { $zip.Dispose() }
if ($serverMeta.version -ne $RooVersion) {
    Fail "the server artifact is version '$($serverMeta.version)', not $RooVersion. Bump apps/server/package.json and rebuild it."
}

New-Item -ItemType Directory -Force $Cache, $Dist | Out-Null

# --- 1. Downloads ----------------------------------------------------------------
function Get-Pinned([string]$Url, [string]$Path, [string]$Sha256) {
    if (-not (Test-Path -LiteralPath $Path)) {
        New-Item -ItemType Directory -Force (Split-Path $Path) | Out-Null
        Write-Host "Downloading $Url"
        Invoke-Tool 'curl.exe' @('-L', '--fail', '--silent', '--show-error', '-o', "$Path.part", $Url)
        Move-Item -LiteralPath "$Path.part" -Destination $Path -Force
    }
    $got = Get-Sha256 $Path
    if ($got -ne $Sha256) {
        Fail "unexpected $(Split-Path $Path -Leaf) (sha256 $got, expected $Sha256). Delete it and run again."
    }
}

Step 'Fetching and checking the pinned downloads'
if (-not $UpstreamInstaller) { $UpstreamInstaller = Join-Path $Cache "upstream\$UpstreamName" }
Get-Pinned $UpstreamUrl $UpstreamInstaller $UpstreamSha256
$SevenZr = Join-Path $Cache '7zip\7zr.exe'
$SevenZipSetup = Join-Path $Cache '7zip\7z2606-x64.exe'
$Rcedit = Join-Path $Cache 'rcedit\rcedit-x64.exe'
$UvZip = Join-Path $Cache "uv\uv-$UvVersion-x86_64-pc-windows-msvc.zip"
Get-Pinned $SevenZrUrl $SevenZr $SevenZrSha256
Get-Pinned $SevenZipUrl $SevenZipSetup $SevenZipSha256
Get-Pinned $RceditUrl $Rcedit $RceditSha256
Get-Pinned $UvUrl $UvZip $UvSha256
Write-Host 'All downloads match their pinned hashes.'

# --- 2. Extract the browser --------------------------------------------------------
# The upstream mini_installer carries chrome.7z inside a packed 7z resource;
# 7-Zip opens both levels. The installer itself never runs.
Step 'Extracting the browser from the upstream installer'
$SevenZipDir = Join-Path $Work '7z'
$SevenZip = Join-Path $SevenZipDir '7z.exe'
if (-not (Test-Path -LiteralPath $SevenZip)) {
    Invoke-Tool $SevenZr @('x', $SevenZipSetup, "-o$SevenZipDir", '7z.exe', '7z.dll', '-y', '-bso0', '-bsp0')
}
$Mini = Join-Path $Work 'mini'
$Pristine = Join-Path $Mini 'Chrome-bin'
$PristineMarker = Join-Path $Mini "extracted-$UpstreamSha256"
if (-not (Test-Path -LiteralPath $PristineMarker)) {
    if (Test-Path -LiteralPath $Mini) { Remove-Item -LiteralPath $Mini -Recurse -Force }
    New-Item -ItemType Directory -Force $Mini | Out-Null
    Invoke-Tool $SevenZip @('x', $UpstreamInstaller, "-o$Mini", 'chrome.7z', '-y', '-bso0', '-bsp0')
    Invoke-Tool $SevenZip @('x', (Join-Path $Mini 'chrome.7z'), "-o$Mini", '-y', '-bso0', '-bsp0')
    Remove-Item -LiteralPath (Join-Path $Mini 'chrome.7z') -Force
    if (-not (Test-Path -LiteralPath (Join-Path $Pristine "$ChromiumVersion\chrome.dll"))) {
        Fail "the installer did not contain Chrome-bin\$ChromiumVersion\chrome.dll"
    }
    Set-Content -LiteralPath $PristineMarker -Value $UpstreamName
}
if (Test-Path -LiteralPath $StageRoot) { Remove-Item -LiteralPath $StageRoot -Recurse -Force }
$Browser = Join-Path $Stage 'browser'
$VersionDir = Join-Path $Browser $ChromiumVersion
New-Item -ItemType Directory -Force $Browser | Out-Null
& robocopy.exe $Pristine $Browser /E /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { Fail "copying the browser failed (robocopy $LASTEXITCODE)" }

# --- 3. Extension catalog id ----------------------------------------------------------
# Same patch as macOS (README.md, "The extension's id"): the upstream bundled
# extension's id becomes an id nothing installs, so the browser's special
# handling of its own bundled extension never touches Roo's extension.
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Text;
public static class RooBytes {
    static int IndexOf(byte[] d, byte[] n, int from) {
        for (int i = from; i <= d.Length - n.Length; i++) {
            if (d[i] != n[0]) continue;
            int j = 1;
            while (j < n.Length && d[i + j] == n[j]) j++;
            if (j == n.Length) return i;
        }
        return -1;
    }
    public static int Count(string path, string needle) {
        byte[] d = File.ReadAllBytes(path), n = Encoding.ASCII.GetBytes(needle);
        int c = 0, i = 0;
        while ((i = IndexOf(d, n, i)) >= 0) { c++; i += n.Length; }
        return c;
    }
    public static int Replace(string path, string from, string to) {
        byte[] d = File.ReadAllBytes(path), a = Encoding.ASCII.GetBytes(from), b = Encoding.ASCII.GetBytes(to);
        if (a.Length != b.Length) throw new ArgumentException("replacement must keep the length");
        int c = 0, i = 0;
        while ((i = IndexOf(d, a, i)) >= 0) { Buffer.BlockCopy(b, 0, d, i, b.Length); c++; i += b.Length; }
        if (c > 0) File.WriteAllBytes(path, d);
        return c;
    }
}
'@
Step 'Patching the extension catalog id'
$ChromeDll = Join-Path $VersionDir 'chrome.dll'
$before = [RooBytes]::Count($ChromeDll, $OldExtensionId)
$beforeNew = [RooBytes]::Count($ChromeDll, $NewExtensionId)
if ($before -ne 1 -or $beforeNew -ne 0) {
    Fail "expected one $OldExtensionId and no $NewExtensionId in chrome.dll, found $before and $beforeNew. This is not the $BrowserVersion build the assets were made from."
}
[RooBytes]::Replace($ChromeDll, $OldExtensionId, $NewExtensionId) | Out-Null
$afterOld = [RooBytes]::Count($ChromeDll, $OldExtensionId)
$afterNew = [RooBytes]::Count($ChromeDll, $NewExtensionId)
if ($afterOld -ne 0 -or $afterNew -ne $before) {
    Fail "extension id patch failed (old=$afterOld new=$afterNew expected=$before)"
}
Write-Host "Replaced $before occurrence(s)."

# --- 4. Bundled extensions -------------------------------------------------------------
# The launcher loads Roo's extension unpacked with a fixed key, so the browser
# installs no packed extension of its own.
Step 'Emptying the bundled extension list'
$BundledDir = Join-Path $VersionDir 'browseros_extensions'
if (-not (Test-Path -LiteralPath (Join-Path $BundledDir 'bundled_extensions.json'))) { Fail "no bundled_extensions.json in $BundledDir" }
Get-ChildItem -LiteralPath $BundledDir -Filter '*.crx' | Remove-Item -Force
[IO.File]::WriteAllText((Join-Path $BundledDir 'bundled_extensions.json'), "{}`n", (New-Object Text.UTF8Encoding $false))

# --- 5. Resource paks ---------------------------------------------------------------------
# Every upstream pak must be the exact file the prebuilt ones were made from.
Step 'Installing the rebranded resource paks'
$UpstreamPaksJson = Join-Path $Assets 'paks\upstream-paks.json'
if ((Get-Sha256 $UpstreamPaksJson) -ne $UpstreamPaksSha256) { Fail "assets\paks\upstream-paks.json changed (sha256 $(Get-Sha256 $UpstreamPaksJson))" }
$upstreamPaks = (Get-Content -LiteralPath $UpstreamPaksJson -Raw | ConvertFrom-Json).sha256
$listed = @{}
foreach ($p in $upstreamPaks.PSObject.Properties) {
    $listed[$p.Name] = $true
    $file = Join-Path $VersionDir ($p.Name -replace '/', '\')
    if (-not (Test-Path -LiteralPath $file)) { Fail "upstream pak missing: $($p.Name)" }
    $got = Get-Sha256 $file
    if ($got -ne $p.Value) { Fail "unexpected upstream $($p.Name) (sha256 $got, expected $($p.Value)). Rebuild assets\paks for this browser build." }
}
foreach ($f in Get-ChildItem -LiteralPath $VersionDir -Recurse -Filter '*.pak') {
    $rel = $f.FullName.Substring($VersionDir.Length + 1) -replace '\\', '/'
    if (-not $listed.ContainsKey($rel)) { Fail "unlisted upstream pak: $rel" }
}
Write-Host "$($listed.Count) upstream paks match."
foreach ($p in $Paks) {
    $dest = Join-Path $VersionDir $p.Dest
    if ((Get-Sha256 $dest) -ne $p.Src) { Fail "unexpected upstream $($p.Dest)" }
    $src = Join-Path $Assets "paks\$($p.Name)"
    if ((Get-Sha256 $src) -ne $p.Out) { Fail "assets\paks\$($p.Name) changed (sha256 $(Get-Sha256 $src))" }
    Copy-Item -LiteralPath $src -Destination $dest -Force
    if ((Get-Sha256 $dest) -ne $p.Out) { Fail "$($p.Dest) did not copy cleanly" }
    Write-Host "$($p.Dest) patched."
}

# --- 6. Rebrand the browser ----------------------------------------------------------------
# Renames chrome.exe to RooNav.exe, patches upstream names, telemetry and update
# endpoints out of every binary and pak (tools\rebrand-windows.py).
Step 'Removing the upstream branding from the browser'
Invoke-Tool 'python' @('-I', (Join-Path $Tools 'rebrand-windows.py'), 'patch', $Browser)
$BrowserExe = Join-Path $Browser 'RooNav.exe'

# --- 7. Version resources and icons ------------------------------------------------------------
# What Task Manager, the file properties and the uninstall list show. File and
# product versions stay: RooNav.exe finds its version folder from its own
# version resource.
Step 'Stamping version resources and icons'
$VersionStrings = [ordered]@{
    CompanyName = 'Roo'; ProductName = 'Roo'; FileDescription = 'Roo';
    LegalCopyright = 'Copyright 2026 Roo contributors';
    CompanyShortName = 'Roo'; ProductShortName = 'Roo'
}
$IconExes = @($BrowserExe, (Join-Path $Browser 'chrome_proxy.exe'),
              (Join-Path $VersionDir 'chrome_pwa_launcher.exe'), (Join-Path $VersionDir 'notification_helper.exe'))
$stamped = 0
foreach ($pe in Get-ChildItem -LiteralPath $Browser -Recurse -File | Where-Object { '.exe', '.dll' -contains $_.Extension.ToLowerInvariant() }) {
    $vi = [Diagnostics.FileVersionInfo]::GetVersionInfo($pe.FullName)
    $text = "$($vi.CompanyName)|$($vi.ProductName)|$($vi.FileDescription)|$($vi.LegalCopyright)"
    # Third-party libraries (Direct3D, Vulkan, SwiftShader, WinSparkle) keep
    # their own makers' names; only the browser's own files are restamped (the
    # rebrand step has already turned their upstream names into Roo ones).
    if ($pe.Extension -ne '.exe' -and $text -notmatch 'BrowserOS|Claw|Roo') { continue }
    $rcArgs = @($pe.FullName)
    foreach ($k in $VersionStrings.Keys) { $rcArgs += @('--set-version-string', $k, $VersionStrings[$k]) }
    if ($IconExes -contains $pe.FullName) { $rcArgs += @('--set-icon', $MacIcon) }
    Invoke-Tool $Rcedit $rcArgs
    $stamped++
}
$vi = [Diagnostics.FileVersionInfo]::GetVersionInfo($BrowserExe)
if ($vi.FileDescription -ne 'Roo' -or $vi.ProductName -ne 'Roo' -or $vi.ProductVersion -ne $ChromiumVersion) {
    Fail "RooNav.exe version resource is wrong ($($vi.ProductName) / $($vi.FileDescription) / $($vi.ProductVersion))"
}
Write-Host "$stamped file(s) stamped."

Step 'Checking that no upstream name is left in the browser'
Invoke-Tool 'python' @('-I', (Join-Path $Tools 'rebrand-windows.py'), 'verify', $Browser)

# --- 8. Roo's extension ------------------------------------------------------------------------
Step 'Adding the Roo extension'
$ExtensionOut = Join-Path $Stage 'extension'
& robocopy.exe $ExtensionBuild $ExtensionOut /E /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { Fail "copying the extension failed (robocopy $LASTEXITCODE)" }
Invoke-Tool 'python' @('-I', (Join-Path $Tools 'stage-extension.py'), (Join-Path $ExtensionOut 'manifest.json'),
                       $RooExtensionKey, $RooExtensionId, $ExtensionVersion)

# --- 9. The native agent server ------------------------------------------------------------------
Step 'Adding the native agent server'
$ServerDir = Join-Path $Stage 'server'
[IO.Compression.ZipFile]::ExtractToDirectory($ServerZip, $ServerDir)
$ServerBin = Join-Path $ServerDir 'resources\bin\roo-server.exe'
if (-not (Test-Path -LiteralPath $ServerBin)) { Fail 'the server artifact has no resources\bin\roo-server.exe; rebuild it from this checkout' }
# The metadata scripts/patch-windows-exe.ts gives a non-CI build, plus the icon.
Invoke-Tool $Rcedit @($ServerBin,
    '--set-version-string', 'ProductName', 'Roo Agent',
    '--set-version-string', 'FileDescription', 'Roo Agent',
    '--set-version-string', 'CompanyName', 'Roo',
    '--set-version-string', 'LegalCopyright', 'Copyright 2026 Roo contributors',
    '--set-version-string', 'InternalName', 'roo-server',
    '--set-version-string', 'OriginalFilename', 'roo-server.exe',
    '--set-file-version', $RooVersionQuad, '--set-product-version', $RooVersion,
    '--set-icon', $MacIcon)
Write-Host "roo-server $($serverMeta.version)"

# --- 10. uv for the Python tools -------------------------------------------------------------------
# The python, code_check, math and plot tools set up CPython and their packages
# with uv on first use. The launcher points the server at it (ROO_UV_PATH).
Step "Adding uv $UvVersion for the Python tools"
$UvExtract = Join-Path $Work 'uv'
if (Test-Path -LiteralPath $UvExtract) { Remove-Item -LiteralPath $UvExtract -Recurse -Force }
[IO.Compression.ZipFile]::ExtractToDirectory($UvZip, $UvExtract)
$uvFound = Get-ChildItem -LiteralPath $UvExtract -Recurse -Filter 'uv.exe' | Select-Object -First 1
if (-not $uvFound) { Fail 'the uv archive has no uv.exe' }
Copy-Item -LiteralPath $uvFound.FullName -Destination (Join-Path $ServerDir 'resources\bin\uv.exe')

# --- 11. The launcher ----------------------------------------------------------------------------------
Step 'Building the launcher (Roo.exe)'
$LauncherSrc = Join-Path $ScriptDir 'launcher\RooLauncher.cs'
$source = [IO.File]::ReadAllText($LauncherSrc)
# The launcher warms the same ACP adapters the server starts.
$acpConfig = [IO.File]::ReadAllText((Join-Path $RepoRoot 'packages\roo-agent\apps\server\src\lib\agents\host-acp\config.ts'))
$specs = [regex]::Matches($acpConfig, "acpPackageSpec:\s*'([^']+)'") | ForEach-Object { $_.Groups[1].Value }
if (@($specs).Count -lt 1) { Fail 'no acpPackageSpec found in host-acp\config.ts' }
foreach ($spec in $specs) {
    if (-not $source.Contains('"' + $spec + '"')) { Fail "launcher\RooLauncher.cs does not warm $spec; update AcpAdapters" }
}
$source = $source.Replace('@ROO_VERSION_QUAD@', $RooVersionQuad).Replace('@ROO_VERSION@', $RooVersion).
    Replace('@CHROMIUM_VERSION@', $ChromiumVersion).Replace('@ROO_EXTENSION_ID@', $RooExtensionId)
if ($source -match '@[A-Z_]+@') { Fail "unfilled placeholder in the launcher: $($Matches[0])" }
$LauncherBuild = Join-Path $Work 'launcher'
New-Item -ItemType Directory -Force $LauncherBuild | Out-Null
$filled = Join-Path $LauncherBuild 'RooLauncher.cs'
[IO.File]::WriteAllText($filled, $source, (New-Object Text.UTF8Encoding $false))
Invoke-Tool $Csc @('/nologo', '/target:winexe', '/platform:x64', '/optimize+', "/win32icon:$MacIcon",
                   "/out:$(Join-Path $Stage 'Roo.exe')", $filled)

# --- 12. Icon and licence -------------------------------------------------------------------------------
Copy-Item -LiteralPath $MacIcon -Destination (Join-Path $Stage 'roo.ico')
Copy-Item -LiteralPath (Join-Path $RepoRoot 'LICENSE') -Destination (Join-Path $Stage 'LICENSE.txt')
Copy-Item -LiteralPath (Join-Path $RepoRoot 'LICENSE.ungoogled_chromium') -Destination (Join-Path $Stage 'LICENSE.ungoogled_chromium.txt')

$stageSize = (Get-ChildItem -LiteralPath $Stage -Recurse -File | Measure-Object -Sum Length).Sum
Write-Host ("Staged {0} ({1:N0} MB)" -f $Stage, ($stageSize / 1MB))
if ($StageOnly) { return }

# --- 13. The installer ----------------------------------------------------------------------------------
Step 'Building the installer'
$Setup = Join-Path $Dist "Roo-$RooVersion-x64-setup.exe"
if (Test-Path -LiteralPath $Setup) { Remove-Item -LiteralPath $Setup -Force }
Invoke-Tool $Iscc @('/Q', "/DRooVersion=$RooVersion", "/DRooVersionQuad=$RooVersionQuad",
                    "/DStageDir=$Stage", "/DOutputDir=$Dist", (Join-Path $ScriptDir 'roo.iss'))
if (-not (Test-Path -LiteralPath $Setup)) { Fail "Inno Setup did not produce $Setup" }

$item = Get-Item -LiteralPath $Setup
Write-Host ''
Write-Host "Installer: $($item.FullName)"
Write-Host ("Size:      {0:N0} bytes" -f $item.Length)
Write-Host "SHA-256:   $(Get-Sha256 $Setup)"
