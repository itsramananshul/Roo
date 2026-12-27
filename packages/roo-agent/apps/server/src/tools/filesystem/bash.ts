import { resolve } from 'node:path'
import { type Tool, tool } from 'ai'
import { z } from 'zod/v4'
import {
  describeOpened,
  type OpenedProgram,
  type ProcessTree,
  trackProcessTree,
} from '../../lib/process-tree/process-tree'
import { endWhenRooQuits } from '../../lib/process-tree/running-commands'
import {
  DEFAULT_BASH_TIMEOUT,
  runFilesystemTool,
  toModelOutput,
  truncateTail,
} from './utils'

const TOOL_NAME = 'filesystem_bash'

/**
 * The shell invocation for a command. On Windows the command goes to cmd.exe
 * verbatim, wrapped in one pair of quotes that `/s` strips (what Node's
 * `shell: true` does): quoted as an ordinary argument, every `"` inside it
 * would reach cmd.exe as `\"`, which cmd does not understand, so commands
 * with quoted paths or arguments broke.
 */
export function shellInvocation(
  command: string,
  platform: NodeJS.Platform = process.platform,
): { argv: string[]; windowsVerbatimArguments: boolean } {
  if (platform === 'win32') {
    return {
      argv: ['cmd.exe', '/d', '/s', '/c', `"${command}"`],
      windowsVerbatimArguments: true,
    }
  }
  return {
    argv: [process.env.SHELL || '/bin/sh', '-c', command],
    windowsVerbatimArguments: false,
  }
}

/** How long output is still read after the command was stopped. */
const STOPPED_OUTPUT_MS = 500

/** How often to look what still holds the output after the shell ended. */
const LEFTOVER_POLL_MS = 500

/**
 * Everything `stream` carries until it ends, or until `giveUp` resolves. What
 * comes later is still read and dropped: a program that was left open must
 * not fail because nobody takes its output.
 */
async function readOutput(
  stream: ReadableStream<Uint8Array>,
  giveUp: Promise<unknown>,
): Promise<string> {
  const chunks: Uint8Array[] = []
  let wanted = true
  const all = (async () => {
    for await (const chunk of stream) if (wanted) chunks.push(chunk)
  })()
  await Promise.race([all, giveUp])
  wanted = false
  all.catch(() => {})
  return Buffer.concat(chunks).toString('utf-8')
}

/**
 * Resolves once the shell has ended and no helper of it is left, only
 * programs that stay open (`start "" report.docx`): they hold the output for
 * as long as they are open. Null when `settled` first, or when this system
 * cannot tell.
 */
async function onlyOpenedLeft(
  shell: { exited: Promise<number> },
  tree: ProcessTree,
  settled: () => boolean,
): Promise<OpenedProgram[] | null> {
  await shell.exited
  for (let quiet = 0; ; ) {
    await Bun.sleep(LEFTOVER_POLL_MS)
    const left = settled() ? undefined : tree.leftovers()
    if (!left) return null
    quiet = left.pids.length === 0 ? quiet + 1 : 0
    if (quiet === 2) return left.opened
  }
}

function openedNote(opened: OpenedProgram[]): string {
  const which =
    opened.length > 0
      ? `Still open: ${describeOpened(opened)}.`
      : 'Something the command started is still running.'
  return `[${which} What it writes from now on is not shown.]`
}

export function createBashTool(cwd: string): Tool {
  return tool({
    description:
      'Execute a shell command and return its output. Commands run in a shell (sh/bash on Unix, cmd on Windows). Output is truncated to the last 2000 lines if too large.',
    inputSchema: z.object({
      command: z.string().describe('Shell command to execute'),
      timeout: z
        .number()
        .optional()
        .describe(`Timeout in seconds (default: ${DEFAULT_BASH_TIMEOUT})`),
    }),
    execute: (params, options) =>
      runFilesystemTool(TOOL_NAME, async () => {
        const shell = shellInvocation(params.command)
        const timeoutMs = (params.timeout || DEFAULT_BASH_TIMEOUT) * 1000
        const resolvedCwd = resolve(cwd)

        const proc = Bun.spawn(shell.argv, {
          cwd: resolvedCwd,
          stdout: 'pipe',
          stderr: 'pipe',
          env: { ...process.env },
          detached: process.platform !== 'win32',
          windowsVerbatimArguments: shell.windowsVerbatimArguments,
        })

        // Killing only the shell leaves a child (`npm test`, `sleep 5; echo`)
        // holding the output open, so the call would never return.
        const tree = trackProcessTree(proc)
        const ended = endWhenRooQuits(tree, proc.pid)
        const stopped = Promise.withResolvers<void>()
        // The user pressing Stop ends the command too; without this it ran on
        // to its end or its timeout, unseen.
        const signal = options?.abortSignal
        let opened: OpenedProgram[] | null = null
        const stop = () => {
          const left = tree.kill()
          if (left.length > 0) opened = left
          setTimeout(stopped.resolve, STOPPED_OUTPUT_MS)
        }
        signal?.addEventListener('abort', stop, { once: true })
        if (signal?.aborted) stop()

        let timedOut = false
        const timer = setTimeout(() => {
          timedOut = true
          stop()
        }, timeoutMs)

        let settled = false
        onlyOpenedLeft(proc, tree, () => settled)
          .then((left) => {
            if (settled || !left) return
            opened = left
            stopped.resolve()
          })
          .catch(() => {})

        const [stdoutText, stderrText] = await Promise.all([
          readOutput(proc.stdout, stopped.promise),
          readOutput(proc.stderr, stopped.promise),
        ])

        settled = true
        const exitCode = await proc.exited
        clearTimeout(timer)
        signal?.removeEventListener('abort', stop)
        ended()
        tree.release()
        const note = opened ? `\n\n${openedNote(opened)}` : ''

        if (timedOut || signal?.aborted) {
          let output = stdoutText
          if (stderrText) output += (output ? '\n' : '') + stderrText
          const truncated = truncateTail(output)
          const ending = timedOut
            ? `timed out after ${params.timeout || DEFAULT_BASH_TIMEOUT}s`
            : 'stopped by the user'
          const kept = truncated.truncated
            ? `(Output truncated. Showing last ${truncated.keptLines} of ${truncated.totalLines} lines)\n${truncated.content}`
            : truncated.content
          return {
            text: `Command ${ending}\n\n${kept}${note}`,
            isError: true,
          }
        }

        let output = stdoutText
        if (stderrText) output += (output ? '\n' : '') + stderrText

        const truncated = truncateTail(output)
        let result = truncated.content
        if (truncated.truncated) {
          result = `(Output truncated. Showing last ${truncated.keptLines} of ${truncated.totalLines} lines)\n${result}`
        }

        if (note) result = `${result}${note}`.trimStart()
        if (exitCode !== 0) {
          result += `\n\n[Exit code: ${exitCode}]`
          return { text: result, isError: true }
        }

        return { text: result || '(no output)' }
      }),
    toModelOutput,
  })
}
