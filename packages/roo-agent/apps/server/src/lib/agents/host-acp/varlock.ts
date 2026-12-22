/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

/**
 * Optional, additive integration with varlock on machines where it is set up.
 *
 * varlock keeps secrets out of an agent's environment: a proxy session holds the
 * real values and agents get a placeholder plus proxy/CA variables (or a shim
 * that runs them through `varlock proxy run`). Roo never reads or copies a
 * secret. It only detects an installed varlock setup, checks whether the agent
 * would otherwise have no credentials, and routes the spawn through the user's
 * existing shim or `varlock proxy run` when needed.
 *
 * Users without varlock, or without a shim/varlock-provided variable their
 * agent needs, get exactly the same command as before and keep using their own
 * login (`codex login`, `codex` env_key config, `opencode auth login`, keys in
 * OpenCode config, or environment variables inherited from the login shell).
 */

import { spawnSync } from 'node:child_process'
import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
import type { AcpAgentType } from '@roo/shared/schemas/agent'
import { logger } from '../../logger'
import { isOpenCodeAgent } from '../acp/mcp-tool-timeouts'
import type { AcpAgentDefinition } from '../agent-types'
import { splitCommandLine } from './parse-command'
import { mergePath, resolveLoginShellPath } from './resolve-login-path'

export const VARLOCK_LOCKED_MESSAGE =
  'varlock is locked. Unlock varlock with `vl-unlock`, then try again.'
export const OPENCODE_SIGNED_OUT_MESSAGE =
  "OpenCode isn't signed in: run `opencode auth login`"
export const CODEX_SIGNED_OUT_MESSAGE =
  "Codex isn't signed in: run `codex login`"

export type AcpAgentSetupErrorCode = 'varlock_locked' | 'codex_provider_unknown'

export class AcpAgentSetupError extends Error {
  readonly code: AcpAgentSetupErrorCode

  constructor(message: string, code: AcpAgentSetupErrorCode) {
    super(message)
    this.name = 'AcpAgentSetupError'
    this.code = code
  }
}

export interface VarlockOptions {
  env?: NodeJS.ProcessEnv
  home?: string
  platform?: NodeJS.Platform
  resolveLoginShellPath?: typeof resolveLoginShellPath
  resolveVarlockBinary?: (
    searchPath: string,
    platform: NodeJS.Platform,
  ) => string | null
  resolveVarlockSession?: (
    binary: string | null,
    env: NodeJS.ProcessEnv,
    home: string,
  ) => string | null
  resolveVarlockProvidedKeys?: (
    binary: string | null,
    sessionId: string | null,
    home: string,
    env: NodeJS.ProcessEnv,
  ) => ReadonlySet<string>
  /** Test seam for blocking child_process calls (e.g. Windows EINVAL). */
  spawnSync?: typeof spawnSync
}

export interface VarlockSpawnInput extends VarlockOptions {
  agentType: AcpAgentType
  /** Agent definition for custom/type detection (optional for probes). */
  agent?: Pick<AcpAgentDefinition, 'type' | 'customConfig' | 'modelId'>
  /** The resolved argv Roo would spawn without varlock. */
  argv: readonly string[]
  /** Original custom agent launch command, before resolution. */
  customCommand?: string
  /** Environment overrides passed to the child (custom/spawn env). */
  customEnv?: Readonly<Record<string, string>>
}

export interface VarlockSpawnResult {
  argv: string[]
  via: 'unchanged' | 'shim' | 'varlock-proxy'
}

interface CredentialState {
  missingEnvKeys: Set<string>
  missingFile: boolean
  signedInWithoutVarlock: boolean
}

function pathValue(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    return env.Path ?? env.PATH ?? ''
  }
  return env.PATH ?? ''
}

function findOnSearchPath(
  name: string,
  searchPath: string,
  platform: NodeJS.Platform,
): string | null {
  const delimiter = platform === 'win32' ? ';' : ':'
  const names =
    platform === 'win32'
      ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`, name]
      : [name]
  for (const entry of searchPath.split(delimiter)) {
    if (!entry) continue
    for (const candidateName of names) {
      const candidate = join(entry, candidateName)
      try {
        if (!statSync(candidate).isFile()) continue
        if (platform !== 'win32') accessSync(candidate, constants.X_OK)
        return candidate
      } catch {
        // Keep looking.
      }
    }
  }
  return null
}

const WINDOWS_CMD_META_CHARACTERS = /([()\][%!^"`<>&|;, *?])/gu

function windowsCmdArgument(value: string): string {
  return `"${value
    .replace(/(?=(\\+?)?)\1"/gu, '$1$1\\"')
    .replace(/(?=(\\+?)?)\1$/gu, '$1$1')}"`.replace(
    WINDOWS_CMD_META_CHARACTERS,
    '^$1',
  )
}

function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find(
    (candidate) => candidate.toLowerCase() === name.toLowerCase(),
  )
  return key ? env[key] : undefined
}

export interface VarlockInvocation {
  argv: string[]
  windowsVerbatimArguments: boolean
}

/**
 * Builds a runnable command for the varlock CLI. On Windows the CLI is an npm
 * `.cmd` shim, which Bun cannot spawn directly (EINVAL): run its JS entrypoint
 * through node instead, or fall back to cmd.exe for the shim.
 */
export function buildVarlockInvocation(
  binary: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): VarlockInvocation {
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(binary)) {
    const cliPath = join(
      dirname(binary),
      'node_modules',
      'varlock',
      'bin',
      'cli.js',
    )
    if (isNonEmptyFile(cliPath)) {
      const node = findOnSearchPath('node', pathValue(env, platform), platform)
      if (node) {
        return {
          argv: [node, cliPath, ...args],
          windowsVerbatimArguments: false,
        }
      }
    }
    const comspec = envValue(env, 'ComSpec')?.trim() || 'cmd.exe'
    const commandLine = [binary, ...args].map(windowsCmdArgument).join(' ')
    return {
      argv: [comspec, '/d', '/s', '/c', `"${commandLine}"`],
      windowsVerbatimArguments: true,
    }
  }
  return {
    argv: [binary, ...args],
    windowsVerbatimArguments: false,
  }
}

function varlockSearchPath(
  options: VarlockOptions,
  home: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string {
  const inherited = pathValue(env, platform)
  if (platform === 'win32') return inherited
  const login = (options.resolveLoginShellPath ?? resolveLoginShellPath)({
    platform,
    env,
  })
  const base = login ? mergePath(login, inherited) : inherited
  const extras = [
    join(home, '.config', 'varlock', 'bin'),
    join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ].join(':')
  return base ? mergePath(base, extras) : extras
}

function varlockShimDir(home: string): string {
  return join(home, '.config', 'varlock', 'shims')
}

/** Directories a CLI scan should search before ordinary PATH entries. */
export function varlockDiscoveryDirs(home: string): string[] {
  const shims = varlockShimDir(home)
  return existsSync(shims) ? [shims] : []
}

function readableText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

function isNonEmptyFile(path: string): boolean {
  try {
    const stats = statSync(path)
    return stats.isFile() && stats.size > 0
  } catch {
    return false
  }
}

function unwrapTomlValue(raw: string): string {
  const value = raw.trim()
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1)
  }
  return value
}

interface CodexProviderConfig {
  envKey?: string
  baseUrl?: string
}

interface CodexFileConfig {
  defaultProvider?: string
  providers: Map<string, CodexProviderConfig>
}

/** Minimal reader for the model_provider tables in ~/.codex/config.toml. */
export function readCodexFileConfig(path: string): CodexFileConfig {
  const providers = new Map<string, CodexProviderConfig>()
  let defaultProvider: string | undefined
  const text = readableText(path)
  if (!text) return { providers }
  let table: string[] = []
  const ensure = (id: string): CodexProviderConfig => {
    let entry = providers.get(id)
    if (!entry) {
      entry = {}
      providers.set(id, entry)
    }
    return entry
  }
  for (const originalLine of text.split(/\r?\n/)) {
    const line = originalLine.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('[')) {
      const header = line.replace(/^\[+/, '').replace(/\]+$/, '').trim()
      table = header
        .split('.')
        .map((part) => unwrapTomlValue(part))
        .filter(Boolean)
      continue
    }
    const equals = line.indexOf('=')
    if (equals < 0) continue
    const key = line.slice(0, equals).trim()
    const value = unwrapTomlValue(line.slice(equals + 1))
    if (table.length === 0 && key === 'model_provider' && value) {
      defaultProvider = value
      continue
    }
    if (table[0] === 'model_providers' && table[1]) {
      const provider = ensure(table[1])
      if (table.length === 2 && key === 'env_key' && value) {
        provider.envKey = value
      } else if (table.length === 2 && key === 'base_url' && value) {
        provider.baseUrl = value
      } else if (
        table.length === 3 &&
        table[2] === 'env_key' &&
        key === 'env_key' &&
        value
      ) {
        provider.envKey = value
      }
    }
  }
  return { defaultProvider, providers }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function mergeInlineCodexProviders(
  providers: Map<string, CodexProviderConfig>,
  codexConfig: unknown,
): void {
  if (!isRecord(codexConfig) || !isRecord(codexConfig.model_providers)) return
  for (const [id, raw] of Object.entries(codexConfig.model_providers)) {
    if (!isRecord(raw)) continue
    const entry = providers.get(id) ?? {}
    if (typeof raw.env_key === 'string' && raw.env_key) {
      entry.envKey = raw.env_key
    }
    if (typeof raw.base_url === 'string' && raw.base_url) {
      entry.baseUrl = raw.base_url
    }
    providers.set(id, entry)
  }
}

function hasCodexAuthFile(home: string): boolean {
  const text = readableText(join(home, '.codex', 'auth.json'))
  if (!text) return false
  try {
    const parsed: unknown = JSON.parse(text)
    if (!isRecord(parsed)) return false
    if (
      typeof parsed.OPENAI_API_KEY === 'string' &&
      parsed.OPENAI_API_KEY.trim()
    ) {
      return true
    }
    if (isRecord(parsed.tokens)) {
      return Object.values(parsed.tokens).some(
        (value) => typeof value === 'string' && value.trim().length > 0,
      )
    }
    return false
  } catch {
    return false
  }
}

function codexProgram(command: string | undefined): boolean {
  if (!command) return false
  const lower = command.toLowerCase()
  return (
    lower.includes('codex-acp') ||
    lower.includes('@openai/codex') ||
    programName(command) === 'codex'
  )
}

export function isCodexAgent(
  agent: Pick<AcpAgentDefinition, 'type' | 'customConfig'>,
): boolean {
  if (agent.type === 'codex') return true
  if (agent.type !== 'custom' || !agent.customConfig) return false
  if (agent.customConfig.icon === 'codex') return true
  return codexProgram(agent.customConfig.command)
}

function programName(command: string | undefined): string | null {
  const program = commandProgram(command)
  if (!program) return null
  return basename(program)
    .replace(/\.(exe|cmd|bat)$/i, '')
    .toLowerCase()
}

function commandProgram(command: string | undefined): string | null {
  if (!command) return null
  let argv: string[]
  try {
    argv = splitCommandLine(command)
  } catch {
    return null
  }
  let index = 0
  if (basename(argv[0] ?? '').toLowerCase() === 'env') {
    index = 1
    while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[index] ?? '')) index += 1
  }
  return argv[index] ?? null
}

function analyzeCodex(home: string, env: NodeJS.ProcessEnv): CredentialState {
  const configPath = join(home, '.codex', 'config.toml')
  const fileConfig = readCodexFileConfig(configPath)
  const providers = new Map(fileConfig.providers)

  let inlineConfig: unknown
  const rawCodexConfig = env.CODEX_CONFIG
  if (typeof rawCodexConfig === 'string' && rawCodexConfig.trim()) {
    try {
      inlineConfig = JSON.parse(rawCodexConfig)
    } catch {
      // Let codex-acp report a malformed CODEX_CONFIG itself.
    }
  }
  mergeInlineCodexProviders(providers, inlineConfig)

  const inlineProvider =
    isRecord(inlineConfig) && typeof inlineConfig.model_provider === 'string'
      ? inlineConfig.model_provider
      : undefined
  const provider = inlineProvider ?? fileConfig.defaultProvider ?? 'openai'
  const definition = providers.get(provider)

  if (
    !definition &&
    provider !== 'openai' &&
    provider !== 'oss' &&
    provider !== 'ollama' &&
    provider !== 'lmstudio'
  ) {
    throw new AcpAgentSetupError(
      `Codex provider "${provider}" is not defined in ${configPath}. Pick a provider defined there or update the agent's Codex config.`,
      'codex_provider_unknown',
    )
  }

  const missingEnvKeys = new Set<string>()
  let signedIn = false
  if (definition?.envKey) {
    if (env[definition.envKey]?.trim()) signedIn = true
    else missingEnvKeys.add(definition.envKey)
  } else if (definition?.baseUrl) {
    // A user-defined local/no-key provider needs no credential.
    signedIn = true
  } else if (provider === 'openai') {
    if (env.OPENAI_API_KEY?.trim() || hasCodexAuthFile(home)) signedIn = true
  } else {
    signedIn = true
  }

  return {
    missingEnvKeys,
    missingFile: false,
    signedInWithoutVarlock: signedIn && missingEnvKeys.size === 0,
  }
}

function resolveUserFile(
  path: string,
  home: string,
  configDir: string,
): string {
  if (path.startsWith('~/')) return join(home, path.slice(2))
  if (path === '~') return home
  if (isAbsolute(path)) return path
  return join(configDir, path)
}

function parseJsonLoose(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // OpenCode config may be JSONC; strip line comments and trailing commas as
    // a best-effort fallback without touching URLs inside strings.
    const withoutLineComments = text
      .split(/\r?\n/)
      .filter((line) => !/^\s*\/\//.test(line))
      .join('\n')
      .replace(/,\s*([}\]])/g, '$1')
    try {
      return JSON.parse(withoutLineComments)
    } catch {
      return undefined
    }
  }
}

function hasNonEmptyAuthJson(path: string): boolean {
  const text = readableText(path)
  if (!text) return false
  try {
    const parsed: unknown = JSON.parse(text)
    return isRecord(parsed) && Object.keys(parsed).length > 0
  } catch {
    return false
  }
}

const OPENCODE_ENV_FALLBACKS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'OPENCODE_API_KEY',
  'OPENROUTER_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
]

function mergeRecordValues(left: unknown, right: unknown): unknown {
  if (!isRecord(left) || !isRecord(right)) return right
  const merged: Record<string, unknown> = { ...left }
  for (const [key, value] of Object.entries(right)) {
    merged[key] =
      isRecord(merged[key]) && isRecord(value)
        ? mergeRecordValues(merged[key], value)
        : value
  }
  return merged
}

function openCodeProviderId(
  configs: readonly unknown[],
  agent?: Pick<AcpAgentDefinition, 'type' | 'customConfig' | 'modelId'>,
): string {
  let modelId = agent?.modelId?.trim()
  if (!modelId) {
    for (const config of configs) {
      if (isRecord(config) && typeof config.model === 'string') {
        const value = config.model.trim()
        if (value.includes('/')) modelId = value
      }
    }
  }
  const slash = modelId?.indexOf('/') ?? -1
  return modelId && slash > 0 ? modelId.slice(0, slash).trim() : ''
}

function openCodeProviders(configs: readonly unknown[]): Map<string, unknown> {
  const providers = new Map<string, unknown>()
  for (const config of configs) {
    if (!isRecord(config)) continue
    for (const source of [config.providers, config.provider]) {
      if (!isRecord(source)) continue
      for (const [id, provider] of Object.entries(source)) {
        providers.set(
          id,
          providers.has(id)
            ? mergeRecordValues(providers.get(id), provider)
            : provider,
        )
      }
    }
  }
  return providers
}

function analyzeOpenCode(
  home: string,
  env: NodeJS.ProcessEnv,
  agent?: Pick<AcpAgentDefinition, 'type' | 'customConfig' | 'modelId'>,
): CredentialState {
  const missingEnvKeys = new Set<string>()
  let missingFile = false
  let hasCredentialSource = false

  const configHome = env.XDG_CONFIG_HOME?.trim() || join(home, '.config')
  const configDir =
    env.OPENCODE_CONFIG_DIR?.trim() || join(configHome, 'opencode')
  const configPaths = [
    join(configDir, 'opencode.json'),
    join(configDir, 'opencode.jsonc'),
  ]
  const explicitConfig = env.OPENCODE_CONFIG?.trim()
  if (explicitConfig) configPaths.unshift(explicitConfig)
  const configs: unknown[] = []
  for (const path of configPaths) {
    const text = readableText(path)
    if (!text) continue
    const parsed = parseJsonLoose(text)
    if (parsed !== undefined) configs.push(parsed)
  }
  const contentText = env.OPENCODE_CONFIG_CONTENT?.trim()
  if (contentText) {
    const parsed = parseJsonLoose(contentText)
    if (parsed !== undefined) configs.push(parsed)
  }

  const inspectString = (value: string): boolean => {
    let sawTemplate = false
    for (const match of value.matchAll(/\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
      sawTemplate = true
      const key = match[1] as string
      if (env[key]?.trim()) hasCredentialSource = true
      else missingEnvKeys.add(key)
    }
    for (const match of value.matchAll(/\{file:([^}]+)\}/g)) {
      sawTemplate = true
      const path = resolveUserFile((match[1] as string).trim(), home, configDir)
      if (isNonEmptyFile(path)) hasCredentialSource = true
      else missingFile = true
    }
    return sawTemplate
  }

  const walk = (value: unknown, key?: string): void => {
    if (typeof value === 'string') {
      if (inspectString(value)) return
      if (
        key &&
        /api_?key|token|secret/i.test(key) &&
        value.trim() &&
        !value.trim().startsWith('{')
      ) {
        hasCredentialSource = true
      }
      return
    }
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry)
      return
    }
    if (isRecord(value)) {
      for (const [childKey, child] of Object.entries(value)) {
        walk(child, childKey)
      }
    }
  }

  const providerId = openCodeProviderId(configs, agent)
  if (!providerId) {
    // The provider serving this model cannot be determined, so credential
    // state is unknown: leave the spawn unchanged rather than guessing.
    return {
      missingEnvKeys: new Set(),
      missingFile: false,
      signedInWithoutVarlock: true,
    }
  }

  const providers = openCodeProviders(configs)
  if (!providers.has(providerId)) {
    // Built-in providers (opencode, opencode-go, github-copilot, anthropic
    // OAuth, ...) are served by OpenCode itself and are not always listed in
    // the user's config. Their credential state is unknown here, so leave the
    // spawn unchanged and let OpenCode decide.
    return {
      missingEnvKeys: new Set(),
      missingFile: false,
      signedInWithoutVarlock: true,
    }
  }
  walk(providers.get(providerId))

  const dataHome = env.XDG_DATA_HOME?.trim() || join(home, '.local', 'share')
  if (hasNonEmptyAuthJson(join(dataHome, 'opencode', 'auth.json'))) {
    hasCredentialSource = true
  }
  if (OPENCODE_ENV_FALLBACKS.some((key) => env[key]?.trim())) {
    hasCredentialSource = true
  }

  return {
    missingEnvKeys,
    missingFile,
    signedInWithoutVarlock:
      hasCredentialSource && missingEnvKeys.size === 0 && !missingFile,
  }
}

function readSchemaKeys(home: string): Set<string> {
  const keys = new Set<string>()
  const schemaDir = join(home, '.config', 'varlock', 'global')
  const schemaPath = join(schemaDir, '.env.schema')
  const text = readableText(schemaPath)
  if (!text) return keys
  for (const match of text.matchAll(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)) {
    if (match[1]) keys.add(match[1])
  }
  return keys
}

function runVarlockSync(
  binary: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  home: string,
  platform: NodeJS.Platform,
  spawn: typeof spawnSync,
) {
  const invocation = buildVarlockInvocation(binary, args, env, platform)
  return spawn(invocation.argv[0] as string, invocation.argv.slice(1), {
    encoding: 'utf8',
    timeout: 3_000,
    env,
    cwd: home,
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
  })
}

function defaultProvidedKeys(
  binary: string | null,
  sessionId: string | null,
  home: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  spawn: typeof spawnSync,
): Set<string> {
  const keys = readSchemaKeys(home)
  if (!binary || !sessionId) return keys
  let result: ReturnType<typeof spawnSync>
  try {
    result = runVarlockSync(
      binary,
      ['proxy', 'env', '--full', '--session', sessionId, '--format', 'json'],
      env,
      home,
      platform,
      spawn,
    )
  } catch {
    return keys
  }
  if (
    result.error ||
    result.status !== 0 ||
    typeof result.stdout !== 'string' ||
    !result.stdout
  ) {
    return keys
  }
  try {
    const parsed: unknown = JSON.parse(result.stdout)
    if (isRecord(parsed)) {
      for (const key of Object.keys(parsed)) keys.add(key)
    }
  } catch {
    // Keep schema keys.
  }
  return keys
}

interface VarlockSessionProbe {
  sessionId: string | null
  /** True when the probe could not be run or read, so its result is unknown. */
  uncertain: boolean
}

function defaultVarlockSession(
  binary: string | null,
  env: NodeJS.ProcessEnv,
  home: string,
  platform: NodeJS.Platform,
  spawn: typeof spawnSync,
): VarlockSessionProbe {
  const fromEnv =
    env.__VARLOCK_PROXY_SESSION_ID?.trim() ||
    env.__VARLOCK_PROXY_SESSION_UUID?.trim()
  if (fromEnv) return { sessionId: fromEnv, uncertain: false }
  if (!binary) return { sessionId: null, uncertain: true }
  let result: ReturnType<typeof spawnSync>
  try {
    result = runVarlockSync(
      binary,
      ['proxy', 'status', '--format', 'json'],
      env,
      home,
      platform,
      spawn,
    )
  } catch {
    return { sessionId: null, uncertain: true }
  }
  if (
    result.error ||
    result.status !== 0 ||
    typeof result.stdout !== 'string' ||
    !result.stdout
  ) {
    return { sessionId: null, uncertain: true }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    return { sessionId: null, uncertain: true }
  }
  if (!Array.isArray(parsed)) return { sessionId: null, uncertain: true }
  for (const session of parsed) {
    if (!isRecord(session) || session.endedAt) continue
    const id = session.id ?? session.sessionId ?? session.uuid ?? session.alias
    if (typeof id === 'string' && id.trim()) {
      return { sessionId: id, uncertain: false }
    }
  }
  return { sessionId: null, uncertain: false }
}

function shimForProgram(
  home: string,
  platform: NodeJS.Platform,
  program: string | null,
): string | null {
  if (!program) return null
  const names =
    platform === 'win32'
      ? [program, `${program}.cmd`, `${program}.bat`, `${program}.exe`]
      : [program]
  for (const name of names) {
    const shim = join(varlockShimDir(home), name)
    try {
      const stats = statSync(shim)
      if (!stats.isFile()) continue
      if (platform !== 'win32') accessSync(shim, constants.X_OK)
      return shim
    } catch {
      // Try the next extension.
    }
  }
  return null
}

function replaceSpawnedProgram(
  argv: readonly string[],
  originalProgram: string,
  replacement: string,
): string[] | null {
  const originalBase = basename(originalProgram)
    .replace(/\.(exe|cmd|bat)$/i, '')
    .toLowerCase()
  let start = 0
  if (basename(argv[0] ?? '').toLowerCase() === 'env') {
    start = 1
    while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(argv[start] ?? '')) start += 1
  }
  const token = argv[start]
  if (!token) return null
  const tokenBase = basename(token)
    .replace(/\.(exe|cmd|bat)$/i, '')
    .toLowerCase()
  if (token !== originalProgram && tokenBase !== originalBase) return null
  return [...argv.slice(0, start), replacement, ...argv.slice(start + 1)]
}

interface VarlockSetup {
  present: boolean
  binary: string | null
  sessionId: string | null
  unlocked: boolean
  /** The status probe failed, so whether a session exists is unknown. */
  probeUncertain: boolean
  providedKeys: ReadonlySet<string>
  shimPath: string | null
  insideProxy: boolean
}

function isInsideProxy(env: NodeJS.ProcessEnv): boolean {
  return (
    env.__VARLOCK_PROXY_CHILD === '1' &&
    Boolean(env.__VARLOCK_PROXY_SESSION_ID || env.__VARLOCK_PROXY_SESSION_UUID)
  )
}

function resolveVarlockBinaryDefault(
  searchPath: string,
  platform: NodeJS.Platform,
): string | null {
  return findOnSearchPath('varlock', searchPath, platform)
}

function resolveVarlockSetup(
  input: VarlockSpawnInput,
  env: NodeJS.ProcessEnv,
  home: string,
  platform: NodeJS.Platform,
  readProvidedKeys: boolean,
): VarlockSetup {
  const insideProxy = isInsideProxy(env)
  const configDir = join(home, '.config', 'varlock')
  const present =
    insideProxy ||
    existsSync(varlockShimDir(home)) ||
    existsSync(join(configDir, 'global')) ||
    existsSync(configDir)
  if (!present) {
    return {
      present: false,
      binary: null,
      sessionId: null,
      unlocked: false,
      probeUncertain: false,
      providedKeys: new Set<string>(),
      shimPath: null,
      insideProxy: false,
    }
  }
  const searchPath = varlockSearchPath(input, home, platform, env)
  const binary = insideProxy
    ? null
    : (input.resolveVarlockBinary ?? resolveVarlockBinaryDefault)(
        searchPath,
        platform,
      )
  const shimPath = shimForProgram(
    home,
    platform,
    programName(input.customCommand),
  )
  const spawn = input.spawnSync ?? spawnSync
  let sessionId: string | null = null
  let probeUncertain = false
  if (insideProxy) {
    sessionId =
      env.__VARLOCK_PROXY_SESSION_ID ?? env.__VARLOCK_PROXY_SESSION_UUID ?? null
  } else if (input.resolveVarlockSession) {
    try {
      sessionId = input.resolveVarlockSession(binary, env, home)
    } catch {
      probeUncertain = true
    }
  } else {
    const probe = defaultVarlockSession(binary, env, home, platform, spawn)
    sessionId = probe.sessionId
    probeUncertain = probe.uncertain
  }
  const unlocked = Boolean(sessionId)
  const providedKeys = !readProvidedKeys
    ? new Set<string>()
    : input.resolveVarlockProvidedKeys
      ? input.resolveVarlockProvidedKeys(
          binary,
          unlocked ? sessionId : null,
          home,
          env,
        )
      : defaultProvidedKeys(
          binary,
          unlocked ? sessionId : null,
          home,
          env,
          platform,
          spawn,
        )
  return {
    present: true,
    binary,
    sessionId,
    unlocked,
    probeUncertain,
    providedKeys,
    shimPath,
    insideProxy,
  }
}

function preferVarlockShim(
  argv: readonly string[],
  originalProgram: string | null,
  shimPath: string | null,
): string[] | null {
  if (!originalProgram || !shimPath) return null
  return replaceSpawnedProgram(argv, originalProgram, shimPath)
}

function varlockProxyArgv(
  setup: VarlockSetup,
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string[] | null {
  if (!setup.binary || !setup.sessionId) return null
  return buildVarlockInvocation(
    setup.binary,
    ['proxy', 'run', '--session', setup.sessionId, '--', ...argv],
    env,
    platform,
  ).argv
}

function isOpenCodeSpawn(input: VarlockSpawnInput): boolean {
  if (input.agent) return isOpenCodeAgent(input.agent)
  return (
    input.agentType === 'custom' &&
    programName(input.customCommand) === 'opencode'
  )
}

function isCodexSpawn(input: VarlockSpawnInput): boolean {
  if (input.agent) return isCodexAgent(input.agent)
  return input.agentType === 'codex' || codexProgram(input.customCommand)
}

function credentialStateFor(
  opencode: boolean,
  codex: boolean,
  home: string,
  effectiveEnv: NodeJS.ProcessEnv,
  agent?: Pick<AcpAgentDefinition, 'type' | 'customConfig' | 'modelId'>,
): CredentialState | null {
  if (codex) return analyzeCodex(home, effectiveEnv)
  if (opencode) return analyzeOpenCode(home, effectiveEnv, agent)
  return null
}

function applyUnlockedVarlock(
  input: VarlockSpawnInput,
  argv: readonly string[],
  setup: VarlockSetup,
  needsVarlock: boolean,
): VarlockSpawnResult | null {
  if (!needsVarlock) return null
  const preferShim = Boolean(setup.shimPath)
  if (preferShim) {
    const rewritten = preferVarlockShim(
      argv,
      commandProgram(input.customCommand),
      setup.shimPath,
    )
    if (rewritten) return { argv: rewritten, via: 'shim' }
  }
  if (needsVarlock || preferShim) {
    const wrapped = varlockProxyArgv(
      setup,
      argv,
      input.env ?? process.env,
      input.platform ?? process.platform,
    )
    if (wrapped) return { argv: wrapped, via: 'varlock-proxy' }
  }
  return null
}

/**
 * Adjusts an already-resolved ACP spawn argv for a varlock setup and rejects
 * an agent with no usable credentials with a plain, actionable message.
 */
export function applyVarlockSpawn(
  input: VarlockSpawnInput,
): VarlockSpawnResult {
  const env = input.env ?? process.env
  const home = input.home ?? homedir()
  const platform = input.platform ?? process.platform
  const effectiveEnv: NodeJS.ProcessEnv = {
    ...env,
    ...(input.customEnv ?? {}),
  }
  const argv = [...input.argv]
  const opencode = isOpenCodeSpawn(input)
  const codex = isCodexSpawn(input)
  const state = credentialStateFor(
    opencode,
    codex,
    home,
    effectiveEnv,
    input.agent,
  )
  const setup = resolveVarlockSetup(input, env, home, platform, Boolean(state))
  const missingKeys = state?.missingEnvKeys ?? new Set<string>()
  const varlockCanSupply = [...missingKeys].some((key) =>
    setup.providedKeys.has(key),
  )
  const credentialsSatisfied = !state || state.signedInWithoutVarlock
  const needsVarlock =
    setup.present &&
    (varlockCanSupply || (Boolean(setup.shimPath) && !credentialsSatisfied))

  if (setup.insideProxy) {
    // Never block an agent on a guessed sign-in state; inside the proxy the
    // agent itself decides whether it can run.
    return { argv, via: 'unchanged' }
  }

  if (setup.probeUncertain) {
    logger.warn(
      'varlock status could not be checked; launching the agent unchanged',
      { agentType: input.agentType, platform },
    )
  }
  if (setup.unlocked) {
    if (!needsVarlock) return { argv, via: 'unchanged' }
    const launched = applyUnlockedVarlock(input, argv, setup, needsVarlock)
    if (launched) return launched
  }

  if (
    needsVarlock &&
    !setup.unlocked &&
    !setup.probeUncertain &&
    state &&
    !credentialsSatisfied &&
    varlockCanSupply
  ) {
    throw new AcpAgentSetupError(VARLOCK_LOCKED_MESSAGE, 'varlock_locked')
  }
  if (state && !credentialsSatisfied) {
    logger.debug(
      'Agent credentials look missing; launching the agent unchanged and letting it decide',
      { agentType: input.agentType, platform },
    )
  }
  return { argv, via: 'unchanged' }
}
