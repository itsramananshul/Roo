/**
 * @license
 * Copyright 2025 BrowserOS
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { readEnv } from '@roo/shared/env/roo-env'
import type { AcpAgentType } from '@roo/shared/schemas/agent'
import { type AgentProbeResult, probeAgent as runProbe } from 'acp-probe'
import { resolveAcpSpawnCommand } from '../../../lib/agents/host-acp/launcher'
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
  const cwd = input.cwd?.trim() || homedir()
  const signal = input.signal
  if (signal?.aborted) return cancelledResult()
  const pidFile = await cancellablePidFile(signal)
  const argv = pidFile
    ? withPidFile(launcher.argv, pidFile.path)
    : launcher.argv
  const onAbort = () => {
    if (pidFile) void stopProbeChild(pidFile.path)
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const result = await runProbe({ argv, cwd, authPolicy: 'skip', timeoutMs })
    return signal?.aborted ? cancelledResult() : normalizeProbeResult(result)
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
 * and returns. On Windows there is no such wrapper; a cancelled probe's
 * adapter ends when acp-probe's own deadline passes or the adapter exits.
 */
const PID_WRAPPER = 'echo $$ > "$0" && exec "$@"'
/** Waits for the wrapper to write its pid: protocol polling, not a give-up. */
const PID_POLL_MS = 50
const PID_POLL_ATTEMPTS = 100
/** Grace between SIGTERM and SIGKILL for an adapter that ignores SIGTERM. */
const KILL_GRACE_MS = 2_000

interface PidFile {
  path: string
  dispose(): Promise<void>
}

async function cancellablePidFile(
  signal: AbortSignal | undefined,
): Promise<PidFile | undefined> {
  if (!signal || process.platform === 'win32') return undefined
  const dir = await mkdtemp(join(tmpdir(), 'roo-acp-probe-'))
  return {
    path: join(dir, 'pid'),
    dispose: () => rm(dir, { recursive: true, force: true }),
  }
}

function withPidFile(argv: readonly string[], pidFile: string): string[] {
  return ['/bin/sh', '-c', PID_WRAPPER, pidFile, ...argv]
}

async function stopProbeChild(pidFile: string): Promise<void> {
  let pid: number | undefined
  for (let attempt = 0; attempt < PID_POLL_ATTEMPTS && !pid; attempt++) {
    pid = Number((await readFile(pidFile, 'utf8').catch(() => '')).trim())
    if (!pid) await new Promise((resolve) => setTimeout(resolve, PID_POLL_MS))
  }
  if (!pid) return
  const target = pid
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
