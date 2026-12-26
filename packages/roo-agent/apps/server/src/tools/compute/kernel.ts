/**
 * Persistent Python sessions ("kernels") for the `python` tool, one per
 * conversation.
 *
 * A kernel is a long-lived, confined Python process running KERNEL_DRIVER
 * (kernel-driver.ts) with the conversation's sandbox workspace as its working
 * directory, so variables, imports and files carry over between calls.
 *
 * Lifecycle:
 *   - started lazily by the first call, and again after it dies; the first
 *     cell counts as running while Python is still starting, so Stop, the
 *     call budget and `restart` also work on a slow or hanging start;
 *   - one cell at a time; a cell has no time limit (owner policy, like
 *     sandbox_exec) and can outlive the tool call that started it when the
 *     MCP client's call budget runs out (the agent collects it with `wait`);
 *   - killed by Stop (the call's AbortSignal), by `restart`, when the
 *     conversation's read scope changes, when idle for IDLE_MS, or to make
 *     room past MAX_KERNELS (least recently used idle kernel first);
 *   - a kernel whose server dies reads EOF on its request pipe and exits.
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'
import { logger } from '../../lib/logger'
import {
  type ProcessTree,
  trackProcessTree,
} from '../../lib/process-tree/process-tree'
import {
  buildComputeProfile,
  computeEnv,
  confinedArgv,
  readDenyRoots,
  realDir,
  sandboxConfinementSupported,
} from './confine'
import { KERNEL_DRIVER } from './kernel-driver'
import type { PythonRuntime } from './python-runtime'

export const KERNEL_IDLE_MS = 30 * 60 * 1000
export const MAX_KERNELS = 4
const REAP_INTERVAL_MS = 60 * 1000
const MAX_RAW_OUTPUT = 64 * 1024

export interface KernelReply {
  stdout: string
  stderr: string
  result: string | null
  latex: string | null
  error: string | null
  figures: string[]
  skippedFigures: number
  /** Output written straight to fd 1/2 (C extensions, subprocesses). */
  rawOutput?: string
}

/** The session ended while a cell was running; the message is user-facing. */
export class KernelDiedError extends Error {}

export interface KernelOptions {
  conversationId: string
  workspace: string
  runtime: PythonRuntime
  /** The workspace's matplotlib config dir (seedWorkspaceCaches). */
  mplConfigDir: string
  /** Full access: reads are not limited to the workspace and runtime. */
  fullAccess: boolean
  /** Test seam. */
  confine?: boolean
}

export class PythonKernel {
  readonly conversationId: string
  readonly workspace: string
  readonly fullAccess: boolean
  readonly confined: boolean
  lastUsed = Date.now()
  private proc?: ChildProcess
  private tree?: ProcessTree
  private exited = false
  /** Set as soon as a kill is sent, before the exit event arrives. */
  private killed = false
  private ready = false
  /** The first cell, held back until Python is ready. */
  private queued?: string
  /** Why the process ended or could not start. */
  private failure?: Error
  private nextId = 1
  private raw = ''
  private replies = new Map<
    number,
    { resolve: (reply: KernelReply) => void; reject: (error: Error) => void }
  >()
  /** The cell still running, if any (possibly started by an earlier call). */
  inflight?: Promise<KernelReply>
  inflightStartedAt?: number

  constructor(private readonly options: KernelOptions) {
    this.conversationId = options.conversationId
    this.workspace = options.workspace
    this.fullAccess = options.fullAccess
    this.confined = options.confine ?? sandboxConfinementSupported()
  }

  get alive(): boolean {
    return !!this.proc && !this.exited && !this.killed
  }

  get busy(): boolean {
    return this.inflight !== undefined
  }

  /** Starts the process without waiting for Python to be ready. */
  start(): void {
    const { runtime, workspace, mplConfigDir } = this.options
    const profile = this.confined
      ? buildComputeProfile({
          writable: [workspace],
          readable: [realDir(runtime.runtimeDir)],
          denyReadUnder: readDenyRoots(this.fullAccess),
        })
      : undefined
    const argv = confinedArgv(
      [runtime.python, '-B', '-E', '-s', '-X', 'utf8', '-c', KERNEL_DRIVER],
      profile,
    )
    const proc = spawn(argv[0], argv.slice(1), {
      cwd: workspace,
      env: computeEnv({
        workspace,
        extra: { MPLCONFIGDIR: mplConfigDir, MPLBACKEND: 'Agg' },
      }),
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      // As in runLimited: a detached process opens windows on Windows.
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
    this.proc = proc
    this.tree = trackProcessTree(proc)
    const appendRaw = (chunk: Buffer) => {
      if (this.raw.length < MAX_RAW_OUTPUT) {
        this.raw += chunk.toString('utf-8').slice(0, MAX_RAW_OUTPUT)
      }
    }
    proc.stdout?.on('data', appendRaw)
    proc.stderr?.on('data', appendRaw)

    proc.once('error', (error) => {
      this.end(new KernelDiedError(error.message))
    })
    proc.once('exit', (code, signal) => {
      this.tree?.release()
      const detail = this.takeRaw().trim().split('\n').slice(-12).join('\n')
      this.end(
        new KernelDiedError(
          `The Python session ended (${signal ? `killed by ${signal}` : `exit code ${code}`}); its variables are lost.${detail ? `\n${detail}` : ''}`,
        ),
      )
    })
    // Not started; the error above follows, and there is no reply pipe.
    if (proc.pid === undefined) return

    const lines = createInterface({ input: proc.stdio[3] as Readable })
    lines.on('line', (line) => {
      let message: Record<string, unknown>
      try {
        message = JSON.parse(line)
      } catch {
        return
      }
      if (!this.ready && message.ready) {
        this.ready = true
        // Startup noise is not the cell's output.
        this.takeRaw()
        if (this.queued && this.alive) proc.stdin?.write(this.queued)
        this.queued = undefined
        return
      }
      const id = typeof message.id === 'number' ? message.id : undefined
      const waiter = id !== undefined ? this.replies.get(id) : undefined
      if (!waiter || id === undefined) return
      this.replies.delete(id)
      waiter.resolve(message as unknown as KernelReply)
    })
  }

  private end(error: Error): void {
    this.exited = true
    this.failure ??= error
    for (const waiter of this.replies.values()) waiter.reject(error)
    this.replies.clear()
  }

  private takeRaw(): string {
    const text = this.raw
    this.raw = ''
    return text
  }

  /** Sends one cell; the promise settles when it finishes or the kernel dies. */
  execute(code: string, figureDir: string): Promise<KernelReply> {
    if (!this.alive || !this.proc?.stdin) {
      return Promise.reject(
        this.failure ??
          new KernelDiedError('The Python session is not running.'),
      )
    }
    if (this.inflight) {
      return Promise.reject(
        new Error('The Python session is still running an earlier cell.'),
      )
    }
    const id = this.nextId++
    this.takeRaw()
    this.lastUsed = Date.now()
    const promise = new Promise<KernelReply>((resolve, reject) => {
      this.replies.set(id, { resolve, reject })
    }).then(async (reply) => {
      // fd 1/2 are separate pipes from the reply; give late bytes a moment.
      await new Promise((resolve) => setTimeout(resolve, 20))
      const raw = this.takeRaw()
      return raw ? { ...reply, rawOutput: raw } : reply
    })
    const tracked = promise.finally(() => {
      if (this.inflight === tracked) {
        this.inflight = undefined
        this.inflightStartedAt = undefined
      }
      this.lastUsed = Date.now()
    })
    this.inflight = tracked
    this.inflightStartedAt = Date.now()
    const request = `${JSON.stringify({ id, code, figdir: figureDir })}\n`
    if (this.ready) this.proc.stdin.write(request)
    else this.queued = request
    return tracked
  }

  kill(): void {
    if (!this.proc || this.exited) return
    this.killed = true
    this.tree?.kill()
  }
}

const kernels = new Map<string, PythonKernel>()
let reaper: ReturnType<typeof setInterval> | undefined

function reapIdle(now = Date.now()): void {
  for (const [id, kernel] of kernels) {
    if (!kernel.alive) {
      kernels.delete(id)
    } else if (!kernel.busy && now - kernel.lastUsed > KERNEL_IDLE_MS) {
      logger.debug('Reaping idle Python session', { conversationId: id })
      kernel.kill()
      kernels.delete(id)
    }
  }
}

function ensureReaper(): void {
  if (reaper) return
  reaper = setInterval(() => reapIdle(), REAP_INTERVAL_MS)
  reaper.unref?.()
  process.once('exit', () => {
    for (const kernel of kernels.values()) kernel.kill()
  })
}

/** Makes room for one more kernel by stopping the least recently used idle one. */
function evictForNewKernel(): void {
  if (kernels.size < MAX_KERNELS) return
  const idle = [...kernels.values()]
    .filter((kernel) => !kernel.busy)
    .sort((a, b) => a.lastUsed - b.lastUsed)
  const victim = idle[0]
  if (victim) {
    victim.kill()
    kernels.delete(victim.conversationId)
  }
}

export function existingKernel(
  conversationId: string,
): PythonKernel | undefined {
  const kernel = kernels.get(conversationId)
  return kernel?.alive ? kernel : undefined
}

export function stopKernel(conversationId: string): boolean {
  const kernel = kernels.get(conversationId)
  kernels.delete(conversationId)
  if (!kernel?.alive) return false
  kernel.kill()
  return true
}

/** Drops a session that has ended, but not one that has replaced it. */
export function forgetKernel(kernel: PythonKernel): void {
  if (kernels.get(kernel.conversationId) === kernel) {
    kernels.delete(kernel.conversationId)
  }
}

/**
 * The conversation's running kernel, or a new one. Notes explain anything the
 * agent should know, such as a lost session. Synchronous, so calls sent
 * together cannot each start a session.
 */
export function acquireKernel(options: KernelOptions): {
  kernel: PythonKernel
  notes: string[]
} {
  ensureReaper()
  const notes: string[] = []
  const current = kernels.get(options.conversationId)
  if (current?.alive) {
    if (current.fullAccess === options.fullAccess) {
      return { kernel: current, notes }
    }
    current.kill()
    notes.push(
      'The access mode changed, so the Python session was restarted with the new file-read limits; earlier variables are gone.',
    )
  } else if (current) {
    notes.push('Started a new Python session; earlier variables are gone.')
  }
  kernels.delete(options.conversationId)
  evictForNewKernel()
  const kernel = new PythonKernel(options)
  kernel.start()
  kernels.set(options.conversationId, kernel)
  return { kernel, notes }
}

/** Test seam: stops every kernel. */
export function stopAllKernels(): void {
  for (const kernel of kernels.values()) kernel.kill()
  kernels.clear()
}
