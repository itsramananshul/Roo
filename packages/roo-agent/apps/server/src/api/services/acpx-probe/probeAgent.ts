/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readEnv } from '@roo/shared/env/roo-env'
import { makeTemporaryFolder } from '@roo/shared/private-folder'
import type { AcpAgentType } from '@roo/shared/schemas/agent'
import { type AgentProbeResult, probeAgent as runProbe } from 'acp-probe'
import { endAllAgentProcesses } from '../../../lib/agents/acp/acp-agent-runtime'
import { markAgentError } from '../../../lib/agents/acp/agent-errors'
import {
  describeStartFailure,
  knownStartFailure,
} from '../../../lib/agents/acp/start-failure'
import {
  prepareAcpSpawnCommand,
  resolveAcpSpawnCommand,
} from '../../../lib/agents/host-acp/launcher'
import { getDataDir } from '../../../lib/data-dir'
import { expandHome } from '../../../lib/expand-home'
import { logger } from '../../../lib/logger'
import { guardOutput } from '../../../lib/output-guard'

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

const activeProbePidFiles = new Set<string>()

export async function probeAcpAgent(
  input: ServerAcpxProbeInput,
): Promise<ServerAcpxProbeResult> {
  guardOutput()
  const timeoutMs = resolveTimeout(input.timeoutMs)

  await prepareAcpSpawnCommand({
    agentType: input.type,
    platform: input.platform,
  })
  const launcher = resolveAcpSpawnCommand({
    agentType: input.type,
    customCommand: input.command,
    spawnEnv: input.env,
    rooDir: input.rooDir ?? getDataDir(),
    resourcesDir: input.resourcesDir,
    platform: input.platform,
  })
  logger.debug('ACP probe using launcher-resolved command', {
    type: input.type,
    launcherSource: launcher.source,
  })

  // Spawn the adapter in a writable dir: acp-probe defaults to the server's
  // process.cwd(), which is the read-only app bundle in a packaged build, so
  // the adapter fails to create session files. Matches the chat provider's cwd.
  const cwd = expandHome(input.cwd?.trim() || homedir())
  const signal = input.signal
  if (signal?.aborted) return cancelledResult()
  const platform = input.platform ?? process.platform
  const pidFile = await cancellablePidFile(signal, launcher.argv, platform)
  const argv = pidFile
    ? withPidFile(launcher.argv, pidFile.path, platform)
    : launcher.argv
  if (pidFile) activeProbePidFiles.add(pidFile.path)
  const onAbort = () => {
    if (pidFile) void stopProbeChild(pidFile.path, platform)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const result = await runProbe({
      argv,
      cwd,
      authPolicy: 'skip',
      timeoutMs,
      env: launcher.env,
    }).catch((error: unknown) => {
      markAgentError(error)
      throw error
    })
    markAgentError(result.error)
    return signal?.aborted
      ? cancelledResult()
      : normalizeProbeResult(result, cwd)
  } finally {
    signal?.removeEventListener('abort', onAbort)
    if (pidFile) activeProbePidFiles.delete(pidFile.path)
    await pidFile?.dispose()
  }
}

/**
 * Ends every probe adapter still running. Probes are started outside the
 * agent runtimes, so a server stop has to stop their process trees too.
 */
export function endAllProbeAgents(): void {
  const pending = new Set(activeProbePidFiles)
  const pids: number[] = []
  const deadline = Date.now() + 2_000
  while (pending.size > 0) {
    for (const path of pending) {
      let pid: number
      try {
        const text = readFileSync(path, 'utf8').trim()
        if (!text) continue
        pid = Number(text)
      } catch {
        continue
      }
      if (!Number.isSafeInteger(pid)) continue
      pending.delete(path)
      if (pid <= 1) continue
      try {
        process.kill(pid, 0)
        pids.push(pid)
      } catch {
        // Already gone.
      }
    }
    if (pending.size === 0 || Date.now() >= deadline) break
    // The wrapper writes its pid right after spawn; give it a moment.
    Bun.sleepSync(PID_POLL_MS)
  }
  endAllAgentProcesses(pids)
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
  const dir = await makeTemporaryFolder('acp-probe')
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

/**
 * Says in plain words why the agent did not start. The pid wrapper and `env`
 * start it, so the error itself blames those. What the agent printed is only
 * read to pick the sentence: it can hold keys.
 */
function describeProbeError(
  error: NonNullable<AgentProbeResult['error']>,
  cwd: string,
): string {
  const { code, message, stderr, acpError } = error
  // Neither says anything about the command, the folder or the sign-in.
  if (code === 'protocol_mismatch' || code.endsWith('_timeout')) return message
  const context = {
    agentName: 'The agent',
    workingDirectory: cwd,
    retry: 'try again',
  }
  if (acpError) return knownStartFailure({ acp: acpError }, context) ?? message
  const notFound = code === 'spawn_failed' && message.includes('ENOENT')
  return describeStartFailure(
    {
      message: stderr,
      detailCode: notFound
        ? 'AGENT_SPAWN_ENOENT'
        : code !== 'spawn_failed' && 'AGENT_STARTUP_FAILED',
      exitCode: probeExitCode(message, stderr),
    },
    context,
  )
}

/**
 * acp-probe gives the exit code only in its message, and not at all when the
 * output closes just before the exit is seen. `env` then still said why.
 */
function probeExitCode(message: string, stderr = ''): number | undefined {
  const code = /^Agent exited \(code=(\d+)/.exec(message)?.[1]
  if (code) return Number(code)
  if (/^env: .*: No such file or directory$/m.test(stderr)) return 127
  if (/^env: .*: Permission denied$/m.test(stderr)) return 126
  return undefined
}

function normalizeProbeResult(
  r: AgentProbeResult,
  cwd: string,
): ServerAcpxProbeResult {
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
          message: describeProbeError(r.error, cwd),
          acpErrorCode: r.error.acpError?.code,
        }
      : undefined,
  }
}
