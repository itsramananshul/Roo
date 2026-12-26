# Copyright 2026 Roo contributors
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Removes the Roo that is installed only for the signed-in user, once Roo has
# been installed for all users. roo.iss passes this file's text to PowerShell
# as a command (so it must not contain double quotes) and runs it as the user
# who started Setup:
#
#   -New <folder>   the all-users install that takes over
#   -Key <subkey>   Roo's uninstall entry, below HKCU
#   -Check          change nothing; exit 2 when the per-user Roo is running
#
# Exit codes: 0 no per-user Roo is left, 1 it could not be removed, 4 Setup
# runs with another Windows account than the one that is signed in, so nothing
# was touched. The per-user Roo's own uninstaller does the removal and keeps
# %LOCALAPPDATA%\Roo (profile, chats, settings), which both installs share.

param([string]$New, [string]$Key, [switch]$Check)

$ErrorActionPreference = 'SilentlyContinue'

# Whoever owns the desktop of this session is the signed-in user.
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$session = (Get-Process -Id $PID).SessionId
$desktop = @(Get-CimInstance Win32_Process -Filter ('Name=''explorer.exe'' AND SessionId=' + $session) |
  Invoke-CimMethod -MethodName GetOwnerSid | ForEach-Object { $_.Sid })
if ($desktop -notcontains $me) { exit 4 }

$entry = 'HKCU:\' + $Key
if (-not (Test-Path -LiteralPath $entry)) { exit 0 }
$copy = Get-ItemProperty -LiteralPath $entry
$old = ([string]$copy.'Inno Setup: App Path').TrimEnd('\')
$uninstaller = ([string]$copy.UninstallString).Trim([char]34)
$New = $New.TrimEnd('\')

function Get-OldProcesses {
  return ,@(Get-CimInstance -ClassName Win32_Process | Where-Object {
    $_.ExecutablePath -and $_.ExecutablePath.StartsWith($old + '\', [StringComparison]::OrdinalIgnoreCase)
  })
}

if ($Check) { if ($old -and (Get-OldProcesses).Count -gt 0) { exit 2 } else { exit 0 } }
if (-not $old -or -not (Test-Path -LiteralPath $uninstaller -PathType Leaf)) { exit 1 }
if (-not (Test-Path -LiteralPath ($New + '\Roo.exe') -PathType Leaf)) { exit 1 }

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

# The uninstaller stops whatever still runs after this.
foreach ($p in (Get-OldProcesses)) {
  if ($p.Name -ieq 'RooNav.exe') { Stop-Browser $p }
}
$deadline = (Get-Date).AddSeconds(20)
while ((Get-Date) -lt $deadline -and (Get-OldProcesses).Count -gt 0) { Start-Sleep -Milliseconds 500 }
Request-Tabs

function Test-Old([string]$Text) { return $Text.IndexOf($old + '\', [StringComparison]::OrdinalIgnoreCase) -ge 0 }
function Convert-Path([string]$Text) {
  return [regex]::Replace($Text, [regex]::Escape($old + '\'), ($New + '\').Replace('$', '$$'), 'IgnoreCase')
}

# Taskbar pins and the user's shortcuts: point the ones that start the old copy
# at the new one.
$shell = New-Object -ComObject WScript.Shell
function Move-Shortcut([string]$File) {
  $link = $shell.CreateShortcut($File)
  if (-not (Test-Old ($link.TargetPath + '|' + $link.IconLocation))) { return $false }
  $link.TargetPath = Convert-Path $link.TargetPath
  $link.IconLocation = Convert-Path $link.IconLocation
  if ($link.WorkingDirectory.TrimEnd('\') -ieq $old) { $link.WorkingDirectory = $New }
  $link.Save()
  return $true
}
$pins = Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch'
foreach ($f in (Get-ChildItem -LiteralPath $pins -Filter *.lnk -Recurse -Force)) { $null = Move-Shortcut $f.FullName }

# The uninstaller deletes the Start menu and desktop shortcuts Setup made, and
# unpins what they start. Move them out of its way, and put them back after it
# unless the all-users install has its own.
$keep = @{}
foreach ($pair in @(@('Programs', 'CommonPrograms'), @('Desktop', 'CommonDesktopDirectory'))) {
  $folder = [Environment]::GetFolderPath($pair[0])
  $common = [Environment]::GetFolderPath($pair[1])
  if (-not $folder) { continue }
  foreach ($f in (Get-ChildItem -LiteralPath $folder -Filter *.lnk -Force)) {
    if (-not (Move-Shortcut $f.FullName)) { continue }
    if (-not $common -or -not (Test-Path -LiteralPath (Join-Path $common $f.Name))) {
      $keep[$f.FullName] = [IO.File]::ReadAllBytes($f.FullName)
    }
    Remove-Item -LiteralPath $f.FullName -Force
  }
}

Start-Process -FilePath $uninstaller -ArgumentList '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART' -Wait

foreach ($file in $keep.Keys) { [IO.File]::WriteAllBytes($file, $keep[$file]) }
if ((Test-Path -LiteralPath $entry) -or (Test-Path -LiteralPath ($old + '\Roo.exe'))) { exit 1 }

# The browser can register itself for this user as well (RooBrHTML and so on).
# Its uninstaller does not know those entries, so point them at the new copy.
$roots = @(Get-Item 'HKCU:\Software\Classes\RooBr*', 'HKCU:\Software\Clients\StartMenuInternet\Roo*',
  'HKCU:\Software\Microsoft\Windows\CurrentVersion\App Paths\Roo*')
foreach ($root in $roots) {
  foreach ($item in (@($root) + @(Get-ChildItem -LiteralPath $root.PSPath -Recurse))) {
    foreach ($name in $item.GetValueNames()) {
      $value = $item.GetValue($name)
      if ($value -isnot [string] -or -not (Test-Old $value)) { continue }
      if (-not $name) { $name = '(default)' }
      Set-ItemProperty -LiteralPath $item.PSPath -Name $name -Value (Convert-Path $value)
    }
  }
}
exit 0
