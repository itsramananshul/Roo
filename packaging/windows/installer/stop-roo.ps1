# Copyright 2026 Roo contributors
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Closes a running Roo before setup replaces its files. roo.iss runs it from
# its temporary folder:
#
#   stop-roo.ps1 -Dir <install folder>          close Roo; exit 0 when stopped
#   stop-roo.ps1 -Dir <install folder> -Check   exit 2 when Roo is running
#
# The browser's windows are closed first, the way a user would, so it saves
# the session; the launcher then stops the server and exits. Whatever still
# runs from the install folder after the grace period is stopped by force.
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

$running = Get-RooProcesses
if ($Check) { if ($running.Count -gt 0) { exit 2 } else { exit 0 } }
if ($running.Count -eq 0) { exit 0 }

foreach ($p in $running) {
  if ($p.Name -ieq 'RooNav.exe') { & taskkill.exe /PID $p.ProcessId *> $null }
}
Wait-RooExit $Grace

foreach ($p in (Get-RooProcesses)) { & taskkill.exe /F /T /PID $p.ProcessId *> $null }
Wait-RooExit 15

if ((Get-RooProcesses).Count -gt 0) { exit 1 }
exit 0
