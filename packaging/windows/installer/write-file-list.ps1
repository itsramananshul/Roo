# Copyright 2026 Roo contributors
# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Writes <Stage>\roo-files.txt: one line "<size> <path>" for every file in the
# staged app folder, then "end". Setup uses it to check its own work and to know
# how much disk space Roo needs (versions.iss). It is not installed.

param([Parameter(Mandatory = $true)][string]$Stage)

$ErrorActionPreference = 'Stop'
$Stage = (Get-Item -LiteralPath $Stage).FullName.TrimEnd('\')
$list = Join-Path $Stage 'roo-files.txt'
if (Test-Path -LiteralPath $list) { Remove-Item -LiteralPath $list -Force }
$lines = @(Get-ChildItem -LiteralPath $Stage -Recurse -File -Force | ForEach-Object {
  $path = $_.FullName.Substring($Stage.Length + 1)
  if ($path -match '[^\x20-\x7e]') { throw "file name with other than plain ASCII letters: $path" }
  "$($_.Length) $path"
})
[IO.File]::WriteAllLines($list, [string[]]($lines + 'end'), [Text.Encoding]::ASCII)
Write-Host "$($lines.Count) files listed"
