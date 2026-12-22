/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { readEnv } from '@roo/shared/env/roo-env'
import type { AcpAgentType } from '@roo/shared/schemas/agent'
import { type AgentProbeResult, probeAgent as runProbe } from 'acp-probe'
import { isOpenCodeAgent } from '../../../lib/agents/acp/mcp-tool-timeouts'
import type { AcpAgentDefinition } from '../../../lib/agents/agent-types'
import { resolveAcpSpawnCommand } from '../../../lib/agents/host-acp/launcher'
import {
  AcpAgentSetupError,
  CODEX_SIGNED_OUT_MESSAGE,
  isCodexAgent,
  OPENCODE_SIGNED_OUT_MESSAGE,
  type VarlockOptions,
} from '../../../lib/agents/host-acp/varlock'
import { getDataDir } from '../../../lib/data-dir'
import { logger } from '../../../lib/logger'

export interface ServerAcpxProbeInput {
  type: AcpAgentType
  /** Full command line to probe a not-yet-saved custom agent. Required when type is 'custom'. */
  command?: string
  /** Child-process env for the probed custom command. */
  env?: Record<string, string>
  /** Working directory for the probe (defaults to the user's home). */
  cwd?: string
  /** Optional caller-chosen limit; by default the probe waits until it ends. */
  timeoutMs?: number
  /**
   * Cancels the probe and stops the adapter process it spawned (the HTTP
   * request's signal: the settings dialog closed or the user cancelled).
   */
  signal?: AbortSignal
  resourcesDir?: string | null
  rooDir?: string | null
  platform?: NodeJS.Platform
  /** Test/environment overrides for the optional varlock integration. */
  varlock?: VarlockOptions
}

export interface ServerAcpxProbeModel {
  id: string
  name?: string
  description?: string
}

export interface ServerAcpxProbeReasoning {
  values: string[]
  defaultValue?: string
}

export interface ServerAcpxProbeError {
  code: string
  message: string
  acpErrorCode?: number
}

export interface ServerAcpxProbeResult {
  models: ServerAcpxProbeModel[]
  reasoning: ServerAcpxProbeReasoning | null
  supportsConfigOption: boolean
  agentInfo: { name?: string; title?: string; version?: string } | null
  protocolVersion: number
  error?: ServerAcpxProbeError
}

/**
 * No give-up by default: a cold adapter download on a slow network can take
 * minutes, and the user cancels from the settings dialog instead (the request
 * signal). acp-probe always arms a deadline, so "no limit" is the largest
 * delay a JavaScript timer accepts (about 24.8 days); a larger value would
 * overflow and fire at once.
 */
export const MAX_PROBE_TIMEOUT_MS = 2_147_483_647
const MIN_PROBE_TIMEOUT_MS = 1_000

function resolveTimeout(requested?: number): number {
  const envValue = Number(readEnv('ROO_ACPX_PROBE_TIMEOUT_MS'))
  if (
    Number.isFinite(envValue) &&
    envValue >= MIN_PROBE_TIMEOUT_MS &&
    envValue <= MAX_PROBE_TIMEOUT_MS
  ) {
    return envValue
  }
  return requested === undefined
    ? MAX_PROBE_TIMEOUT_MS
    : Math.min(Math.max(requested, MIN_PROBE_TIMEOUT_MS), MAX_PROBE_TIMEOUT_MS)
}

export async function probeAcpAgent(
  input: ServerAcpxProbeInput,
): Promise<ServerAcpxProbeResult> {
  const timeoutMs = resolveTimeout(input.timeoutMs)

  let launcher: ReturnType<typeof resolveAcpSpawnCommand>
  try {
    launcher = resolveAcpSpawnCommand({
      agentType: input.type,
      customCommand: input.command,
      spawnEnv: input.env,
      rooDir: input.rooDir ?? getDataDir(),
      resourcesDir: input.resourcesDir,
      platform: input.platform,
      varlock: input.varlock,
    })
  } catch (error) {
    if (error instanceof AcpAgentSetupError) {
      return setupErrorResult(error)
    }
    throw error
  }
  const pseudoAgent = {
    type: input.type,
    ...(input.command ? { customConfig: { command: input.command } } : {}),
  } as Pick<AcpAgentDefinition, 'type' | 'customConfig'>
  const launchArgv = launcher.argv
  logger.debug('ACP probe using launcher-resolved command', {
    type: input.type,
    launcherSource: launcher.source,
  })

  // Spawn the adapter in a writable dir: acp-probe defaults to the server's
  // process.cwd(), which is the read-only app bundle in a packaged build, so
  // the adapter fails to create session files. Matches the chat provider's cwd.
  const cwd = input.cwd?.trim() || homedir()
  const signal = input.signal
  if (signal?.aborted) return cancelledResult()
  const platform = input.platform ?? process.platform
  const pidFile = await cancellablePidFile(signal, launchArgv, platform)
  const argv = pidFile
    ? withPidFile(launchArgv, pidFile.path, platform)
    : launchArgv
  const onAbort = () => {
    if (pidFile) void stopProbeChild(pidFile.path, platform)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const result = await runProbe({ argv, cwd, authPolicy: 'skip', timeoutMs })
    if (signal?.aborted) return cancelledResult()
    const normalized = normalizeProbeResult(result)
    return translateProbeAuthError(normalized, pseudoAgent)
  } finally {
    signal?.removeEventListener('abort', onAbort)
    await pidFile?.dispose()
  }
}

/*
 * Cancelling a probe. acp-probe spawns the adapter itself and takes no
 * AbortSignal, so Roo cannot reach the child directly. On macOS and Linux the
 * argv is wrapped in `/bin/sh -c 'echo $$ > pidfile; exec "$@"'`: the shell
 * writes its pid and then becomes the adapter (exec keeps the pid), so a
 * cancel can SIGTERM exactly that process. acp-probe then sees the child exit
 * and returns. Windows has no exec, and its launcher argv always starts with
 * a JS runtime running `--eval` (launcher.ts). The same runtime runs a small
 * wrapper that writes its own pid and starts that argv as its child, so a
 * cancel can end the whole tree (wrapper, launcher, adapter, CLI) with
 * `taskkill /T /F`. Windows has no SIGTERM to try first.
 */
const PID_WRAPPER = 'echo $$ > "$0" && exec "$@"'
const WINDOWS_PID_WRAPPER = [
  "const { spawn } = require('node:child_process')",
  'const [pidFile, command, ...args] = process.argv.slice(1)',
  "require('node:fs').writeFileSync(pidFile, String(process.pid))",
  "const child = spawn(command, args, { stdio: 'inherit', windowsHide: true })",
  "child.once('error', error => { console.error(error); process.exit(1) })",
  "child.once('exit', code => process.exit(code ?? 1))",
].join(';')
/** Waits for the wrapper to write its pid: protocol polling, not a give-up. */
const PID_POLL_MS = 50
const PID_POLL_ATTEMPTS = 100
/** Grace between SIGTERM and SIGKILL for an adapter that ignores SIGTERM. */
const KILL_GRACE_MS = 2_000

interface PidFile {
  path: string
  dispose(): Promise<void>
}

/** Whether `argv` starts with a JS runtime's `--eval` (Windows launcher). */
function isEvalLauncher(argv: readonly string[]): boolean {
  return argv.length > 1 && argv[1] === '--eval'
}

async function cancellablePidFile(
  signal: AbortSignal | undefined,
  argv: readonly string[],
  platform: NodeJS.Platform,
): Promise<PidFile | undefined> {
  if (!signal) return undefined
  if (platform === 'win32' && !isEvalLauncher(argv)) return undefined
  const dir = await mkdtemp(join(tmpdir(), 'roo-acp-probe-'))
  return {
    path: join(dir, 'pid'),
    dispose: () => rm(dir, { recursive: true, force: true }),
  }
}

export function withPidFile(
  argv: readonly string[],
  pidFile: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform === 'win32') {
    // argv[0] is the runtime the launcher already relies on.
    return [argv[0] as string, '--eval', WINDOWS_PID_WRAPPER, pidFile, ...argv]
  }
  return ['/bin/sh', '-c', PID_WRAPPER, pidFile, ...argv]
}

/** `taskkill` arguments that end `pid` and every process it started. */
export function windowsTreeKillArgs(pid: number): string[] {
  return ['/T', '/F', '/PID', String(pid)]
}

async function stopProbeChild(
  pidFile: string,
  platform: NodeJS.Platform,
): Promise<void> {
  let pid: number | undefined
  for (let attempt = 0; attempt < PID_POLL_ATTEMPTS && !pid; attempt++) {
    pid = Number((await readFile(pidFile, 'utf8').catch(() => '')).trim())
    if (!pid) await new Promise((resolve) => setTimeout(resolve, PID_POLL_MS))
  }
  if (!pid) return
  const target = pid
  if (platform === 'win32') {
    const killer = spawn('taskkill', windowsTreeKillArgs(target), {
      stdio: 'ignore',
      windowsHide: true,
    })
    // Already gone, or taskkill missing: nothing more Roo can do.
    killer.once('error', () => {})
    return
  }
  try {
    process.kill(target, 'SIGTERM')
  } catch {
    return // Already gone.
  }
  setTimeout(() => {
    try {
      process.kill(target, 'SIGKILL')
    } catch {
      // Exited on SIGTERM.
    }
  }, KILL_GRACE_MS).unref?.()
}

function setupErrorResult(error: AcpAgentSetupError): ServerAcpxProbeResult {
  return {
    models: [],
    reasoning: null,
    supportsConfigOption: false,
    agentInfo: null,
    protocolVersion: 0,
    error: { code: error.code, message: error.message },
  }
}

const AUTH_ERROR_PATTERN =
  /auth(?:entication)?\s*(?:required|failed)|unauthenticated|not authenticated|auth_required|not logged in|not signed in|login required|\b401\b|\blogin\b|\blog\s+in\b/i

function translateProbeAuthError(
  result: ServerAcpxProbeResult,
  pseudoAgent: Pick<AcpAgentDefinition, 'type' | 'customConfig'>,
): ServerAcpxProbeResult {
  const message = result.error?.message ?? ''
  if (!AUTH_ERROR_PATTERN.test(message)) return result
  const opencode = isOpenCodeAgent(pseudoAgent)
  const codex = isCodexAgent(pseudoAgent)
  if (!opencode && !codex) return result
  return {
    ...result,
    error: {
      ...result.error,
      code: 'agent_not_signed_in',
      message: opencode
        ? OPENCODE_SIGNED_OUT_MESSAGE
        : CODEX_SIGNED_OUT_MESSAGE,
    },
  }
}

function cancelledResult(): ServerAcpxProbeResult {
  return {
    models: [],
    reasoning: null,
    supportsConfigOption: false,
    agentInfo: null,
    protocolVersion: 0,
    error: { code: 'cancelled', message: 'The probe was cancelled.' },
  }
}

// Codex ACP versions encode effort as either model[effort] or model/effort.
const COMPOUND_MODEL_PATTERN =
  /^(.+?)(?:\[(low|medium|high|xhigh|max)\]|\/(low|medium|high|xhigh|max))$/i

const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max']

function stripEffortFromName(name: string | undefined): string | undefined {
  if (!name) return name
  return name.replace(/\s*\((low|medium|high|xhigh|max)\)\s*$/i, '').trim()
}

function stripEffortFromDescription(
  description: string | undefined,
): string | undefined {
  if (!description) return description
  const idx = description.indexOf('. ')
  return idx > 0 ? description.slice(0, idx + 1) : description
}

interface CompoundSplit {
  models: ServerAcpxProbeModel[]
  efforts: string[] | null
}

function splitCompoundModels(raw: AgentProbeResult['models']): CompoundSplit {
  const bareById = new Map<string, ServerAcpxProbeModel>()
  const efforts = new Set<string>()
  let sawCompound = false
  for (const m of raw) {
    const match = COMPOUND_MODEL_PATTERN.exec(m.id)
    if (!match) {
      bareById.set(m.id, {
        id: m.id,
        name: m.name,
        description: m.description,
      })
      continue
    }
    const bareId = match[1]
    const rawEffort = match[2] ?? match[3]
    if (!bareId || !rawEffort) {
      bareById.set(m.id, {
        id: m.id,
        name: m.name,
        description: m.description,
      })
      continue
    }
    sawCompound = true
    const effort = rawEffort.toLowerCase()
    efforts.add(effort)
    if (!bareById.has(bareId)) {
      bareById.set(bareId, {
        id: bareId,
        name: stripEffortFromName(m.name) || bareId,
        description: stripEffortFromDescription(m.description),
      })
    }
  }
  if (!sawCompound) {
    return { models: Array.from(bareById.values()), efforts: null }
  }
  const ordered = EFFORT_ORDER.filter((e) => efforts.has(e))
  for (const e of efforts) {
    if (!ordered.includes(e)) ordered.push(e)
  }
  return { models: Array.from(bareById.values()), efforts: ordered }
}

function normalizeProbeResult(r: AgentProbeResult): ServerAcpxProbeResult {
  const modelOption = r.configOptions.find((o) => o.id === 'model')
  const pickerOptions =
    modelOption?.type === 'select' ? modelOption.options : undefined

  let models: ServerAcpxProbeModel[]
  let inferredEfforts: string[] | null = null

  if (pickerOptions && pickerOptions.length > 0) {
    models = pickerOptions.map((opt) => ({
      id: opt.value,
      name: opt.name,
      description: opt.description,
    }))
  } else {
    const split = splitCompoundModels(r.models)
    models = split.models
    inferredEfforts = split.efforts
  }

  let reasoning: ServerAcpxProbeReasoning | null
  if (r.reasoning) {
    reasoning = {
      values: [...r.reasoning.values],
      defaultValue: r.reasoning.defaultValue,
    }
  } else if (inferredEfforts?.length) {
    reasoning = {
      values: inferredEfforts,
      defaultValue: inferredEfforts.includes('medium')
        ? 'medium'
        : inferredEfforts[0],
    }
  } else {
    reasoning = null
  }

  return {
    models,
    reasoning,
    supportsConfigOption: r.supportsConfigOption,
    agentInfo: r.agentInfo,
    protocolVersion: r.protocolVersion,
    error: r.error
      ? {
          code: r.error.code,
          message: r.error.message,
          acpErrorCode: r.error.acpError?.code,
        }
      : undefined,
  }
}
