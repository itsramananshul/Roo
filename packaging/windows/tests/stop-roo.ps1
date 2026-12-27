# Checks stop-roo.ps1 ends Roo without ending the programs Roo started.
# Chromium starts a downloaded installer as its child, and Setup runs stop-roo.ps1
# as its child: ending Roo's process tree would end Setup too. Compiles two
# sleeping stand-ins in a new temporary folder; no real browser, setup, server
# or window is started.
#   powershell -NoProfile -ExecutionPolicy Bypass -File stop-roo.ps1
$ErrorActionPreference = 'Stop'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$root = Join-Path ([IO.Path]::GetTempPath()) ('roo-stop-roo-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
$app = Join-Path $root 'app'
$outside = Join-Path $root 'outside'
$stopRoo = Join-Path $PSScriptRoot '..\installer\stop-roo.ps1'
$failed = 0
$browser = $null
$setup = $null
New-Item -ItemType Directory -Force $app, $outside | Out-Null
try {
    [IO.File]::WriteAllText("$root\Sleeper.cs", @'
using System; using System.Diagnostics; using System.Threading;
class P { static int Main(string[] args) {
  try { if (args.Length > 0) Process.Start(new ProcessStartInfo(args[0]) { UseShellExecute = false }).Dispose(); } catch {}
  Thread.Sleep(60000);
  return 0;
} }
'@)
    & $csc /nologo /target:winexe "/out:$outside\Setup.exe" "$root\Sleeper.cs"
    if ($LASTEXITCODE) { throw 'the setup stand-in does not compile' }
    & $csc /nologo /target:winexe "/out:$app\RooNav.exe" "$root\Sleeper.cs"
    if ($LASTEXITCODE) { throw 'the browser stand-in does not compile' }

    $browser = Start-Process -FilePath "$app\RooNav.exe" -ArgumentList ('"' + "$outside\Setup.exe" + '"') -PassThru
    for ($i = 0; $i -lt 50 -and -not $setup; $i++) {
        $setup = Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -ieq "$outside\Setup.exe" } | Select-Object -First 1
        if (-not $setup) { Start-Sleep -Milliseconds 100 }
    }
    if (-not $setup) { throw 'the setup stand-in did not start' }

    & (Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe') -NoProfile -NonInteractive `
        -ExecutionPolicy Bypass -File $stopRoo -Dir $app -Grace 0
    Start-Sleep -Milliseconds 500
    $browserAlive = $null -ne (Get-Process -Id $browser.Id -ErrorAction SilentlyContinue)
    $setupAlive = $null -ne (Get-Process -Id $setup.ProcessId -ErrorAction SilentlyContinue)
    function Check([string]$Name, [bool]$Ok, [string]$Note) {
        if ($Ok) { Write-Host "PASS $Name" } else { Write-Host "FAIL $Name`n     $Note"; $script:failed++ }
    }
    Check 'Roo is closed' (-not $browserAlive) "RooNav.exe $($browser.Id) is still running"
    Check 'children outside the install folder keep running' $setupAlive "Setup.exe $($setup.ProcessId) was ended with Roo"
} finally {
    foreach ($p in @($setup, $browser)) {
        if (-not $p) { continue }
        $live = Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -eq $p.ProcessId }
        if ($live -and $live.ExecutablePath -and $live.ExecutablePath.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) {
            Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
        }
    }
    Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}
if ($failed) { Write-Host "$failed failed"; exit 1 }
Write-Host 'all passed'
