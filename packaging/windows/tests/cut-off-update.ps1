# Checks that Roo.exe starts a complete version whatever an update that was cut
# off left on the disk (the table in README.md). Compiles two versions of the
# launcher with a stand-in browser in a new temporary folder; no real browser,
# server or window is started, and the user's shortcuts and registry are left
# alone.
#   powershell -NoProfile -ExecutionPolicy Bypass -File cut-off-update.ps1
$ErrorActionPreference = 'Stop'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$root = Join-Path ([IO.Path]::GetTempPath()) ('roo-cut-off-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
$app = Join-Path $root 'app'
$seen = Join-Path $root 'seen.txt'
$failed = 0
New-Item -ItemType Directory -Force $root | Out-Null
try {
    $source = [IO.File]::ReadAllText((Join-Path $PSScriptRoot '..\launcher\RooLauncher.cs')).
        Replace('@CHROMIUM_VERSION@', '0').Replace('@ROO_EXTENSION_ID@', 'test')
    # The real launcher also checks this user's shortcuts and browser registration.
    foreach ($step in 'StampShortcutsInBackground().Join(2000);', 'RouteBrowserRegistrationThroughLauncher();') {
        if (-not $source.Contains($step)) { throw "cannot switch off $step" }
        $source = $source.Replace($step, '')
    }
    $mutex = 'Global\RooSetup-test-' + [guid]::NewGuid()
    $source = $source -replace 'SetupMutexName = "[^"]+"', ('SetupMutexName = "' + $mutex.Replace('\', '\\') + '"')
    [IO.File]::WriteAllText("$root\Browser.cs", @'
using System; using System.IO;
class P { static void Main() {
  string folder = AppDomain.CurrentDomain.BaseDirectory;
  File.WriteAllText(Environment.GetEnvironmentVariable("ROO_TEST_SEEN"), File.ReadAllText(Path.Combine(folder, "version.txt")) + "|" + Environment.CommandLine);
} }
'@)
    & $csc /nologo /target:winexe "/out:$root\browser.exe" "$root\Browser.cs"
    if ($LASTEXITCODE) { throw 'the stand-in browser does not compile' }
    foreach ($v in 'old', 'new') {
        $number = if ($v -eq 'old') { '0.0.1' } else { '0.0.2' }
        [IO.File]::WriteAllText("$root\$v.cs", $source.Replace('@ROO_VERSION_QUAD@', "$number.0").Replace('@ROO_VERSION@', $number))
        & $csc /nologo /target:winexe "/out:$root\$v.exe" "$root\$v.cs"
        if ($LASTEXITCODE) { throw 'the launcher does not compile' }
    }

    $env:ROO_TEST_SEEN = $seen
    $env:ROO_DATA_ROOT = "$root\data"
    $env:ROO_PROFILE_DIR = "$root\data\profile"
    $env:ROO_NO_DIALOG = '1'

    # One of Roo's folders in the given version; an unfinished one has no programs.
    function New-Part([string]$Path, [string]$Version, [switch]$Unfinished) {
        New-Item -ItemType Directory -Force "$Path\resources\bin" | Out-Null
        [IO.File]::WriteAllText("$Path\version.txt", $Version)
        if ($Unfinished) { return }
        if ($Path.EndsWith('browser')) { Copy-Item "$root\browser.exe" "$Path\RooNav.exe" }
        if ($Path.EndsWith('server')) { Copy-Item "$root\browser.exe" "$Path\resources\bin\roo-server.exe"; Copy-Item "$Path\version.txt" "$Path\resources\bin" }
    }
    # Starts Roo.exe and checks which version runs and is in place afterwards.
    function Check([string]$Name, [string]$Launcher, [string]$Want, [string]$Arguments = '') {
        Copy-Item "$root\$Launcher.exe" "$app\Roo.exe"
        if (Test-Path "$app\roo-previous-1") { Copy-Item "$root\old.exe" "$app\roo-previous-1\Roo.exe" }
        if (Test-Path $seen) { Remove-Item $seen }
        $start = @{ FilePath = "$app\Roo.exe"; PassThru = $true }
        if ($Arguments) { $start.ArgumentList = $Arguments }
        $p = Start-Process @start
        if (-not $p.WaitForExit(30000)) { Stop-Process -Id $p.Id; throw 'the launcher did not exit' }
        $limit = (Get-Date).AddSeconds($(if ($Want) { 20 } else { 2 }))
        do {
            Start-Sleep -Milliseconds 200
            $line = try { [IO.File]::ReadAllText($seen) } catch { '' }
        } while (-not $line.Contains("$Want|") -and (Get-Date) -lt $limit)
        $places = @(foreach ($part in 'browser', 'server', 'extension') { try { [IO.File]::ReadAllText("$app\$part\version.txt") } catch { 'none' } }) -join ' '
        $number = (Get-Item "$app\Roo.exe").VersionInfo.ProductVersion
        $ok = if ($Want) {
            $line.StartsWith("$Want|") -and $places -eq "$Want $Want $Want" -and $line.TrimEnd().EndsWith($Arguments) -and
                $number.StartsWith($(if ($Want -eq 'old') { '0.0.1' } else { '0.0.2' })) -and -not (Test-Path "$app\*.complete")
        } else { -not $line -and (Test-Path "$app\roo-previous-1.complete") }
        if ($ok) { Write-Host "PASS $Name" } else { Write-Host "FAIL $Name`n     ran: $line in place: $places Roo.exe: $number"; $script:failed++ }
        # The launcher ends right after its browser and server; let go of the files.
        for ($i = 0; $i -lt 50 -and (Test-Path $app); $i++) { Remove-Item -LiteralPath $app -Recurse -Force -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 100 }
    }
    function Set-Mark { [IO.File]::WriteAllText("$app\roo-previous-1.complete", '') }
    $parts = 'browser', 'server', 'extension'

    foreach ($part in $parts) { New-Part "$app\$part" 'old'; }
    New-Item -ItemType Directory "$app\roo-previous-1" | Out-Null; Set-Mark
    Check 'marked, nothing moved yet' 'old' 'old'

    New-Part "$app\roo-previous-1\browser" 'old'; New-Part "$app\server" 'old'; New-Part "$app\extension" 'old'; Set-Mark
    Check 'one folder moved' 'new' 'old'

    foreach ($part in $parts) { New-Part "$app\roo-previous-1\$part" 'old' }; Set-Mark
    Check 'all folders moved' 'new' 'old'

    foreach ($part in $parts) { New-Part "$app\roo-previous-1\$part" 'old' }; New-Part "$app\browser" 'new'; New-Part "$app\server" 'new' -Unfinished; Set-Mark
    Check 'part of the new version copied' 'new' 'old' '--single-argument https://example.com/a?b=1'

    foreach ($part in $parts) { New-Part "$app\roo-previous-1\$part" 'old'; New-Part "$app\$part" 'new' }; Set-Mark
    Check 'all of the new version copied, not marked as complete' 'new' 'old'

    New-Part "$app\browser" 'old'; New-Part "$app\roo-old-1\browser" 'new'
    foreach ($part in 'server', 'extension') { New-Part "$app\roo-previous-1\$part" 'old'; New-Part "$app\$part" 'new' }; Set-Mark
    Check 'cut off while the old version was put back' 'new' 'old'

    foreach ($part in $parts) { New-Part "$app\roo-previous-1\$part" 'old'; New-Part "$app\$part" 'new' }
    Check 'the new version is complete, the old one still whole' 'new' 'new'

    foreach ($part in $parts) { New-Part "$app\roo-previous-1\$part" 'old' -Unfinished; New-Part "$app\$part" 'new' }
    Check 'the new version is complete, the old one half deleted' 'new' 'new'

    foreach ($part in $parts) { New-Part "$app\roo-old-1\$part" 'old' -Unfinished; New-Part "$app\$part" 'new' }
    Check 'the new version is complete, the old one renamed and half deleted' 'new' 'new'

    foreach ($part in $parts) { New-Part "$app\roo-previous-1\$part" 'old' }; New-Part "$app\browser" 'new'; Set-Mark
    $setup = New-Object Threading.Mutex $false, $mutex
    try { Check 'Setup is still working' 'new' '' } finally { $setup.Dispose() }
} finally {
    Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}
if ($failed) { Write-Host "$failed failed"; exit 1 }
Write-Host 'all passed'
