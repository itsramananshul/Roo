/**
 * Runs sandbox_exec commands.
 *
 * On macOS the shell runs under /usr/bin/sandbox-exec with a Seatbelt profile
 * that allows everything except file writes outside the sandbox workspace and
 * the temp dirs: the agent can read, compute and use the network, but cannot
 * modify the user's files. Other platforms have no equivalent here, so the
 * command runs unconfined and every result says so.
 *
 * There is deliberately no timeout (owner policy): a command runs until it
 * exits or the caller's AbortSignal fires (the user pressing Stop), which
 * kills the whole process group, not just the shell, and the groups its
 * processes made for themselves (`timeout` does).
 *
 * "Exits" means the command itself. A process it started in the background
 * (`server &`) inherits the output pipes and keeps them open after the shell
 * is gone, which used to hold the call until that process ended, often never.
 * Once the shell has exited, its background processes get a moment to finish
 * writing and then the call returns with the output so far and the process
 * group, which keeps running (see `background`). stdin is /dev/null and
 * the command has no controlling terminal, so a prompt for input reads EOF or
 * fails at once instead of waiting.
 */

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import {
  otherGroupsStartedBy,
  signalGroups,
} from '../../lib/process-tree/other-groups'
import {
  type Leftovers,
  trackProcessTree,
} from '../../lib/process-tree/process-tree'
import { endWhenRooQuits } from '../../lib/process-tree/running-commands'

export const SANDBOX_EXEC_PATH = '/usr/bin/sandbox-exec'
/** Writable on macOS besides the workspace: system temp locations. */
export const MACOS_TEMP_WRITE_DIRS = ['/private/tmp', '/private/var/folders']
/** Per-stream capture cap; older output is dropped and counted. */
export const MAX_CAPTURED_BYTES = 1024 * 1024
const KILL_GRACE_MS = 2000
/** How long output is still read after the last kill. */
const STOPPED_OUTPUT_MS = 500
/**
 * How long the output pipes may stay open after the shell exited before the
 * call returns without them (a background process holds them).
 */
export const BACKGROUND_DRAIN_MS = 1000

/** Kernel write confinement is only implemented with macOS Seatbelt. */
export function sandboxConfinementSupported(
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === 'darwin' && existsSync(SANDBOX_EXEC_PATH)
}

/**
 * A minimal environment for sandboxed commands: enough to find tools and a
 * home, but none of the server's own variables (provider keys, tokens, config
 * paths), which a command could otherwise read and print.
 */
export function sandboxEnv(
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const keep = [
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'SHELL',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'TMPDIR',
    'TERM',
    'SystemRoot',
    'ComSpec',
    'PATHEXT',
    'TEMP',
    'TMP',
    'USERPROFILE',
  ]
  const env: NodeJS.ProcessEnv = {}
  for (const key of keep) {
    if (source[key] !== undefined) env[key] = source[key]
  }
  // A Mac app started from the Dock has no locale set; without a UTF-8 one,
  // tools such as cut, grep and ruby treat accented text as single bytes.
  if (platform === 'darwin' && !env.LANG && !env.LC_ALL && !env.LC_CTYPE) {
    env.LANG = 'en_US.UTF-8'
  }
  return env
}

/**
 * Environment for full-access commands: the same minimal set (the server's own
 * secrets still stay out), with PATH extended by the usual user tool dirs,
 * since an app launched from Finder gets only /usr/bin:/bin.
 */
export function fullAccessEnv(
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env = sandboxEnv(source)
  if (process.platform === 'win32') return env
  const home = source.HOME ?? ''
  const extra = [
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/local/sbin',
    ...(home
      ? [`${home}/.local/bin`, `${home}/.bun/bin`, `${home}/.cargo/bin`]
      : []),
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ]
  const current = (env.PATH ?? '').split(':').filter(Boolean)
  env.PATH = [
    ...current,
    ...extra.filter((dir) => !current.includes(dir)),
  ].join(':')
  return env
}

function sbplString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/**
 * Seatbelt profile: allow by default, deny every file write, then re-allow
 * writes below the given directories and /dev (stdout to a tty, /dev/null).
 * Later rules win in SBPL, so the allow list carves exceptions out of the deny.
 */
export function buildMacosSandboxProfile(writableDirs: string[]): string {
  const allowed = [...writableDirs, '/dev']
    .map((dir) => `  (subpath ${sbplString(dir)})`)
    .join('\n')
  return `(version 1)
(allow default)
(deny file-write*)
(allow file-write*
${allowed})
`
}

/** Keeps the last `limit` bytes of a stream while counting everything. */
class TailBuffer {
  private chunks: Buffer[] = []
  private size = 0
  total = 0

  constructor(private readonly limit: number) {}

  push(chunk: Buffer): void {
    this.total += chunk.length
    this.chunks.push(chunk)
    this.size += chunk.length
    while (this.size > this.limit && this.chunks.length > 1) {
      const dropped = this.chunks.shift() as Buffer
      this.size -= dropped.length
    }
    if (this.size > this.limit) {
      const only = this.chunks[0]
      this.chunks[0] = only.subarray(only.length - this.limit)
      this.size = this.limit
    }
  }

  text(): string {
    return Buffer.concat(this.chunks).toString('utf-8')
  }

  get dropped(): number {
    return this.total - this.size
  }
}

export interface SandboxExecOptions {
  command: string
  cwd: string
  /** Directories writable under confinement; the workspace plus temp dirs by default. */
  writableDirs?: string[]
  /** Run under sandbox-exec. Defaults to whether confinement is supported. */
  confine?: boolean
  signal?: AbortSignal
  maxCapturedBytes?: number
  env?: NodeJS.ProcessEnv
  /** Test seam for BACKGROUND_DRAIN_MS. */
  backgroundDrainMs?: number
}

const NOTHING_KNOWN: Leftovers = { pids: [], startedBefore: 0n, opened: [] }

export type BackgroundProcesses =
  /** Their process group; it stays theirs until the last one has ended. */
  | { group: number }
  /** Windows, which has no groups and reuses the numbers of ended processes. */
  | Leftovers

export interface SandboxExecResult {
  exitCode: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  /** Bytes dropped from the start of stdout/stderr by the capture cap. */
  droppedBytes: number
  confined: boolean
  aborted: boolean
  /**
   * Set when the shell exited but processes it started in the background
   * still held its output open. They keep running; output they write later
   * is not captured.
   */
  background?: BackgroundProcesses
}

/**
 * On Windows the command reaches cmd.exe verbatim inside one pair of quotes
 * that `/s` strips, as Node's `shell: true` does (the spawn below sets
 * windowsVerbatimArguments). Quoted as an ordinary argument, each `"` in the
 * command arrived as `\"`, which cmd.exe does not understand.
 */
export function shellArgv(
  command: string,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform === 'win32') return ['cmd.exe', '/d', '/s', '/c', `"${command}"`]
  return ['/bin/sh', '-c', command]
}

export function runSandboxCommand(
  options: SandboxExecOptions,
): Promise<SandboxExecResult> {
  const confine = options.confine ?? sandboxConfinementSupported()
  const shell = shellArgv(options.command)
  const argv = confine
    ? [
        SANDBOX_EXEC_PATH,
        '-p',
        buildMacosSandboxProfile(
          options.writableDirs ?? [options.cwd, ...MACOS_TEMP_WRITE_DIRS],
        ),
        ...shell,
      ]
    : shell
  const limit = options.maxCapturedBytes ?? MAX_CAPTURED_BYTES

  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(options.signal.reason ?? new Error('Aborted'))
      return
    }
    const child = spawn(argv[0], argv.slice(1), {
      cwd: options.cwd,
      env: options.env ?? sandboxEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      // No windowsHide: it gives the shell a console of its own, which uses
      // the old DOS code page and garbles accents. The server's own console
      // is hidden already and uses UTF-8.
      windowsVerbatimArguments: process.platform === 'win32',
    })
    // Reaches the background processes too after the shell has ended.
    const tree = trackProcessTree(child)
    const ended = endWhenRooQuits(tree, child.pid)
    const stdout = new TailBuffer(limit)
    const stderr = new TailBuffer(limit)
    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk))
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk))

    let aborted = false
    let settled = false
    let forceKill: ReturnType<typeof setTimeout> | undefined
    let drain: ReturnType<typeof setTimeout> | undefined
    const onAbort = () => {
      aborted = true
      const otherGroups = child.pid ? otherGroupsStartedBy(child.pid) : []
      // The shell first, or it would go on to its next command.
      tree.kill('SIGTERM')
      signalGroups(otherGroups, 'SIGTERM')
      if (otherGroups.length > 0) {
        // Not cancelled when the call returns: they can outlive the shell.
        setTimeout(() => signalGroups(otherGroups, 'SIGKILL'), KILL_GRACE_MS)
      }
      // A process that ignores SIGTERM still has to stop when the user asks,
      // and one that cannot be reached must not hold up the answer. The timer
      // stays alive after the call returns, because the shell may end and
      // close the pipes while what it started ignores SIGTERM.
      forceKill = setTimeout(
        () => {
          forceKill = undefined
          tree.kill('SIGKILL')
          ended()
          tree.release()
          if (settled) return
          if (drain) clearTimeout(drain)
          drain = setTimeout(
            () => finish(child.exitCode, child.signalCode),
            STOPPED_OUTPUT_MS,
          )
          // The first kill is final on Windows, which has no SIGTERM.
        },
        process.platform === 'win32' ? 0 : KILL_GRACE_MS,
      )
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    const cleanup = () => {
      options.signal?.removeEventListener('abort', onAbort)
      if (drain) clearTimeout(drain)
      // Once stopped, the kill timer keeps following the command until it
      // has ended it.
      if (!aborted) {
        if (forceKill) clearTimeout(forceKill)
        ended()
        tree.release()
      }
    }
    const finish = (
      exitCode: number | null,
      signal: NodeJS.Signals | null,
      background?: BackgroundProcesses,
    ) => {
      if (settled) return
      settled = true
      cleanup()
      resolve({
        exitCode,
        signal,
        stdout: stdout.text(),
        stderr: stderr.text(),
        droppedBytes: stdout.dropped + stderr.dropped,
        confined: confine,
        aborted,
        ...(background && { background }),
      })
    }

    child.once('error', (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    })
    child.once('exit', (exitCode, signal) => {
      if (aborted) return
      // What is left was started in the background and keeps running.
      ended()
      drain = setTimeout(() => {
        // Keep reading so a background writer never blocks on a full pipe,
        // but stop keeping its output and stop waiting for it.
        for (const stream of [child.stdout, child.stderr]) {
          stream?.removeAllListeners('data')
          stream?.on('data', () => {})
        }
        finish(
          exitCode,
          signal,
          process.platform === 'win32'
            ? (tree.leftovers() ?? NOTHING_KNOWN)
            : { group: child.pid ?? 0 },
        )
      }, options.backgroundDrainMs ?? BACKGROUND_DRAIN_MS)
    })
    child.once('close', (exitCode, signal) => finish(exitCode, signal))
  })
}
