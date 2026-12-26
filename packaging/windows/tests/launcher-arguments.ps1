# Checks what Roo.exe passes on to the browser when Windows starts it from the
# taskbar jump list. Compiles the launcher with a stand-in browser in a new
# temporary folder; no real browser, server or window is started.
#   powershell -NoProfile -ExecutionPolicy Bypass -File launcher-arguments.ps1
$ErrorActionPreference = 'Stop'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$root = Join-Path ([IO.Path]::GetTempPath()) ('roo-launcher-args-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
$app = Join-Path $root 'app'
$seen = Join-Path $root 'seen.txt'
$failed = 0
New-Item -ItemType Directory -Force "$app\browser", "$app\server\resources\bin" | Out-Null
try {
    $source = [IO.File]::ReadAllText((Join-Path $PSScriptRoot '..\launcher\RooLauncher.cs')).
        Replace('@ROO_VERSION_QUAD@', '0.0.0.0').Replace('@ROO_VERSION@', '0.0.0').
        Replace('@CHROMIUM_VERSION@', '0').Replace('@ROO_EXTENSION_ID@', 'test')
    [IO.File]::WriteAllText("$root\Launcher.cs", $source)
    [IO.File]::WriteAllText("$root\Browser.cs", @'
class P { static void Main() {
  System.IO.File.WriteAllText(System.Environment.GetEnvironmentVariable("ROO_TEST_SEEN"), System.Environment.CommandLine);
} }
'@)
    & $csc /nologo /target:winexe "/out:$app\Roo.exe" "$root\Launcher.cs"
    if ($LASTEXITCODE) { throw 'the launcher does not compile' }
    & $csc /nologo /target:winexe "/out:$app\browser\RooNav.exe" "$root\Browser.cs"
    if ($LASTEXITCODE) { throw 'the stand-in browser does not compile' }
    Copy-Item "$app\browser\RooNav.exe" "$app\server\resources\bin\roo-server.exe"

    $env:ROO_TEST_SEEN = $seen
    $env:ROO_DATA_ROOT = "$root\data"
    $env:ROO_PROFILE_DIR = "$root\data\profile"
    $env:ROO_NO_DIALOG = '1'

    # Returns the command line the browser got.
    function Start-Roo([string]$Arguments) {
        if (Test-Path $seen) { Remove-Item $seen }
        $start = @{ FilePath = "$app\Roo.exe"; PassThru = $true }
        if ($Arguments) { $start.ArgumentList = $Arguments }
        $p = Start-Process @start
        if (-not $p.WaitForExit(20000)) { Stop-Process -Id $p.Id; throw 'the launcher did not exit' }
        for ($i = 0; $i -lt 50 -and -not (Test-Path $seen); $i++) { Start-Sleep -Milliseconds 100 }
        [IO.File]::ReadAllText($seen)
    }
    function Check([string]$Name, [bool]$Ok, [string]$Line) {
        if ($Ok) { Write-Host "PASS $Name" } else { Write-Host "FAIL $Name`n     $Line"; $script:failed++ }
    }

    $common = "--user-data-dir=`"$root\data\profile`" --profile-directory=`"Profile 2`""
    foreach ($running in $false, $true) {
        $state = if ($running) { 'Roo open' } else { 'Roo closed' }
        $lock = $null
        if ($running) { $lock = [IO.File]::Open("$root\data\profile\lockfile", 'Create', 'ReadWrite', 'None') }
        try {
            $line = Start-Roo ''
            Check "$state, plain start" (-not $line.Contains('--incognito') -and -not $line.Contains('--profile-directory')) $line
            $line = Start-Roo "$common --incognito"
            Check "$state, New Incognito window" ($line.Contains(' --incognito') -and $line.Contains('"--profile-directory=Profile 2"')) $line
            $line = Start-Roo "$common --win-jumplist-action=most-visited https://example.com/a?b=1"
            Check "$state, a Most visited page" ($line.Contains('--win-jumplist-action=most-visited') -and $line.EndsWith(' --single-argument https://example.com/a?b=1')) $line
            $line = Start-Roo '--load-extension=C:\x --profile-directory=..\other --incognito'
            Check "$state, other switches are left out" ($line.Contains('--incognito') -and -not $line.Contains('load-extension') -and -not $line.Contains('other')) $line
            $line = Start-Roo '--single-argument https://example.com/ --incognito'
            Check "$state, a link cannot add switches" ($line.EndsWith(' --single-argument https://example.com/ --incognito') -and $line.IndexOf('--incognito') -eq $line.LastIndexOf('--incognito')) $line
        } finally { if ($lock) { $lock.Dispose() } }
    }
} finally {
    Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}
if ($failed) { Write-Host "$failed failed"; exit 1 }
Write-Host 'all passed'
