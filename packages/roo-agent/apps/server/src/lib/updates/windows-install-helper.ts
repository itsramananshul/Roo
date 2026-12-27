/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * The Windows install helper: a PowerShell script the server writes next to
 * the downloaded setup program and starts hidden, because the setup program
 * can only replace Roo's files once Roo (browser, launcher and this server)
 * has stopped.
 *
 *   check the setup program is Roo's -> close the browser (as a user would,
 *   then by force after the grace period) -> wait for everything running
 *   from the install folder to exit -> run setup silently into that folder
 *   -> check the installed version -> relaunch Roo
 *
 * The setup program is Roo's Inno Setup installer (packaging/windows/roo.iss),
 * which upgrades in place and rolls itself back on failure. A per-user
 * install is updated silently with /CURRENTUSER and no elevation. An
 * all-users install (under Program Files) is updated with /ALLUSERS, which
 * makes Windows show its UAC prompt; if the user declines, the update fails
 * with a message asking for the new installer to be downloaded and run as
 * administrator. A setup program that is not Roo's is rejected before Roo is
 * asked to close. If Roo was closed and the update then fails, the installed
 * Roo is relaunched. Only the install folder's processes, the setup program
 * and the helper's own log/result files are touched; %LOCALAPPDATA%\Roo
 * (profile, database, logs) is never read or written.
 *
 * Inputs arrive through the environment:
 *
 *   ROO_UPDATE_INSTALLER    downloaded Roo-<ver>-x64-setup.exe (required)
 *   ROO_UPDATE_TARGET       install folder holding Roo.exe (required)
 *   ROO_UPDATE_ALLUSERS     1 for an install under Program Files: run setup
 *                           elevated with /ALLUSERS (set by installer.ts)
 *   ROO_UPDATE_VERSION      version Roo.exe must report afterwards (optional)
 *   ROO_UPDATE_LOG          log file (default: next to the installer)
 *   ROO_UPDATE_RESULT       one-line JSON result file (optional)
 *   ROO_UPDATE_RELAUNCH     1 to start Roo.exe afterwards (default 1)
 *   ROO_UPDATE_QUIT_GRACE   seconds to wait for a clean quit (default 60)
 *   ROO_UPDATE_PRODUCT      product name the setup program must carry
 *                           (default Roo; tests only)
 *   ROO_UPDATE_RUNNER       command run instead of the setup program, given
 *                           the setup path and its arguments (tests only)
 *
 * Written for Windows PowerShell 5.1, which every supported Windows has.
 */

export const WINDOWS_INSTALL_HELPER_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'

$Installer = $env:ROO_UPDATE_INSTALLER
$Target = $env:ROO_UPDATE_TARGET
if ($Target) { $Target = $Target.TrimEnd('\') }
$Version = $env:ROO_UPDATE_VERSION
$Log = $env:ROO_UPDATE_LOG
if (-not $Log) { $Log = [string]$Installer + '.install.log' }
$Result = $env:ROO_UPDATE_RESULT
$Relaunch = $env:ROO_UPDATE_RELAUNCH
if (-not $Relaunch) { $Relaunch = '1' }
$Grace = 60
if ($env:ROO_UPDATE_QUIT_GRACE) { $Grace = [int]$env:ROO_UPDATE_QUIT_GRACE }
$Product = $env:ROO_UPDATE_PRODUCT
if (-not $Product) { $Product = 'Roo' }
$Runner = $env:ROO_UPDATE_RUNNER
$AllUsers = $env:ROO_UPDATE_ALLUSERS -eq '1'
$script:Stopped = $false

function Write-Log([string]$Message) {
  try {
    $line = '[' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '] ' + $Message
    [IO.File]::AppendAllText($Log, $line + [Environment]::NewLine, (New-Object Text.UTF8Encoding $false))
  } catch {}
}

function Write-Result([string]$Outcome, [string]$Reason) {
  if (-not $Result) { return }
  $json = [pscustomobject]@{
    result = $Outcome
    reason = $Reason
    at = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
    target = [string]$Target
    version = [string]$Version
  } | ConvertTo-Json -Compress
  [IO.File]::WriteAllText($Result, $json, (New-Object Text.UTF8Encoding $false))
}

function Start-Roo {
  $exe = Join-Path $Target 'Roo.exe'
  if ($Relaunch -eq '1' -and (Test-Path -LiteralPath $exe -PathType Leaf)) {
    try { Start-Process -FilePath $exe -WorkingDirectory $Target | Out-Null }
    catch { Write-Log ('could not relaunch Roo: ' + $_.Exception.Message) }
  }
}

function Fail([string]$Message) {
  Write-Log ('FAILED: ' + $Message)
  Write-Result 'failed' $Message
  if ($script:Stopped) { Start-Roo }
  exit 1
}

# Runs a console tool with no window and ignores its output.
function Invoke-Quiet([string]$Exe, [string]$Arguments) {
  $psi = New-Object Diagnostics.ProcessStartInfo $Exe, $Arguments
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $p = [Diagnostics.Process]::Start($psi)
  $null = $p.StandardOutput.ReadToEnd()
  $null = $p.StandardError.ReadToEnd()
  $p.WaitForExit()
  return $p.ExitCode
}

# Every process whose program lives in the install folder: the launcher, the
# browser and its helpers, the agent server.
function Get-RooProcesses {
  $prefix = $Target + '\'
  $found = @(Get-CimInstance -ClassName Win32_Process | Where-Object {
    $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)
  })
  # The leading comma keeps a one-item result an array: PowerShell would
  # otherwise unroll it into a bare CIM object, which has no .Count.
  return ,$found
}

$script:Profiles = @()

# Asks the browser to quit as a whole, the way its own Exit does, so all windows
# of all profiles stay in the saved session. Closing the windows one by one
# would keep only the last one; that is the fallback.
function Stop-Browser($Process) {
  $line = [string]$Process.CommandLine
  if ($line -match '--type=') { return }
  $q = [char]34
  if ($line -match ('--user-data-dir=' + $q + '?(.+?)(?:' + $q + '|\s--|$)')) { $script:Profiles += $Matches[1].TrimEnd('\', ' ') }
  try {
    if ($line -notmatch '--remote-debugging-port=(\d+)') { throw 'no DevTools port' }
    $browser = Invoke-RestMethod -Uri ('http://127.0.0.1:' + $Matches[1] + '/json/version') -TimeoutSec 5
    $socket = New-Object Net.WebSockets.ClientWebSocket
    $limit = (New-Object Threading.CancellationTokenSource 5000).Token
    $socket.ConnectAsync([Uri]$browser.webSocketDebuggerUrl, $limit).Wait()
    $bytes = [Text.Encoding]::ASCII.GetBytes((ConvertTo-Json @{ id = 1; method = 'Browser.close' }))
    $socket.SendAsync((New-Object 'ArraySegment[byte]' (, $bytes)), 'Text', $true, $limit).Wait()
  } catch {
    $null = Invoke-Quiet 'taskkill.exe' ('/PID ' + $Process.ProcessId)
  }
}

# Tells the launcher to bring the tabs back at the next start, whatever the
# startup setting is (RestoreTabsOnce in RooLauncher.cs).
function Request-Tabs {
  foreach ($d in $script:Profiles) {
    try { [IO.File]::WriteAllText($d + '\restore-tabs-once', '') } catch {}
  }
}

# One update at a time for an install folder. A second helper (Install clicked
# in two windows) would report a failure and start Roo in the middle of the
# first one's setup.
$only = New-Object Threading.Mutex($false, ('Local\RooUpdate-' + ([string]$Target).ToLowerInvariant().Replace('\', '/')))
try { $mine = $only.WaitOne(0) } catch [Threading.AbandonedMutexException] { $mine = $true }
if (-not $mine) {
  Write-Log 'another update of this Roo is already running'
  exit 0
}

try {
  if (-not $Installer -or -not (Test-Path -LiteralPath $Installer -PathType Leaf)) {
    Fail ('Installer not found: ' + $Installer)
  }
  if (-not $Target -or -not (Test-Path -LiteralPath (Join-Path $Target 'Roo.exe') -PathType Leaf)) {
    Fail ('No Roo.exe in ' + $Target)
  }
  # Inno Setup pads the setup program's version strings with spaces to a
  # fixed width ("Roo" is stored as "Roo" plus 57 spaces), so compare trimmed.
  $productName = ([string][Diagnostics.FileVersionInfo]::GetVersionInfo($Installer).ProductName).Trim()
  if ($productName -ne $Product) {
    Fail ('Not a Roo installer (product "' + $productName + '")')
  }
  Write-Log ('installing ' + $Installer + ' into ' + $Target)

  $running = Get-RooProcesses
  if ($running.Count -gt 0) {
    $script:Stopped = $true
    # The launcher stops the server and exits by itself once the browser has
    # quit.
    foreach ($p in $running) {
      if ($p.Name -ieq 'RooNav.exe') { Stop-Browser $p }
    }
    $deadline = (Get-Date).AddSeconds($Grace)
    while ((Get-Date) -lt $deadline -and (Get-RooProcesses).Count -gt 0) {
      Start-Sleep -Milliseconds 500
    }
    $left = Get-RooProcesses
    if ($left.Count -gt 0) {
      Write-Log ('stopping ' + $left.Count + ' process(es) that did not quit')
      foreach ($p in $left) { $null = Invoke-Quiet 'taskkill.exe' ('/F /T /PID ' + $p.ProcessId) }
      $deadline = (Get-Date).AddSeconds(15)
      while ((Get-Date) -lt $deadline -and (Get-RooProcesses).Count -gt 0) {
        Start-Sleep -Milliseconds 500
      }
    }
    if (-not ((Get-RooProcesses) | Where-Object { $_.Name -ieq 'RooNav.exe' })) { Request-Tabs }
    if ((Get-RooProcesses).Count -gt 0) { Fail 'Roo did not stop' }
    Write-Log 'Roo stopped'
  }

  $setupLog = Join-Path (Split-Path -Parent $Log) 'setup.log'
  $arguments = '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP- /NOCANCEL /DIR="' + $Target + '" /LOG="' + $setupLog + '"'
  if ($AllUsers) {
    $arguments += ' /ALLUSERS'
  } else {
    $arguments += ' /CURRENTUSER'
  }
  $exe = $Installer
  if ($Runner) {
    $exe = $Runner
    $arguments = '"' + $Installer + '" ' + $arguments
  }
  if ($AllUsers -and -not $Runner) {
    Write-Log 'running setup elevated (/ALLUSERS)'
    try {
      $setup = Start-Process -FilePath $exe -ArgumentList $arguments -Verb RunAs -Wait -PassThru
    } catch {
      Write-Log ('elevating setup failed: ' + $_.Exception.Message)
      Fail ('Administrator approval was needed to update Roo in ' + $Target + '. Download the new installer from the release page and run it as administrator.')
    }
  } else {
    # The test runner stands in for setup and must not trigger UAC.
    $setup = Start-Process -FilePath $exe -ArgumentList $arguments -WindowStyle Hidden -Wait -PassThru
  }
  if (-not $setup -or $setup.ExitCode -ne 0) {
    $code = 'unknown'
    if ($setup) { $code = [string]$setup.ExitCode }
    Fail ('Setup exited with code ' + $code + '; see ' + $setupLog)
  }
  if ($Version) {
    $got = [Diagnostics.FileVersionInfo]::GetVersionInfo((Join-Path $Target 'Roo.exe')).ProductVersion
    if ($got -ne $Version) { Fail ('Installed Roo.exe reports version ' + $got + ', expected ' + $Version) }
  }
  Write-Log 'installed'
  Write-Result 'ok' 'installed'
  Remove-Item -LiteralPath $Installer -Force -ErrorAction SilentlyContinue
  $script:Stopped = $true
  Start-Roo
  exit 0
} catch {
  Fail ('Unexpected error: ' + $_.Exception.Message)
}
`
