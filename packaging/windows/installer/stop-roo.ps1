# Copyright 2026 Roo contributors
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Closes a running Roo before setup replaces its files. roo.iss runs it from
# its temporary folder:
#
#   stop-roo.ps1 -Dir <install folder>          close Roo; exit 0 when stopped
#   stop-roo.ps1 -Dir <install folder> -Check   exit 2 when Roo is running
#
# The browser is asked to quit first, so it saves the session, and the next
# start of Roo brings its tabs back; the launcher then stops the server and
# exits. Whatever still runs from the install folder after the grace period is
# stopped by force.
# Only processes whose program lives in the install folder are touched.

param(
  [Parameter(Mandatory = $true)][string]$Dir,
  [switch]$Check,
  [int]$Grace = 20
)

$ErrorActionPreference = 'SilentlyContinue'
$prefix = $Dir.TrimEnd('\') + '\'

function Get-RooProcesses {
  $found = @(Get-CimInstance -ClassName Win32_Process | Where-Object {
    $_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)
  })
  return ,$found
}

function Wait-RooExit([int]$Seconds) {
  $deadline = (Get-Date).AddSeconds($Seconds)
  while ((Get-Date) -lt $deadline -and (Get-RooProcesses).Count -gt 0) {
    Start-Sleep -Milliseconds 500
  }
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
    & taskkill.exe /PID $Process.ProcessId *> $null
  }
}

# Tells the launcher to bring the tabs back at the next start, whatever the
# startup setting is (RestoreTabsOnce in RooLauncher.cs).
function Request-Tabs {
  foreach ($d in $script:Profiles) {
    try { [IO.File]::WriteAllText($d + '\restore-tabs-once', '') } catch {}
  }
}

$running = Get-RooProcesses
if ($Check) { if ($running.Count -gt 0) { exit 2 } else { exit 0 } }
if ($running.Count -eq 0) { exit 0 }

foreach ($p in $running) {
  if ($p.Name -ieq 'RooNav.exe') { Stop-Browser $p }
}
Wait-RooExit $Grace

foreach ($p in (Get-RooProcesses)) { & taskkill.exe /F /T /PID $p.ProcessId *> $null }
Wait-RooExit 15

if (-not ((Get-RooProcesses) | Where-Object { $_.Name -ieq 'RooNav.exe' })) { Request-Tabs }
if ((Get-RooProcesses).Count -gt 0) { exit 1 }
exit 0
