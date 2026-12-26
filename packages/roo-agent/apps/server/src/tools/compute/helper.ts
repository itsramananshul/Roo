/**
 * Runs one COMPUTE_HELPER request (helper-source.ts) in the managed Python
 * environment, confined like a kernel: no network, writes only to `workDir`,
 * home-folder reads only in Full access.
 */

import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makePrivateFolder } from '@roo/shared/private-folder'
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
import { ensurePythonRuntime, seedWorkspaceCaches } from './python-runtime'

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

/**
 * The helper's command line. The program itself comes over stdin, as one line
 * of JSON in front of the request: a Windows command line holds at most 32,767
 * characters, and the program is longer than that.
 */
export function helperArgv(python: string): string[] {
  const start =
    'import json, sys; exec(compile(json.loads(sys.stdin.readline()), "compute-helper", "exec"))'
  return [python, '-B', '-E', '-s', '-X', 'utf8', '-c', start]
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
    : realDir(await makePrivateFolder(join(tmpdir(), 'roo-compute-')))
  const workDir = options.workDir ?? (scratch as string)
  try {
    const mplConfig = await seedWorkspaceCaches(workDir, runtime)
    const profile = sandboxConfinementSupported()
      ? buildComputeProfile({
          writable: [workDir],
          readable: [realDir(runtime.runtimeDir)],
          denyReadUnder: readDenyRoots(options.fullAccess ?? false),
        })
      : undefined
    const result = await runLimited({
      argv: confinedArgv(helperArgv(runtime.python), profile),
      cwd: workDir,
      env: computeEnv({
        workspace: workDir,
        extra: { MPLCONFIGDIR: mplConfig, MPLBACKEND: 'Agg' },
      }),
      stdin: `${JSON.stringify(COMPUTE_HELPER)}\n${JSON.stringify(request)}`,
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
