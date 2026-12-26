#Requires -Version 5.1
<#
.SYNOPSIS
Builds Roo for Windows x64 and its installer (per-user by default, optionally for all users).

.DESCRIPTION
Packages Roo's own browser, built from source with packages/browser (see
docs/project/CHROMIUM_REBUILD.md), for Windows x64. The browser comes in as
chrome.7z, the payload the Chromium build writes next to mini_installer.exe.
See README.md for what each step does and why.

Run it from Windows PowerShell 5.1 or PowerShell 7 on Windows 10/11 x64 (or a
GitHub Actions windows-latest runner). Needs python (3.8+) and node on PATH and
the .NET Framework 4 compiler that ships with Windows; with -BuildServer or
-BuildExtension, also bun and an installed workspace (bun install in
packages\roo-agent). Every other tool is downloaded on first use and checked
against a pinned SHA-256: 7-Zip, rcedit, uv, and Inno Setup when no Inno
Setup 6 is installed. Nothing prompts; any failure exits with code 1.

  .\build-windows.ps1 -BrowserArchive <out>\chrome.7z
                                     stage the app and build the installer
  .\build-windows.ps1 -BrowserArchive <out>\chrome.7z -StageOnly
                                     stage the app only (build\stage\Roo)
  .\build-windows.ps1 -BrowserArchive <out>\chrome.7z -BuildServer -BuildExtension
                                     build the server and the extension from
                                     this checkout first (what CI runs)

Output: dist\Roo-<ROO_VERSION>-x64-setup.exe

.PARAMETER BrowserArchive
The browser payload from the Chromium build: <out dir>\chrome.7z, written
when the mini_installer target is built. Default: $env:ROO_BROWSER_ARCHIVE.

.PARAMETER ServerZip
The windows-x64 server artifact (roo-server-resources-windows-x64.zip). Default:
assets\roo-server-resources-windows-x64.zip. It must match the pinned SHA-256,
except on a GitHub Actions runner when it was created after the checkout (so
in this job, from this commit); see README.md, "Building in CI".

.PARAMETER BuildServer
Build the server from this checkout (bun scripts/build/server.ts
--target=windows-x64 --ci) and use that artifact. No pin applies: it was built
in this run.

.PARAMETER ExtensionBuild
The extension's production build folder. Default: $env:ROO_EXTENSION_BUILD, else
packages\roo-agent\apps\app\dist\chrome-mv3.

.PARAMETER BuildExtension
Build the extension from this checkout (bun run build in apps\app) first.

.PARAMETER WorkDir
Work folder for extraction and staging (default: build, or $env:ROO_WIN_WORK_DIR).

.PARAMETER CacheDir
Download cache (default: <WorkDir>\cache, or $env:ROO_WIN_CACHE_DIR). Safe to keep
between runs, e.g. with actions/cache.

.PARAMETER OutDir
Where the installer goes (default: dist, or $env:ROO_WIN_OUT_DIR).

.PARAMETER ReleaseTag
The release tag being built, such as v0.0.177. The build fails unless it is
v<ROO_VERSION>. Default on a GitHub Actions tag build: $env:GITHUB_REF_NAME.

.PARAMETER StageOnly
Stop after staging the app folder; do not build the installer.
#>
[CmdletBinding()]
param(
    [string]$BrowserArchive = $env:ROO_BROWSER_ARCHIVE,
    [string]$ServerZip,
    [switch]$BuildServer,
    [string]$ExtensionBuild,
    [switch]$BuildExtension,
    [string]$WorkDir = $env:ROO_WIN_WORK_DIR,
    [string]$CacheDir = $env:ROO_WIN_CACHE_DIR,
    [string]$OutDir = $env:ROO_WIN_OUT_DIR,
    [string]$ReleaseTag,
    [switch]$StageOnly
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Version 2

$InCi = $env:GITHUB_ACTIONS -eq 'true'

# Any failure ends the script with exit code 1 (a bare throw from
# `powershell -File` is not reliably non-zero on every host), and shows up as
# an error annotation in GitHub Actions.
trap {
    $msg = "$($_.Exception.Message)"
    if ($InCi) { Write-Host "::error title=build-windows::$($msg -replace '\r?\n', ' ')" }
    Write-Host $msg -ForegroundColor Red
    exit 1
}

# Resolves a path against the current directory without requiring it to exist.
function Get-FullPath([string]$Path) { $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path) }

$ScriptDir = $PSScriptRoot
$RepoRoot = (Resolve-Path (Join-Path $ScriptDir '..\..')).Path
$AgentRoot = Join-Path $RepoRoot 'packages\roo-agent'
$Assets = Join-Path $ScriptDir 'assets'
$Tools = Join-Path $ScriptDir 'tools'
$Work = if ($WorkDir) { Get-FullPath $WorkDir } else { Join-Path $ScriptDir 'build' }
$Cache = if ($CacheDir) { Get-FullPath $CacheDir } else { Join-Path $Work 'cache' }
$StageRoot = Join-Path $Work 'stage'
$Stage = Join-Path $StageRoot 'Roo'
$Dist = if ($OutDir) { Get-FullPath $OutDir } else { Join-Path $ScriptDir 'dist' }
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
$OldExtensionId = Get-MacValue 'OLD_EXTENSION_ID'
# Keep the unused CRX catalog slot separate from the Roo Assistant component.
$NewExtensionId = 'gjohmeciopdblcfajhhmcimkbclfaefi'
$RooExtensionId = Get-MacValue 'ROO_EXTENSION_ID'
$RooExtensionKey = Get-MacValue 'ROO_EXTENSION_KEY'
$RooComponentDir = Get-MacValue 'ROO_COMPONENT_DIR'
if ($RooVersion -notmatch '^\d+\.\d+\.\d+$') { Fail "unexpected ROO_VERSION '$RooVersion'" }
$RooVersionQuad = "$RooVersion.0"

# --- Pins --------------------------------------------------------------------
# The Chromium version comes from the browser payload (its version folder).
$ChromiumVersion = $null

$SevenZrUrl = 'https://github.com/ip7z/7zip/releases/download/26.06/7zr.exe'
$SevenZrSha256 = 'e80db2dad715a6c5adabe292d31ed54e11f4e9b99ca349827b50573b175891bc'
$SevenZipUrl = 'https://github.com/ip7z/7zip/releases/download/26.06/7z2606-x64.exe'
$SevenZipSha256 = '9b697f65ecc2d9b0152f5ee96d72dde522a7827690349d9307935dacf40f42ec'

$RceditUrl = 'https://github.com/electron/rcedit/releases/download/v2.0.0/rcedit-x64.exe'
$RceditSha256 = '3e7801db1a5edbec91b49a24a094aad776cb4515488ea5a4ca2289c400eade2a'

$UvVersion = '0.13.10'
$UvUrl = "https://github.com/astral-sh/uv/releases/download/$UvVersion/uv-x86_64-pc-windows-msvc.zip"
$UvSha256 = '297b3881fe1adfb922becc2c1613202abb41dc83ea5ff43d472aa087ca1f8683'

# Voice input's on-device engine on Windows: whisper.cpp's CPU build and a
# small multilingual model (ggml-base, 5-bit). The server finds them in
# server\resources\bin\whisper and server\resources\models\whisper.
$WhisperBuild = 'b5907'
$WhisperUrl = "https://github.com/ggml-org/whisper.cpp/releases/download/$WhisperBuild/whisper-bin-x64.zip"
$WhisperSha256 = 'ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b'
$WhisperModelName = 'ggml-base-q5_1.bin'
$WhisperModelUrl = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/$WhisperModelName"
$WhisperModelSha256 = '422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898'

# The Visual C++ runtime whisper.cpp needs, from Microsoft's Visual Studio
# package. Windows does not come with it, so Roo ships the four DLLs beside
# whisper-cli.exe. It must not be older than the compiler whisper.cpp was built
# with (14.52 for b5907); check that when moving $WhisperBuild.
$VcRuntimeVersion = '14.52.37029'
$VcRuntimeSha256 = '40d09d7e3ee369b84c7fb47cb76e773c54f2614e24d72fbcbf38a3821f67f86b'
$VcRuntimeUrl = "https://download.visualstudio.microsoft.com/download/pr/aad09a18-fd5d-45d3-91e5-9fc87e932d9f/$VcRuntimeSha256/Microsoft.VC.14.52.CRT.Redist.X64.base.vsix"
$VcRuntimeDlls = @('msvcp140.dll', 'vcruntime140.dll', 'vcruntime140_1.dll', 'vcomp140.dll')

# Used only when no Inno Setup 6 is installed: Inno Setup's own installer, run
# with /PORTABLE=1 into the cache (no uninstaller, no Apps entry, no shortcuts).
$InnoVersion = '6.7.3'
$InnoUrl = "https://github.com/jrsoftware/issrc/releases/download/is-$($InnoVersion -replace '\.', '_')/innosetup-$InnoVersion.exe"
$InnoSha256 = '9c73c3bae7ed48d44112a0f48e66742c00090bdb5bef71d9d3c056c66e97b732'

# The native agent server. For a local build it is built from this checkout and
# copied to assets\ (README.md, "Build"), and pinned so a stale copy cannot
# ship: the updater would then offer this release forever. Paste the hash the
# check prints after a fresh build. A build in this run (-BuildServer, or a
# -ServerZip a CI job just built) is checked by version instead.
$DefaultServerZip = Join-Path $Assets 'roo-server-resources-windows-x64.zip'
$ServerZipSha256 = '7fbb0195824364d43c997e4c134bd879101abe64e18d55629889befd662c8136'

$Csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'

# --- Preflight -----------------------------------------------------------------
Step "Roo $RooVersion for Windows x64 (browser built from source)"
if (-not $BrowserArchive) { Fail 'pass -BrowserArchive <out dir>\chrome.7z (or set ROO_BROWSER_ARCHIVE); build the mini_installer target to make it' }
$BrowserArchive = Get-FullPath $BrowserArchive
if (-not (Test-Path -LiteralPath $BrowserArchive)) { Fail "no browser payload at $BrowserArchive" }
Write-Host "Browser:     $BrowserArchive"
Write-Host "Work folder: $Work"
Write-Host "Cache:       $Cache"
Write-Host "Output:      $Dist"
$needed = @('python', 'node')
if ($BuildServer -or $BuildExtension) { $needed += 'bun' }
foreach ($tool in $needed) {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { Fail "$tool is not on PATH" }
}
if (-not (Test-Path -LiteralPath $Csc)) { Fail "the .NET Framework 4 compiler is missing: $Csc" }
if ($ExtensionVersion -ne $RooVersion) { Fail "EXTENSION_VERSION $ExtensionVersion differs from ROO_VERSION $RooVersion" }
if ($BuildServer -and $ServerZip) { Fail 'use -BuildServer or -ServerZip, not both' }
if ($BuildExtension -and $ExtensionBuild) { Fail 'use -BuildExtension or -ExtensionBuild, not both' }

# The tag being released must be this version, so CI can never attach an
# installer of another version to a release.
if (-not $ReleaseTag -and $env:GITHUB_REF_TYPE -eq 'tag') { $ReleaseTag = $env:GITHUB_REF_NAME }
if ($ReleaseTag) {
    if ($ReleaseTag -ne "v$RooVersion") { Fail "release tag $ReleaseTag does not match ROO_VERSION $RooVersion (expected v$RooVersion)" }
    Write-Host "Release tag: $ReleaseTag"
}

New-Item -ItemType Directory -Force $Work, $Cache, $Dist | Out-Null

# --- Optional: build the server and the extension from this checkout ---------------
# Runs the same commands README.md, "Build" lists. The old output is deleted
# first, so a failed build can never fall back to a stale artifact.
$serverBuiltHere = $false
if ($BuildServer) {
    Step 'Building the server (windows-x64)'
    $ServerZip = Join-Path $AgentRoot 'dist\prod\server\roo-server-resources-windows-x64.zip'
    if (Test-Path -LiteralPath $ServerZip) { Remove-Item -LiteralPath $ServerZip -Force }
    Push-Location $AgentRoot
    try { Invoke-Tool 'bun' @('scripts/build/server.ts', '--target=windows-x64', '--ci') } finally { Pop-Location }
    if (-not (Test-Path -LiteralPath $ServerZip)) { Fail "the server build did not produce $ServerZip" }
    $serverBuiltHere = $true
}
if ($BuildExtension) {
    Step 'Building the extension'
    $AppRoot = Join-Path $AgentRoot 'apps\app'
    $ExtensionBuild = Join-Path $AppRoot 'dist\chrome-mv3'
    if (Test-Path -LiteralPath $ExtensionBuild) { Remove-Item -LiteralPath $ExtensionBuild -Recurse -Force }
    Push-Location $AppRoot
    try { Invoke-Tool 'bun' @('run', 'build') } finally { Pop-Location }
}

# --- Check the extension ---------------------------------------------------------------
# Roo's extension: the production build of apps/app.
if (-not $ExtensionBuild) { $ExtensionBuild = $env:ROO_EXTENSION_BUILD }
if (-not $ExtensionBuild) { $ExtensionBuild = Join-Path $AgentRoot 'apps\app\dist\chrome-mv3' }
$ExtensionBuild = Get-FullPath $ExtensionBuild
if (-not (Test-Path -LiteralPath (Join-Path $ExtensionBuild 'manifest.json'))) {
    Fail "no extension build at $ExtensionBuild. Run 'bun run build' in packages\roo-agent\apps\app first, or pass -BuildExtension."
}
# (stage-extension.py checks its version against ROO_VERSION when staging it.)

# --- Check the server artifact -------------------------------------------------------------
if (-not $ServerZip) { $ServerZip = $DefaultServerZip }
$ServerZip = Get-FullPath $ServerZip
if (-not (Test-Path -LiteralPath $ServerZip)) {
    Fail "missing $ServerZip. Build it with 'bun scripts/build/server.ts --target=windows-x64 --ci' in packages\roo-agent and copy dist\prod\server\roo-server-resources-windows-x64.zip there, or pass -BuildServer."
}
$serverZipHash = Get-Sha256 $ServerZip
if ($serverBuiltHere) {
    Write-Host 'Server artifact built in this run; checking its version instead of the pin.'
} elseif ($ServerZipSha256 -eq $serverZipHash) {
    Write-Host 'Server artifact matches the pin.'
} elseif ($InCi -and (Get-Item -LiteralPath $ServerZip).LastWriteTimeUtc -gt (Get-Item -LiteralPath $PSCommandPath).LastWriteTimeUtc) {
    # A GitHub-hosted runner starts empty, and the checkout writes this script,
    # so a zip written after it was built in this job, from this commit.
    Write-Host 'Server artifact was built in this CI job; checking its version instead of the pin.'
} else {
    Fail ("server artifact mismatch: expected $ServerZipSha256, found $serverZipHash. Rebuild it with " +
          "'bun scripts/build/server.ts --target=windows-x64 --ci' and update the pin, or pass -BuildServer.")
}
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [IO.Compression.ZipFile]::OpenRead($ServerZip)
try {
    $entry = $zip.GetEntry('artifact-metadata.json')
    if (-not $entry) { Fail 'the server artifact has no artifact-metadata.json' }
    $reader = New-Object IO.StreamReader($entry.Open())
    $serverMeta = $reader.ReadToEnd() | ConvertFrom-Json
    $reader.Dispose()
    # The metadata lists every file with its hash; check the zip against it.
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        foreach ($f in $serverMeta.files) {
            $e = $zip.GetEntry($f.path)
            if (-not $e) { Fail "the server artifact lacks $($f.path)" }
            $s = $e.Open()
            try { $h = -join ($sha.ComputeHash($s) | ForEach-Object { $_.ToString('x2') }) } finally { $s.Dispose() }
            if ($h -ne $f.sha256) { Fail "the server artifact's $($f.path) does not match its metadata" }
        }
    } finally { $sha.Dispose() }
} finally { $zip.Dispose() }
if ($serverMeta.target -ne 'windows-x64') { Fail "the server artifact is for '$($serverMeta.target)', not windows-x64" }
if ($serverMeta.version -ne $RooVersion) {
    Fail "the server artifact is version '$($serverMeta.version)', not $RooVersion. Bump apps/server/package.json and rebuild it."
}
Write-Host "Server artifact: $ServerZip (version $($serverMeta.version), sha256 $serverZipHash)"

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
$SevenZr = Join-Path $Cache '7zip\7zr.exe'
$SevenZipSetup = Join-Path $Cache '7zip\7z2606-x64.exe'
$Rcedit = Join-Path $Cache 'rcedit\rcedit-x64.exe'
$UvZip = Join-Path $Cache "uv\uv-$UvVersion-x86_64-pc-windows-msvc.zip"
Get-Pinned $SevenZrUrl $SevenZr $SevenZrSha256
Get-Pinned $SevenZipUrl $SevenZipSetup $SevenZipSha256
Get-Pinned $RceditUrl $Rcedit $RceditSha256
Get-Pinned $UvUrl $UvZip $UvSha256
$WhisperZip = Join-Path $Cache "whisper\whisper-bin-x64-$WhisperBuild.zip"
$WhisperModel = Join-Path $Cache "whisper\$WhisperModelName"
Get-Pinned $WhisperUrl $WhisperZip $WhisperSha256
Get-Pinned $WhisperModelUrl $WhisperModel $WhisperModelSha256
$VcRuntimeZip = Join-Path $Cache "vcruntime\vcruntime-x64-$VcRuntimeVersion.zip"
Get-Pinned $VcRuntimeUrl $VcRuntimeZip $VcRuntimeSha256

# Inno Setup 6: an installed copy if there is one, else a portable copy in the
# cache, set up from the pinned installer.
$Iscc = $null
if (-not $StageOnly) {
    $InnoPortable = Join-Path $Cache "innosetup-$InnoVersion"
    $candidates = @(
        (Join-Path $env:LOCALAPPDATA 'Programs\Inno Setup 6\ISCC.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'Inno Setup 6\ISCC.exe'),
        (Join-Path $env:ProgramFiles 'Inno Setup 6\ISCC.exe'),
        (Join-Path $InnoPortable 'ISCC.exe')
    )
    $cmd = Get-Command 'ISCC.exe' -ErrorAction SilentlyContinue
    if ($cmd) { $candidates = @($cmd.Source) + $candidates }
    foreach ($c in $candidates) { if ($c -and (Test-Path -LiteralPath $c)) { $Iscc = $c; break } }
    if (-not $Iscc) {
        $InnoSetup = Join-Path $Cache "innosetup\innosetup-$InnoVersion.exe"
        Get-Pinned $InnoUrl $InnoSetup $InnoSha256
        Write-Host "Setting up a portable Inno Setup $InnoVersion in $InnoPortable"
        $innoLog = Join-Path $Cache 'innosetup\portable-setup.log'
        $innoArgs = "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /CURRENTUSER /PORTABLE=1 /NOICONS " +
                    "/DIR=`"$InnoPortable`" /LOG=`"$innoLog`""
        $p = Start-Process -FilePath $InnoSetup -ArgumentList $innoArgs -Wait -PassThru -WindowStyle Hidden
        $Iscc = Join-Path $InnoPortable 'ISCC.exe'
        if ($p.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $Iscc)) {
            Fail "setting up Inno Setup failed (exit code $($p.ExitCode)); see $innoLog"
        }
    }
    Write-Host "Inno Setup: $Iscc"
}
Write-Host 'All downloads match their pinned hashes.'

# --- 2. Extract the browser --------------------------------------------------------
# chrome.7z holds Chrome-bin\chrome.exe and Chrome-bin\<version>\, laid out by
# chrome\installer\mini_installer\chrome.release.
Step 'Extracting the browser payload'
$SevenZipDir = Join-Path $Work '7z'
$SevenZip = Join-Path $SevenZipDir '7z.exe'
if (-not (Test-Path -LiteralPath $SevenZip)) {
    Invoke-Tool $SevenZr @('x', $SevenZipSetup, "-o$SevenZipDir", '7z.exe', '7z.dll', '-y', '-bso0', '-bsp0')
}
$Mini = Join-Path $Work 'mini'
$Pristine = Join-Path $Mini 'Chrome-bin'
$archiveSha256 = Get-Sha256 $BrowserArchive
$PristineMarker = Join-Path $Mini "extracted-$archiveSha256"
if (-not (Test-Path -LiteralPath $PristineMarker)) {
    if (Test-Path -LiteralPath $Mini) { Remove-Item -LiteralPath $Mini -Recurse -Force }
    New-Item -ItemType Directory -Force $Mini | Out-Null
    Invoke-Tool $SevenZip @('x', $BrowserArchive, "-o$Mini", '-y', '-bso0', '-bsp0')
    Set-Content -LiteralPath $PristineMarker -Value $BrowserArchive
}
$versionDirs = @(Get-ChildItem -LiteralPath $Pristine -Directory | Where-Object { $_.Name -match '^\d+\.\d+\.\d+\.\d+$' })
if ($versionDirs.Count -ne 1) { Fail "expected one version folder in the browser payload, found $($versionDirs.Count)" }
$ChromiumVersion = $versionDirs[0].Name
if (-not (Test-Path -LiteralPath (Join-Path $Pristine "$ChromiumVersion\chrome.dll"))) {
    Fail "the browser payload has no Chrome-bin\$ChromiumVersion\chrome.dll"
}
Write-Host "Browser payload: Chromium $ChromiumVersion (sha256 $archiveSha256)"
if (Test-Path -LiteralPath $StageRoot) { Remove-Item -LiteralPath $StageRoot -Recurse -Force }
$Browser = Join-Path $Stage 'browser'
$VersionDir = Join-Path $Browser $ChromiumVersion
New-Item -ItemType Directory -Force $Browser | Out-Null
& robocopy.exe $Pristine $Browser /E /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { Fail "copying the browser failed (robocopy $LASTEXITCODE)" }

# --- 3. Extension catalog id ----------------------------------------------------------
# Check the unused CRX catalog slot and require a build with the component.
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
}
'@
Step 'Checking the extension catalog id'
$ChromeDll = Join-Path $VersionDir 'chrome.dll'
$oldCount = [RooBytes]::Count($ChromeDll, $OldExtensionId)
$newCount = [RooBytes]::Count($ChromeDll, $NewExtensionId)
if ($oldCount -ne 0 -or $newCount -lt 1) {
    Fail "expected no $OldExtensionId and at least one $NewExtensionId in chrome.dll, found $oldCount and $newCount"
}
Write-Host "chrome.dll names $NewExtensionId ($newCount time(s))."
if ([RooBytes]::Count($ChromeDll, $RooExtensionId) -lt 1) {
    Fail 'chrome.dll is missing the Roo Assistant component. Rebuild Chromium with the current Roo patch series.'
}

# --- 4. Bundled extensions -------------------------------------------------------------
# Roo Assistant is a built-in component. The separate CRX catalog stays empty.
Step 'Checking the bundled extension list'
$BundledDir = Join-Path $VersionDir 'roo_extensions'
$BundledJson = Join-Path $BundledDir 'bundled_extensions.json'
if (-not (Test-Path -LiteralPath $BundledJson)) { Fail "no bundled_extensions.json in $BundledDir" }
if (((Get-Content -LiteralPath $BundledJson -Raw) -replace '\s', '') -ne '{}') { Fail "$BundledJson is not empty" }
if (@(Get-ChildItem -LiteralPath $BundledDir -Filter '*.crx').Count -ne 0) { Fail "$BundledDir holds packed extensions" }

# --- 5. Prepare the browser folder ---------------------------------------------------------
# Renames chrome.exe to RooNav.exe (the name earlier installs, shortcuts and the
# launcher use) and drops the browser's bundled server and Start-tile images
# (tools\rebrand-windows.py stage). The names inside are Roo already.
Step 'Preparing the browser folder'
Invoke-Tool 'python' @('-I', (Join-Path $Tools 'rebrand-windows.py'), 'stage', $Browser)
$BrowserExe = Join-Path $Browser 'RooNav.exe'

# --- 6. Version resources and icons ------------------------------------------------------------
# What Task Manager, the file properties and the uninstall list show. File and
# product versions stay: RooNav.exe finds its version folder from its own
# version resource.
Step 'Stamping version resources and icons'
$VersionStrings = [ordered]@{
    CompanyName = 'Roo'; ProductName = 'Roo'; FileDescription = 'Roo';
    LegalCopyright = 'Copyright 2026 Roo contributors';
    CompanyShortName = 'Roo'; ProductShortName = 'Roo'
}
$stamped = 0
foreach ($pe in Get-ChildItem -LiteralPath $Browser -Recurse -File | Where-Object { '.exe', '.dll' -contains $_.Extension.ToLowerInvariant() }) {
    $vi = [Diagnostics.FileVersionInfo]::GetVersionInfo($pe.FullName)
    $text = "$($vi.CompanyName)|$($vi.ProductName)|$($vi.FileDescription)|$($vi.LegalCopyright)"
    # Third-party libraries (Direct3D, Vulkan, SwiftShader) keep their own
    # makers' names; only the browser's own files are restamped.
    if ($pe.Extension -ne '.exe' -and $text -notmatch 'Roo') { continue }
    $rcArgs = @($pe.FullName)
    foreach ($k in $VersionStrings.Keys) { $rcArgs += @('--set-version-string', $k, $VersionStrings[$k]) }
    Invoke-Tool $Rcedit $rcArgs
    $stamped++
}
$vi = [Diagnostics.FileVersionInfo]::GetVersionInfo($BrowserExe)
if ($vi.FileDescription -ne 'Roo' -or $vi.ProductName -ne 'Roo' -or $vi.ProductVersion -ne $ChromiumVersion) {
    Fail "RooNav.exe version resource is wrong ($($vi.ProductName) / $($vi.FileDescription) / $($vi.ProductVersion))"
}
Write-Host "$stamped file(s) stamped."

# The browser's icons: every icon group of RooNav.exe (the app, its windows
# and taskbar button, file types) and chrome_pwa_launcher.exe, and the
# window/taskbar icon of chrome.dll (group 101; its other groups are spinner
# frames), get the images of the Roo icon. Groups keep their names and no
# group is added (chrome_proxy.exe and notification_helper.exe have none).
# tools\set-icons.cs replaces them in place; the check then fails the build
# if any image in those groups is not one of roo.ico's.
$SetIcons = Join-Path $Work 'set-icons.exe'
Invoke-Tool $Csc @('/nologo', '/target:exe', '/platform:x64', '/optimize+', "/out:$SetIcons", (Join-Path $Tools 'set-icons.cs'))
$IconTargets = @($BrowserExe, (Join-Path $VersionDir 'chrome_pwa_launcher.exe'), ((Join-Path $VersionDir 'chrome.dll') + '::101'))
Invoke-Tool $SetIcons (@('set', $MacIcon) + $IconTargets)
Invoke-Tool $SetIcons (@('check', $MacIcon) + $IconTargets)

Step 'Checking that no upstream name is left in the browser'
Invoke-Tool 'python' @('-I', (Join-Path $Tools 'rebrand-windows.py'), 'verify-roo', $Browser)

# --- 8. Roo's extension ------------------------------------------------------------------------
Step 'Adding the Roo extension'
$ExtensionOut = Join-Path $Browser $RooComponentDir
if (Test-Path -LiteralPath $ExtensionOut) { Remove-Item -LiteralPath $ExtensionOut -Recurse -Force }
& robocopy.exe $ExtensionBuild $ExtensionOut /E /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { Fail "copying the extension failed (robocopy $LASTEXITCODE)" }
Invoke-Tool 'python' @('-I', (Join-Path $RepoRoot 'packaging\tools\stage-extension.py'),
                       (Join-Path $ExtensionOut 'manifest.json'),
                       $RooExtensionKey, $RooExtensionId, $ExtensionVersion, 'roo')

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

# --- 10b. whisper.cpp for on-device voice input ----------------------------------------------------
# whisper-cli.exe and the DLLs beside it, the Visual C++ runtime they need, plus
# the model. Nothing is downloaded at run time; the recording never leaves the
# computer.
Step "Adding whisper.cpp $WhisperBuild for on-device voice input"
$WhisperExtract = Join-Path $Work 'whisper'
if (Test-Path -LiteralPath $WhisperExtract) { Remove-Item -LiteralPath $WhisperExtract -Recurse -Force }
[IO.Compression.ZipFile]::ExtractToDirectory($WhisperZip, $WhisperExtract)
$whisperCli = Get-ChildItem -LiteralPath $WhisperExtract -Recurse -Filter 'whisper-cli.exe' | Select-Object -First 1
if (-not $whisperCli) { Fail 'the whisper.cpp archive has no whisper-cli.exe' }
$WhisperBin = Join-Path $ServerDir 'resources\bin\whisper'
$WhisperModels = Join-Path $ServerDir 'resources\models\whisper'
foreach ($dir in @($WhisperBin, $WhisperModels)) {
    if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force }
    New-Item -ItemType Directory -Force $dir | Out-Null
}
Copy-Item -LiteralPath $whisperCli.FullName -Destination $WhisperBin
Get-ChildItem -LiteralPath $whisperCli.DirectoryName -Filter '*.dll' | ForEach-Object {
    Copy-Item -LiteralPath $_.FullName -Destination $WhisperBin
}
$zip = [IO.Compression.ZipFile]::OpenRead($VcRuntimeZip)
try {
    foreach ($dll in $VcRuntimeDlls) {
        # The package also has debug builds, which may not be shipped.
        $entries = @($zip.Entries | Where-Object { $_.Name -eq $dll -and $_.FullName -notmatch 'debug_nonredist' })
        if ($entries.Count -ne 1) { Fail "the Visual C++ runtime package has $($entries.Count) copies of $dll, expected 1" }
        [IO.Compression.ZipFileExtensions]::ExtractToFile($entries[0], (Join-Path $WhisperBin $dll), $true)
    }
} finally { $zip.Dispose() }
Copy-Item -LiteralPath $WhisperModel -Destination $WhisperModels
# The build PC may have runtime DLLs in System32 that other PCs lack, so check
# the import tables too: --help alone passes here and then fails for the user.
Invoke-Tool 'python' @('-I', (Join-Path $Tools 'check-dll-imports.py'), $WhisperBin)
# The engine must start: --help exits 0 only when every DLL it needs loads.
$whisperHelp = Start-Process -FilePath (Join-Path $WhisperBin 'whisper-cli.exe') -ArgumentList '--help' -NoNewWindow -Wait -PassThru -RedirectStandardOutput (Join-Path $Work 'whisper-help.txt') -RedirectStandardError (Join-Path $Work 'whisper-help.err')
if ($whisperHelp.ExitCode -ne 0) { Fail "whisper-cli.exe does not start (exit $($whisperHelp.ExitCode))" }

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
& (Join-Path $ScriptDir 'installer\write-file-list.ps1') -Stage $Stage
if ($StageOnly) { exit 0 }

# --- 13. The installer ----------------------------------------------------------------------------------
Step 'Building the installer'
$Setup = Join-Path $Dist "Roo-$RooVersion-x64-setup.exe"
if (Test-Path -LiteralPath $Setup) { Remove-Item -LiteralPath $Setup -Force }
# Setup may promise that tabs come back after an update only when the packed
# browser knows the launcher's switch for it.
$TabsOption = @()
if ([RooBytes]::Count($ChromeDll, 'roo-restore-tabs-once') -gt 0) { $TabsOption = @('/DRestoresTabs=1') }
else { Write-Host 'This browser does not restore tabs after an update; Setup will not promise it.' }
Invoke-Tool $Iscc (@('/Q', "/DRooVersion=$RooVersion", "/DRooVersionQuad=$RooVersionQuad",
                    "/DStageDir=$Stage", "/DOutputDir=$Dist") + $TabsOption + (Join-Path $ScriptDir 'roo.iss'))
if (-not (Test-Path -LiteralPath $Setup)) { Fail "Inno Setup did not produce $Setup" }

$item = Get-Item -LiteralPath $Setup
$setupSha256 = Get-Sha256 $Setup
Write-Host ''
Write-Host "Installer: $($item.FullName)"
Write-Host ("Size:      {0:N0} bytes" -f $item.Length)
Write-Host "SHA-256:   $setupSha256"
# For a following workflow step: steps.<id>.outputs.setup / .sha256
if ($env:GITHUB_OUTPUT) {
    [IO.File]::AppendAllText($env:GITHUB_OUTPUT, "setup=$($item.FullName)`nsha256=$setupSha256`n", (New-Object Text.UTF8Encoding $false))
}
exit 0
