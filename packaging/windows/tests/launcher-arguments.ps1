# Checks what Roo.exe passes on to the browser when Windows starts it from the
# taskbar jump list. Compiles the launcher with a stand-in browser in a new
# temporary folder; no real browser, server or window is started, and the user's
# shortcuts and registry are left alone.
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
    # The real launcher also checks this user's shortcuts and browser registration.
    foreach ($step in 'StampShortcutsInBackground().Join(2000);', 'RouteBrowserRegistrationThroughLauncher();') {
        if (-not $source.Contains($step)) { throw "cannot switch off $step" }
        $source = $source.Replace($step, '')
    }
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

    # The first start clears the logs of earlier versions, and only those.
    $old = 'logs\launcher.log', 'logs\server.log', 'data\execution\roo-server.log', 'data\execution\roo-server.log.old',
        'data\execution\browseros-server.log', 'data\execution\browseros-server.log.old'
    $kept = 'logs\mine.log', 'data\execution\notes.log', 'data\db\roo.sqlite', 'updates\install.log', 'server.log'
    function Set-Old([string[]]$Names) {
        foreach ($name in $Names) {
            New-Item -ItemType Directory -Force (Split-Path "$root\data\$name") | Out-Null
            [IO.File]::WriteAllText("$root\data\$name", 'OLD')
        }
    }
    function Get-Old([string[]]$Names) {
        @($Names | Where-Object { (Test-Path "$root\data\$_") -and [IO.File]::ReadAllText("$root\data\$_").Contains('OLD') })
    }
    Set-Old ($old + $kept)
    $held = [IO.File]::Open("$root\data\logs\server.log", 'Open', 'Read', 'ReadWrite')
    try { [void](Start-Roo '') } finally { $held.Dispose() }
    Check 'a log in use is tried again on the next start' ((Get-Old $old) -contains 'logs\server.log') ((Get-Old $old) -join ', ')
    # Only what is left is tried again: a log that was cleared stays from then on.
    Set-Old 'logs\launcher.log', 'data\execution\roo-server.log'
    [void](Start-Roo '')
    Check 'the log is cleared then, and no other' (((Get-Old $old) -join ', ') -eq 'logs\launcher.log, data\execution\roo-server.log') ((Get-Old $old) -join ', ')
    Check 'other files are kept' ((Get-Old $kept).Count -eq $kept.Count) ((Get-Old $kept) -join ', ')
    Set-Old $old
    [void](Start-Roo '')
    Check 'old logs are cleared only once' ((Get-Old $old).Count -eq $old.Count) ((Get-Old $old) -join ', ')
    # An empty marker is one that was cut off while it was written, not "done".
    [IO.File]::WriteAllText("$root\data\old-logs-cleared", '')
    [void](Start-Roo '')
    Check 'an empty marker does not mean cleared' ((Get-Old $old).Count -eq 0) ((Get-Old $old) -join ', ')
    $marker = [IO.File]::ReadAllText("$root\data\old-logs-cleared").Trim()
    Check 'the marker says so once all are cleared' ($marker -eq 'all cleared') $marker
    Set-Old $old
    # A folder that is a link: nothing is deleted where it leads.
    Remove-Item "$root\data\old-logs-cleared"
    Move-Item "$root\data\logs" "$root\data\away"
    New-Item -ItemType Junction -Path "$root\data\logs" -Target "$root\data\away" | Out-Null
    [void](Start-Roo '')
    Check 'old logs stay where a link leads' (((Get-Old $old) -join ', ') -eq 'logs\launcher.log, logs\server.log') ((Get-Old $old) -join ', ')
    [IO.Directory]::Delete("$root\data\logs")
    Move-Item "$root\data\away" "$root\data\logs"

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
            foreach ($page in 'app.html', 'app.html#/settings/default-browser', 'app.html#/home/chat?conversationId=3f2a-9c') {
                $line = Start-Roo "$common --win-jumplist-action=recently-closed chrome-extension://test/$page"
                Check "$state, Roo's own page $page" ($line.EndsWith(" --single-argument chrome-extension://test/$page")) $line
            }
            # `?q=` would send the agent a message; the rest never come from the jump list.
            foreach ($page in 'chrome-extension://test/app.html#/home/chat?q=hello',
                'chrome-extension://test/app.html#/home/chat?conversationId=1&q=hello',
                'chrome-extension://test/app.html?q=hello#/home/chat', 'chrome-extension://test/sidepanel.html',
                'chrome-extension://test.other/app.html', 'chrome-extension://other/app.html',
                'chrome://settings/', 'javascript:alert(1)', 'data:text/html,x') {
                $line = Start-Roo "$common --win-jumplist-action=recently-closed $page"
                Check "$state, not opened: $page" (-not $line.Contains('--single-argument') -and -not $line.Contains($page)) $line
            }
            foreach ($arguments in 'chrome-extension://test/app.html', "$common chrome-extension://test/app.html",
                '--single-argument chrome-extension://test/app.html',
                '--single-argument chrome-extension://test/app.html --win-jumplist-action=recently-closed') {
                $line = Start-Roo $arguments
                Check "$state, Roo's own page only from the jump list" (-not $line.Contains('chrome-extension:')) $line
            }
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
