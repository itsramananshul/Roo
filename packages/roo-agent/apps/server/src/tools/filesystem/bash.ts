import { resolve } from 'node:path'
import { type Tool, tool } from 'ai'
import { z } from 'zod/v4'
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

/**
 * Stops the command and everything it started. Killing only the shell leaves
 * a child (`npm test`, `sleep 5; echo`) holding stdout open, so the output
 * never ends and the timeout never returns.
 */
function killProcessTree(pid: number): void {
  if (process.platform === 'win32') {
    try {
      Bun.spawn(['taskkill', '/pid', String(pid), '/T', '/F'], {
        stdio: ['ignore', 'ignore', 'ignore'],
        windowsHide: true,
      })
    } catch {
      // Already gone.
    }
    return
  }
  try {
    // detached made the shell a process-group leader.
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Already gone.
    }
  }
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

        // The user pressing Stop ends the command too; without this it ran on
        // to its end or its timeout, unseen.
        const signal = options?.abortSignal
        const stop = () => killProcessTree(proc.pid)
        signal?.addEventListener('abort', stop, { once: true })
        if (signal?.aborted) stop()

        let timedOut = false
        const timer = setTimeout(() => {
          timedOut = true
          killProcessTree(proc.pid)
        }, timeoutMs)

        const [stdoutText, stderrText] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ])

        const exitCode = await proc.exited
        clearTimeout(timer)
        signal?.removeEventListener('abort', stop)

        if (timedOut || signal?.aborted) {
          let output = stdoutText
          if (stderrText) output += (output ? '\n' : '') + stderrText
          const truncated = truncateTail(output)
          const ending = timedOut
            ? `timed out after ${params.timeout || DEFAULT_BASH_TIMEOUT}s`
            : 'stopped by the user'
          return {
            text: `Command ${ending}\n\n${truncated.content}`,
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

        if (exitCode !== 0) {
          result += `\n\n[Exit code: ${exitCode}]`
          return { text: result, isError: true }
        }

        return { text: result || '(no output)' }
      }),
    toModelOutput,
  })
}
