/**
 * Runs one COMPUTE_HELPER request (helper-source.ts) in the managed Python
 * environment, confined like a kernel: no network, writes only to `workDir`,
 * home-folder reads only in Full access.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildComputeProfile,
  computeEnv,
  confinedArgv,
  readDenyRoots,
  realDir,
  runLimited,
  sandboxConfinementSupported,
} from './confine'
import { COMPUTE_HELPER, REPLY_MARKER } from './helper-source'
import {
  ensurePythonRuntime,
  pythonReadableDirs,
  seedWorkspaceCaches,
} from './python-runtime'

export interface HelperReply {
  error?: string
  text?: string
  latex?: string
  numeric?: string
  note?: string
  files?: string[]
  [key: string]: unknown
}

export interface HelperRun {
  reply: HelperReply
  setupNote?: string
}

/** Pulls the reply out of the helper's stdout (anything before it is noise). */
export function parseHelperOutput(stdout: string): HelperReply | undefined {
  const at = stdout.lastIndexOf(REPLY_MARKER)
  if (at < 0) return undefined
  const line = stdout.slice(at + REPLY_MARKER.length).split('\n')[0]
  try {
    return JSON.parse(line) as HelperReply
  } catch {
    return undefined
  }
}

export async function runComputeHelper(
  request: Record<string, unknown>,
  options: {
    /** Writable working directory; a temp dir (deleted after) when omitted. */
    workDir?: string
    fullAccess?: boolean
    signal?: AbortSignal
  },
): Promise<HelperRun> {
  const runtime = await ensurePythonRuntime(options.signal)
  const scratch = options.workDir
    ? undefined
    : realDir(await mkdtemp(join(tmpdir(), 'roo-compute-')))
  const workDir = options.workDir ?? (scratch as string)
  try {
    const mplConfig = await seedWorkspaceCaches(workDir, runtime)
    const profile = sandboxConfinementSupported()
      ? buildComputeProfile({
          writable: [workDir],
          readable: pythonReadableDirs(runtime),
          denyReadUnder: readDenyRoots(options.fullAccess ?? false),
        })
      : undefined
    const result = await runLimited({
      argv: confinedArgv(
        [runtime.python, '-B', '-E', '-s', '-X', 'utf8', '-c', COMPUTE_HELPER],
        profile,
      ),
      cwd: workDir,
      env: computeEnv({
        workspace: workDir,
        extra: { MPLCONFIGDIR: mplConfig, MPLBACKEND: 'Agg' },
      }),
      stdin: JSON.stringify(request),
      signal: options.signal,
    })
    if (result.aborted) throw new Error('Stopped by the user.')
    const reply = parseHelperOutput(result.stdout)
    if (!reply) {
      const detail = result.stderr.trim().split('\n').slice(-12).join('\n')
      throw new Error(
        `The computation failed (${result.signal ? `killed by ${result.signal}` : `exit code ${result.exitCode}`}).${detail ? `\n${detail}` : ''}`,
      )
    }
    return { reply, setupNote: runtime.setupNote }
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true })
  }
}
