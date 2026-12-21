/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Rebuilds the environment Explorer would give a relaunched Roo on Windows.
 * The in-app updater helper runs hidden with a minimal environment, so Roo
 * started from it would otherwise lose the user's own environment variables.
 * Values are read from the registry and never logged.
 */

import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

export interface WindowsRegistryValue {
  name: string
  /** Registry value kind, e.g. REG_SZ or REG_EXPAND_SZ. */
  type: string
  value: string
}

export type WindowsRegistryReader = (
  hive: 'HKLM' | 'HKCU',
  subkey: string,
) => readonly WindowsRegistryValue[] | null

export const WINDOWS_MACHINE_ENV_KEY =
  'SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'
export const WINDOWS_USER_ENV_KEY = 'Environment'

const WINDOWS_SESSION_ENV_KEYS = [
  'ALLUSERSPROFILE',
  'APPDATA',
  'COMPUTERNAME',
  'ComSpec',
  'CommonProgramFiles',
  'CommonProgramFiles(x86)',
  'CommonProgramW6432',
  'HOMEDRIVE',
  'HOMEPATH',
  'LOCALAPPDATA',
  'LOGONSERVER',
  'NUMBER_OF_PROCESSORS',
  'OS',
  'PATH',
  'PATHEXT',
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'PSModulePath',
  'PUBLIC',
  'SESSIONNAME',
  'SystemDrive',
  'SystemRoot',
  'TEMP',
  'TMP',
  'USERDOMAIN',
  'USERNAME',
  'USERPROFILE',
  'windir',
]

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find(
    (candidate) => candidate.toLowerCase() === name.toLowerCase(),
  )
  return key ? env[key] : undefined
}

const REGISTRY_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}',
  "$hive = if ($env:ROO_REG_HIVE -eq 'HKLM') { [Microsoft.Win32.Registry]::LocalMachine } else { [Microsoft.Win32.Registry]::CurrentUser }",
  '$key = $hive.OpenSubKey($env:ROO_REG_KEY)',
  'if ($null -eq $key) { Write-Output \'{"values":[]}\'; exit 0 }',
  '$items = @()',
  'foreach ($name in $key.GetValueNames()) {',
  '  if ([string]::IsNullOrEmpty($name)) { continue }',
  '  $kind = $key.GetValueKind($name).ToString()',
  '  $val = $key.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)',
  '  if ($null -eq $val) { continue }',
  '  if ($val -is [string[]]) { $val = [string]::Join("`n", $val) }',
  '  $items += [pscustomobject]@{ name = $name; type = $kind; value = [string]$val }',
  '}',
  'ConvertTo-Json -InputObject @{ values = @($items) } -Compress -Depth 4',
].join('\n')

/** Reads one registry key through a hidden PowerShell; never logs values. */
export function readWindowsRegistryKey(
  hive: 'HKLM' | 'HKCU',
  subkey: string,
): WindowsRegistryValue[] {
  const systemRoot = envValue(process.env, 'SystemRoot') ?? 'C:\\Windows'
  const powershell = join(
    systemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  )
  const result = spawnSync(
    powershell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      REGISTRY_SCRIPT,
    ],
    {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: {
        SystemRoot: systemRoot,
        ROO_REG_HIVE: hive,
        ROO_REG_KEY: subkey,
      },
    },
  )
  if (result.error || result.status !== 0 || !result.stdout?.trim()) return []
  try {
    const parsed: unknown = JSON.parse(result.stdout)
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !Array.isArray((parsed as { values?: unknown }).values)
    ) {
      return []
    }
    const values = (parsed as { values: unknown[] }).values
    const entries: WindowsRegistryValue[] = []
    for (const value of values) {
      if (
        typeof value !== 'object' ||
        value === null ||
        typeof (value as WindowsRegistryValue).name !== 'string' ||
        typeof (value as WindowsRegistryValue).type !== 'string' ||
        typeof (value as WindowsRegistryValue).value !== 'string'
      ) {
        continue
      }
      const entry = value as WindowsRegistryValue
      if (entry.name) {
        entries.push({
          name: entry.name,
          type: entry.type,
          value: entry.value,
        })
      }
    }
    return entries
  } catch {
    return []
  }
}

function isExpandKind(type: string): boolean {
  return type.toUpperCase() === 'REG_EXPAND_SZ'
}

function expandValue(
  value: string,
  expandKind: boolean,
  lookup: (name: string) => string | undefined,
): string {
  if (!expandKind) return value
  return value.replace(/%([^%]+)%/g, (match, rawName: string) => {
    if (rawName.includes('%')) return match
    const resolved = lookup(rawName)
    return resolved === undefined ? match : resolved
  })
}

/**
 * Builds the relaunch environment: session basics from `env`, then machine
 * environment, then user environment, expanding REG_EXPAND_SZ values and
 * merging machine and user Path the way Explorer does.
 */
export function buildWindowsRelaunchEnvironment(
  options: {
    env?: NodeJS.ProcessEnv
    readRegistry?: WindowsRegistryReader
  } = {},
): Record<string, string> {
  const env = options.env ?? process.env
  const readRegistry = options.readRegistry ?? readWindowsRegistryKey

  const result = new Map<string, { name: string; value: string }>()
  const base = new Map<string, string>()
  const setEntry = (name: string, value: string): void => {
    const lower = name.toLowerCase()
    result.set(lower, { name, value })
    base.set(lower, value)
  }
  for (const key of WINDOWS_SESSION_ENV_KEYS) {
    const value = envValue(env, key)
    if (value !== undefined) setEntry(key, value)
  }

  let machineEntries: readonly WindowsRegistryValue[] = []
  let userEntries: readonly WindowsRegistryValue[] = []
  try {
    machineEntries = readRegistry('HKLM', WINDOWS_MACHINE_ENV_KEY) ?? []
  } catch {
    machineEntries = []
  }
  try {
    userEntries = readRegistry('HKCU', WINDOWS_USER_ENV_KEY) ?? []
  } catch {
    userEntries = []
  }
  const machineRaw = new Map<string, WindowsRegistryValue>()
  for (const entry of machineEntries) {
    if (typeof entry?.name === 'string' && entry.name) {
      machineRaw.set(entry.name.toLowerCase(), entry)
    }
  }
  const userRaw = new Map<string, WindowsRegistryValue>()
  for (const entry of userEntries) {
    if (typeof entry?.name === 'string' && entry.name) {
      userRaw.set(entry.name.toLowerCase(), entry)
    }
  }

  const resolveMachine = (
    name: string,
    seen: ReadonlySet<string>,
  ): string | undefined => {
    const lower = name.toLowerCase()
    if (seen.has(lower)) return undefined
    const entry = machineRaw.get(lower)
    if (entry) {
      if (!isExpandKind(entry.type)) return entry.value
      const next = new Set(seen)
      next.add(lower)
      return expandValue(entry.value, true, (child) =>
        resolveMachine(child, next),
      )
    }
    return base.get(lower)
  }

  let machinePath: string | undefined
  let machinePathName: string | undefined
  for (const [lower, entry] of machineRaw) {
    const value = expandValue(entry.value, isExpandKind(entry.type), (name) =>
      resolveMachine(name, new Set([lower])),
    )
    if (lower === 'path') {
      machinePath = value
      machinePathName = entry.name
      continue
    }
    setEntry(entry.name, value)
  }

  const resolveUser = (
    name: string,
    seen: ReadonlySet<string>,
  ): string | undefined => {
    const lower = name.toLowerCase()
    if (lower === 'path' && machinePath !== undefined) return machinePath
    if (seen.has(lower)) return undefined
    const entry = userRaw.get(lower)
    if (entry) {
      if (!isExpandKind(entry.type)) return entry.value
      const next = new Set(seen)
      next.add(lower)
      return expandValue(entry.value, true, (child) => resolveUser(child, next))
    }
    return resolveMachine(lower, seen)
  }

  let userPath: string | undefined
  let userPathName: string | undefined
  for (const [lower, entry] of userRaw) {
    const value = expandValue(entry.value, isExpandKind(entry.type), (name) =>
      resolveUser(name, new Set([lower])),
    )
    if (lower === 'path') {
      userPath = value
      userPathName = entry.name
      continue
    }
    setEntry(entry.name, value)
  }
  if (machinePath !== undefined || userPath !== undefined) {
    const parts = [machinePath, userPath].filter(
      (part): part is string => typeof part === 'string' && part.length > 0,
    )
    if (parts.length > 0) {
      setEntry(machinePathName ?? userPathName ?? 'Path', parts.join(';'))
    }
  }

  const rebuilt: Record<string, string> = {}
  for (const entry of result.values()) {
    rebuilt[entry.name] = entry.value
  }
  return rebuilt
}
