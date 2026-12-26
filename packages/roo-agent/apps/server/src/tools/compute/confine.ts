/**
 * Confinement and process control for the compute tools (python, code_check,
 * math, plot).
 *
 * Every piece of user or model code these tools run goes through here. On
 * macOS it runs under /usr/bin/sandbox-exec with a Seatbelt profile that is
 * stricter than sandbox_exec's (exec.ts), because these tools are offered in
 * every access mode, not only Full access:
 *
 *   - file writes only below the conversation's workspace (plus /dev);
 *   - no network at all, so code that can read files cannot send them anywhere;
 *   - reads below the user's home directory, on other disks and in the shared
 *     /tmp are denied except for the workspace and the managed runtime (and
 *     toolchains that live there), unless the conversation is in Full access.
 *
 * Package installs need the network, so they run uv under a separate profile
 * (python-runtime.ts) that may only write to the runtime directory.
 *
 * Other platforms have no Seatbelt; the tools still run there, unconfined, and
 * say so in their results.
 */

import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname } from 'node:path'
import { trackProcessTree } from '../../lib/process-tree/process-tree'
import { endWhenRooQuits } from '../../lib/process-tree/running-commands'
import { SANDBOX_EXEC_PATH, sandboxConfinementSupported } from '../sandbox/exec'

export { sandboxConfinementSupported }

export interface ComputeProfileOptions {
  /** Directories (and everything below) the process may write. */
  writable: string[]
  /**
   * Directories below a denied read root that stay readable: the workspace,
   * the managed runtime, toolchains installed under the home directory.
   */
  readable?: string[]
  /** Directories whose contents may not be read; usually the home directory. */
  denyReadUnder?: string[]
  /** Allow network access. Only the uv installer gets it. */
  network?: boolean
}

function sbplString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

function subpaths(dirs: string[]): string {
  return dirs.map((dir) => `  (subpath ${sbplString(dir)})`).join('\n')
}

/**
 * Seatbelt profile for compute processes. SBPL applies the last matching
 * rule, so each allow list after a deny carves exceptions out of it.
 */
export function buildComputeProfile(options: ComputeProfileOptions): string {
  const lines = ['(version 1)', '(allow default)']
  if (!options.network) lines.push('(deny network*)')
  lines.push(
    '(deny file-write*)',
    `(allow file-write*\n${subpaths([...options.writable, '/dev'])})`,
  )
  const denied = options.denyReadUnder ?? []
  if (denied.length > 0) {
    lines.push(`(deny file-read*\n${subpaths(denied)})`)
    const readable = [...options.writable, ...(options.readable ?? [])]
    if (readable.length > 0) {
      lines.push(`(allow file-read*\n${subpaths(readable)})`)
    }
    // uv validates each parent when it extracts an archive, even within an
    // allowed directory. Pass metadata only for those exact parent paths.
    const parents = new Set<string>()
    for (const dir of readable) {
      for (const root of denied) {
        const prefix = root.endsWith('/') ? root : `${root}/`
        let parent = dirname(dir)
        while (parent === root || parent.startsWith(prefix)) {
          parents.add(parent)
          if (parent === root) break
          parent = dirname(parent)
        }
      }
    }
    if (parents.size > 0) {
      const literals = [...parents]
        .map((parent) => `  (literal ${sbplString(parent)})`)
        .join('\n')
      lines.push(`(allow file-read-metadata\n${literals})`)
    }
  }
  return `${lines.join('\n')}\n`
}

/** Seatbelt matches resolved paths (/private/tmp, not /tmp). */
export function realDir(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/**
 * Where reads are limited: the home directory, other disks and the shared
 * /tmp, unless the user chose Full access, which lets compute code read the
 * user's files (never write them). What code leaves in the workspace counts as
 * the agent's own and may be uploaded, so it must not be a copy of theirs.
 */
export function readDenyRoots(fullAccess: boolean): string[] {
  return fullAccess ? [] : [realDir(homedir()), '/Volumes', '/private/tmp']
}

/**
 * The environment compute processes start with. Like sandbox_exec, it carries
 * none of the server's own variables (provider keys, tokens); TMPDIR and the
 * cache variables point into the workspace, the only writable place.
 */
export function computeEnv(input: {
  workspace: string
  extra?: Record<string, string>
  source?: NodeJS.ProcessEnv
}): Record<string, string> {
  const source = input.source ?? process.env
  const env: Record<string, string> = {
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    LANG: source.LANG || 'en_US.UTF-8',
    TMPDIR: `${input.workspace}/.tmp`,
    XDG_CACHE_HOME: `${input.workspace}/.cache`,
    PYTHONIOENCODING: 'utf-8',
  }
  for (const key of ['HOME', 'USER', 'LOGNAME']) {
    const value = source[key]
    if (value !== undefined) env[key] = value
  }
  return { ...env, ...input.extra }
}

/** The argv that runs `command` under the profile, or unchanged when not confining. */
export function confinedArgv(
  command: string[],
  profile: string | undefined,
): string[] {
  return profile ? [SANDBOX_EXEC_PATH, '-p', profile, ...command] : command
}

/**
 * The command that prints one process's resident memory in KiB: ps on macOS
 * and Linux, tasklist on Windows (which has no /bin/ps).
 */
export function residentMemoryArgv(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): string[] {
  return platform === 'win32'
    ? ['tasklist', '/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH']
    : ['/bin/ps', '-o', 'rss=', '-p', String(pid)]
}

/**
 * KiB from residentMemoryArgv's output, or undefined once the process is
 * gone. tasklist's last CSV column reads like "12,345 K", its thousands
 * separator depending on the locale, so only the digits are kept.
 */
export function parseResidentKb(
  text: string,
  platform: NodeJS.Platform = process.platform,
): number | undefined {
  if (platform === 'win32') {
    const column = /"([^"]*)"\s*$/.exec(text.trim())?.[1]
    const digits = column?.replace(/\D/g, '')
    return digits ? Number.parseInt(digits, 10) : undefined
  }
  const kb = Number.parseInt(text.trim(), 10)
  return Number.isFinite(kb) ? kb : undefined
}

/** Resident set size of one process in bytes; undefined once it exits. */
async function residentBytes(pid: number): Promise<number | undefined> {
  const proc = Bun.spawn(residentMemoryArgv(pid), {
    stdout: 'pipe',
    stderr: 'ignore',
    windowsHide: true,
  })
  const text = await new Response(proc.stdout).text()
  await proc.exited
  const kb = parseResidentKb(text)
  return kb === undefined ? undefined : kb * 1024
}

export interface RunLimitedOptions {
  argv: string[]
  cwd: string
  env: Record<string, string>
  stdin?: string
  /** Wall-clock limit; undefined runs until exit or abort. */
  timeLimitMs?: number
  /**
   * Resident-memory limit. macOS does not enforce RLIMIT_AS, so a watchdog
   * samples the process with ps and kills it past the limit; a spike shorter
   * than one sample is still caught afterwards from the exit rusage.
   */
  memoryLimitBytes?: number
  /** Per-stream capture cap; the rest is dropped and counted. */
  maxOutputBytes?: number
  signal?: AbortSignal
}

export interface RunLimitedResult {
  exitCode: number | null
  signal: string | null
  stdout: string
  stderr: string
  stdoutTruncated: boolean
  stderrTruncated: boolean
  wallMs: number
  maxRssBytes?: number
  timedOut: boolean
  memoryExceeded: boolean
  aborted: boolean
}

const MEMORY_POLL_MS = 50
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024
/** How long output is still read after the program was stopped. */
const STOPPED_OUTPUT_MS = 500

async function readCapped(
  stream: ReadableStream<Uint8Array> | null | undefined,
  limit: number,
  giveUp: Promise<unknown>,
): Promise<{ text: string; truncated: boolean }> {
  if (!stream) return { text: '', truncated: false }
  const chunks: Uint8Array[] = []
  let size = 0
  let truncated = false
  const all = (async () => {
    for await (const chunk of stream) {
      if (size >= limit) {
        truncated = true
        continue
      }
      const room = limit - size
      const kept = chunk.length > room ? chunk.subarray(0, room) : chunk
      if (kept.length < chunk.length) truncated = true
      chunks.push(kept)
      size += kept.length
    }
  })()
  await Promise.race([all, giveUp])
  all.catch(() => {})
  return { text: Buffer.concat(chunks).toString('utf-8'), truncated }
}

/** No Windows process peaks below this many bytes; KiB counts are smaller. */
const SMALLEST_PEAK_BYTES = 1_000_000
let windowsPeakUnit: Promise<number> | undefined

/**
 * Bytes per unit of `resourceUsage().maxRSS`. On Windows Bun counts in KiB up
 * to 1.3 and in bytes from 1.4, so the unit is measured once, on a process
 * whose peak is a few megabytes.
 */
function peakUnit(): Promise<number> {
  if (process.platform !== 'win32') return Promise.resolve(1)
  windowsPeakUnit ??= (async () => {
    const probe = Bun.spawn(['cmd.exe', '/d', '/c', 'exit'], {
      stdio: ['ignore', 'ignore', 'ignore'],
      windowsHide: true,
    })
    await probe.exited
    const peak = probe.resourceUsage()?.maxRSS ?? 0
    return peak > 0 && peak < SMALLEST_PEAK_BYTES ? 1024 : 1
  })().catch(() => 1)
  return windowsPeakUnit
}

/**
 * Runs one process to completion with optional time and memory limits, in
 * its own process group so a kill reaches anything it started.
 */
export async function runLimited(
  options: RunLimitedOptions,
): Promise<RunLimitedResult> {
  if (options.signal?.aborted) {
    throw options.signal.reason ?? new Error('Aborted')
  }
  const started = performance.now()
  const proc = Bun.spawn(options.argv, {
    cwd: options.cwd,
    env: options.env,
    stdin:
      options.stdin === undefined
        ? 'ignore'
        : new TextEncoder().encode(options.stdin),
    stdout: 'pipe',
    stderr: 'pipe',
    // On Windows a detached process has no console, and every console program
    // it starts (the venv's python.exe starts the real one) opens a window.
    detached: process.platform !== 'win32',
    windowsHide: true,
  })
  let timedOut = false
  let memoryExceeded = false
  let aborted = false
  let peakSampled = 0
  const tree = trackProcessTree(proc)
  const ended = endWhenRooQuits(tree, proc.pid)
  const stopped = Promise.withResolvers<void>()
  const kill = () => {
    tree.kill()
    setTimeout(stopped.resolve, STOPPED_OUTPUT_MS)
  }
  const timer =
    options.timeLimitMs !== undefined
      ? setTimeout(() => {
          timedOut = true
          kill()
        }, options.timeLimitMs)
      : undefined
  const onAbort = () => {
    aborted = true
    kill()
  }
  options.signal?.addEventListener('abort', onAbort, { once: true })

  let running = true
  const watchdog = (async () => {
    if (options.memoryLimitBytes === undefined) return
    while (running) {
      const rss = await residentBytes(proc.pid)
      if (rss === undefined) return
      peakSampled = Math.max(peakSampled, rss)
      if (rss > options.memoryLimitBytes) {
        memoryExceeded = true
        kill()
        return
      }
      await Bun.sleep(MEMORY_POLL_MS)
    }
  })()

  const limit = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
  const [stdout, stderr] = await Promise.all([
    readCapped(
      proc.stdout as ReadableStream<Uint8Array>,
      limit,
      stopped.promise,
    ),
    readCapped(
      proc.stderr as ReadableStream<Uint8Array>,
      limit,
      stopped.promise,
    ),
  ])
  await proc.exited
  running = false
  if (timer) clearTimeout(timer)
  options.signal?.removeEventListener('abort', onAbort)
  // The program may have left children behind (a C program that forks);
  // they must not outlive the test.
  tree.kill()
  ended()
  tree.release()
  await watchdog
  const wallMs = performance.now() - started
  const usage = proc.resourceUsage()
  const peak = (usage?.maxRSS ?? 0) * (await peakUnit())
  const maxRssBytes = Math.max(peak, peakSampled) || undefined
  if (
    options.memoryLimitBytes !== undefined &&
    maxRssBytes !== undefined &&
    maxRssBytes > options.memoryLimitBytes
  ) {
    memoryExceeded = true
  }
  return {
    exitCode: proc.exitCode,
    signal: proc.signalCode ?? null,
    stdout: stdout.text,
    stderr: stderr.text,
    stdoutTruncated: stdout.truncated,
    stderrTruncated: stderr.truncated,
    wallMs,
    maxRssBytes,
    timedOut,
    memoryExceeded,
    aborted,
  }
}
